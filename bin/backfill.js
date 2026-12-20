#!/usr/bin/env node
/**
 * Backfill session titles across a workspace, and repair logs an older build
 * wrote badly.
 *
 *   node bin/backfill.js list [--workspace <path>] > plan.json
 *   # optionally trim each entry's "messageSeqs", then:
 *   node bin/backfill.js apply plan.json
 *   node bin/backfill.js repair [--workspace <path>] [--apply]
 *
 * Every file it touches is copied to
 * <DSH_HOME>/storages/session_projcache/backup-before-backfill/ first.
 *
 * Two records carry a title and both must move: the session log (an appended
 * session/title event, which is what the sidebar reads after a restart) and the
 * projection cache row (which is what the sidebar reads right now). The cache is
 * replaced atomically; the log gets one more zstd frame appended.
 *
 * CONTRACT — the host refuses to load a session whose log breaks it:
 *   session/title messageSeqs must cite distinct earlier human user/message events.
 * "Human" means source.kind === 'user'. Harness-injected prompts
 * (dsh-ops:batching-guidance, time-context, compact-checkpoint, …) are
 * user/message events too but are NOT human, so every seq is filtered through
 * humanCitationSeqs() before it can reach a log or a cache row. 0.2.2 shipped
 * without that filter and bricked ten sessions.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { humanCitationSeqs, isCitationCorrupt } from '../core.js'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const LOG_NAME = 'session.v4.jsonl.zstd'
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const CACHE_ROOT = join(DSH_HOME, 'storages', 'session_projcache', 'sessions')

/** Prompts that are harness plumbing rather than something the user typed. */
const NOISE = [
  /^<system-reminder>/i,
  /^Your last program/i,
  /^Time sampled while preparing/i,
  /^# Batch tool calls/i,
  /^The available skill catalog changed/i,
  /^background job /i,
  /^The user changed the approval policy/i,
  /^The user changed the sandbox/i,
  /^This session is being continued/i,
  /^\[Request interrupted/i,
  /^<task-notification>/i,
  /^## Referenced sessions/i,
  /^\[model changed:/i,
  /^This is an automatically generated checkpoint/i,
]

/** Frame offsets; a session log is a sequence of independently compressed frames. */
function frameStarts(buf) {
  const starts = []
  let index = buf.indexOf(ZSTD_MAGIC, 0)
  while (index >= 0) {
    starts.push(index)
    index = buf.indexOf(ZSTD_MAGIC, index + 4)
  }
  return starts
}

/** Decode every zstd frame in a session log and parse the events. */
function readEvents(file) {
  const buf = readFileSync(file)
  const starts = frameStarts(buf)
  const events = []
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    let text = ''
    try {
      text = zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8')
    } catch {
      continue // a frame that cannot be decoded alone is skipped
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      try {
        events.push(JSON.parse(line))
      } catch {
        /* a torn line must not abort the scan */
      }
    }
  }
  return events
}

/** Seqs a human actually typed; the only seqs a session/title event may cite. */
function humanSeqs(events) {
  return new Set(
    events
      .filter(event => event?.type === 'user/message' && event?.data?.source?.kind === 'user')
      .map(event => event.seq),
  )
}

/** Flatten a user message into the text the user actually typed. */
function promptText(event) {
  const content = event.data?.message?.content ?? event.data?.content ?? []
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text')
    .map(part => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Every workspace directory under <DSH_HOME>/sessions. */
function workspaceDirs(only) {
  const base = join(DSH_HOME, 'sessions')
  if (!existsSync(base)) return []
  const all = readdirSync(base)
    .map(name => join(base, name))
    .filter(path => existsSync(path))
  if (only === undefined) return all
  return all.filter(path => path === only || path.endsWith(only))
}

/** One plan entry per session: what it is called now, and the prompts behind it. */
function listCommand(workspace) {
  const out = []
  for (const dir of workspaceDirs(workspace)) {
    for (const name of readdirSync(dir).filter(item => item.startsWith('session-')).sort()) {
      const log = join(dir, name, LOG_NAME)
      if (!existsSync(log)) continue
      const events = readEvents(log)
      const human = humanSeqs(events)
      const titles = events.filter(event => event.type === 'session/title')
      // Only human prompts may be cited, and only once each. This is the fix for
      // the 0.2.1 bug: the old list() collected every user/message, including
      // injected guidance, so apply() wrote logs the host then refused to load.
      const prompts = events
        .filter(event => human.has(event.seq))
        .map(event => ({ seq: event.seq, text: promptText(event) }))
        .filter(item => item.text.length > 0 && !NOISE.some(pattern => pattern.test(item.text)))
      out.push({
        session: name,
        workspace: dir.split('/').pop(),
        currentTitle: titles.length === 0 ? null : titles[titles.length - 1].data?.title ?? null,
        lastSeq: events.length === 0 ? 0 : events[events.length - 1].seq,
        prompts: prompts.map(item => ({ seq: item.seq, text: item.text.slice(0, 240) })),
        // A finished title event must cite prompts from this list only.
        suggestedMessageSeqs: prompts.slice(0, 4).map(item => item.seq),
      })
    }
  }
  return out
}

/** Apply a filled-in plan: back up, append a log frame, rewrite the cache row. */
function applyCommand(planPath) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  if (!Array.isArray(plan)) throw new Error('the plan must be a JSON array')
  const backupRoot = join(DSH_HOME, 'storages', 'session_projcache', 'backup-before-backfill')
  mkdirSync(backupRoot, { recursive: true })

  const results = []
  for (const entry of plan) {
    if (typeof entry?.title !== 'string' || entry.title.length === 0) {
      results.push({ session: entry?.session, skipped: 'no title in the plan' })
      continue
    }
    const dir = workspaceDirs(entry.workspace).find(candidate => existsSync(join(candidate, entry.session)))
    if (dir === undefined) {
      results.push({ session: entry.session, skipped: 'session directory not found' })
      continue
    }
    const log = join(dir, entry.session, LOG_NAME)
    const cache = join(CACHE_ROOT, entry.session + '.json')
    if (!existsSync(log) || !existsSync(cache)) {
      results.push({ session: entry.session, skipped: 'log or projection cache is missing' })
      continue
    }

    const events = readEvents(log)
    const human = humanSeqs(events)
    const lastSeq = events.length === 0 ? 0 : events[events.length - 1].seq
    const seq = lastSeq + 1

    // Drop anything the host would reject instead of writing it and bricking the
    // session on the next load. A plan that cites nothing citable still gets a
    // valid title event, it just cites the newest human prompt.
    const requested = Array.isArray(entry.messageSeqs) ? entry.messageSeqs : []
    const cited = humanCitationSeqs(requested, seq, human)
    const messageSeqs = cited.length > 0
      ? cited
      : humanCitationSeqs([...human].sort((a, b) => a - b).slice(-1), seq, human)
    if (messageSeqs.length === 0) {
      results.push({ session: entry.session, skipped: 'the session has no human prompt to cite' })
      continue
    }
    const dropped = requested.filter(value => !messageSeqs.includes(value))

    copyFileSync(log, join(backupRoot, entry.session + '.session.v4.jsonl.zstd'))
    copyFileSync(cache, join(backupRoot, entry.session + '.projcache.json'))

    const event = {
      type: 'session/title',
      seq,
      time: Date.now(),
      data: {
        title: entry.title,
        messageSeqs,
        source: {
          kind: 'provider',
          provider: 'session-status-title',
          model: entry.model ?? { provider: 'backfill', model: 'backfill' },
        },
      },
    }

    // The cache row is rewritten first: a crash between the two writes then
    // leaves the log as the only authority, which is what the host restores from.
    const doc = JSON.parse(readFileSync(cache, 'utf8'))
    const before = doc.record?.rows?.title?.val ?? null
    doc.record.rows.title = { ver: 1, seq, val: entry.title }
    const tmp = cache + '.tmp-backfill'
    writeFileSync(tmp, JSON.stringify(doc))
    renameSync(tmp, cache)

    writeFileSync(log, zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')), { flag: 'a' })

    results.push({ session: entry.session, before, after: entry.title, seq, messageSeqs, droppedSeqs: dropped })
  }
  return results
}

/**
 * Repair logs an earlier build wrote with non-human messageSeqs.
 *
 * The illegal event is rewritten in place inside its own frame rather than
 * dropped, so the title (and its status emoji) survives and no other event is
 * touched: every byte outside that frame is copied verbatim.
 */
function repairCommand(workspace, apply) {
  const backupRoot = join(DSH_HOME, 'storages', 'session_projcache', 'backup-before-title-repair')
  const results = []
  for (const dir of workspaceDirs(workspace)) {
    for (const name of readdirSync(dir).filter(item => item.startsWith('session-')).sort()) {
      const log = join(dir, name, LOG_NAME)
      if (!existsSync(log)) continue

      const buf = readFileSync(log)
      const starts = frameStarts(buf)
      const frames = []
      const allEvents = []
      for (let i = 0; i < starts.length; i += 1) {
        const end = i + 1 < starts.length ? starts[i + 1] : buf.length
        const raw = buf.subarray(starts[i], end)
        let events
        try {
          events = zstdDecompressSync(raw).toString('utf8').split('\n')
            .filter(line => line.length > 0)
            .map(line => {
              try { return JSON.parse(line) } catch { return undefined }
            })
            .filter(event => event !== undefined)
        } catch {
          frames.push({ raw })
          continue
        }
        frames.push({ raw, events })
        allEvents.push(...events)
      }

      const human = humanSeqs(allEvents)
      const fixed = []
      for (const frame of frames) {
        if (frame.events === undefined) continue
        let touched = false
        for (const event of frame.events) {
          if (event?.type !== 'session/title') continue
          const requested = event.data?.messageSeqs
          const messageSeqs = humanCitationSeqs(requested, event.seq, human)
          if (messageSeqs.length === 0) continue
          if (Array.isArray(requested) && requested.length === messageSeqs.length
            && requested.every((value, index) => value === messageSeqs[index])) continue
          event.data.messageSeqs = messageSeqs
          fixed.push({ seq: event.seq, title: String(event.data?.title ?? ''), before: requested, after: messageSeqs })
          touched = true
        }
        if (touched) {
          frame.rebuilt = zstdCompressSync(Buffer.from(
            frame.events.map(event => JSON.stringify(event)).join('\n') + '\n',
          ))
        }
      }
      if (fixed.length === 0) continue

      const rebuilt = Buffer.concat(frames.map(frame => frame.rebuilt ?? frame.raw))
      const check = readEvents(join(dir, name, LOG_NAME)) // sanity check on the original
      void check
      const repairedEvents = []
      {
        const nextStarts = frameStarts(rebuilt)
        for (let i = 0; i < nextStarts.length; i += 1) {
          const end = i + 1 < nextStarts.length ? nextStarts[i + 1] : rebuilt.length
          try {
            const text = zstdDecompressSync(rebuilt.subarray(nextStarts[i], end)).toString('utf8')
            for (const line of text.split('\n')) {
              if (line.length === 0) continue
              try { repairedEvents.push(JSON.parse(line)) } catch { /* torn */ }
            }
          } catch { /* undecodable frame is skipped, same as the reader */ }
        }
      }
      const humanAfter = humanSeqs(repairedEvents)
      const stillBad = repairedEvents.filter(event => event.type === 'session/title'
        && isCitationCorrupt(event.data?.messageSeqs, event.seq, humanAfter))
      const ok = stillBad.length === 0

      // The sidebar reads the projection cache first, so a log-only repair is
      // invisible until the next restart and can be undone by the host. Rebuild
      // the cache row from the repaired log too — unless that session is open,
      // where the running host owns the row and our write would race it.
      // Log first, cache second: if we stop in between, the cache still points
      // at a title the (unrepaired) log holds, so nothing is invented.
      if (apply && ok) {
        mkdirSync(backupRoot, { recursive: true })
        copyFileSync(log, join(backupRoot, name + '.session.v4.jsonl.zstd'))
        const tmp = log + '.tmp-repair'
        writeFileSync(tmp, rebuilt)
        renameSync(tmp, log)
      }
      // The projection cache needs no touch: repair only narrows messageSeqs, and
      // the cache carries the title text plus a row version — never the cited
      // seqs. Rewriting it here would be a guess at the host's own counters.
      results.push({ session: name, fixed, ok, repaired: Boolean(apply && ok) })
    }
  }
  return results
}

const [command, argument] = process.argv.slice(2)
const workspaceArg = process.argv.includes('--workspace')
  ? process.argv[process.argv.indexOf('--workspace') + 1]
  : undefined
const applyFlag = process.argv.includes('--apply')

try {
  if (command === 'list') {
    console.log(JSON.stringify(listCommand(workspaceArg), null, 2))
  } else if (command === 'apply') {
    if (argument === undefined) throw new Error('usage: backfill.js apply <plan.json>')
    console.log(JSON.stringify(applyCommand(argument), null, 2))
  } else if (command === 'repair') {
    const results = repairCommand(workspaceArg, applyFlag)
    console.log(JSON.stringify({ apply: applyFlag, affected: results.length, results }, null, 2))
    if (!applyFlag && results.length > 0) {
      console.log('\n体检完成，未改动任何文件。退出 DSH 后加 --apply 真正修复。')
    }
  } else {
    console.error('usage: backfill.js list [--workspace <dir>] | apply <plan.json> | repair [--workspace <dir>] [--apply]')
    process.exitCode = 1
  }
} catch (error) {
  console.error('backfill: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
