import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { humanCitationSeqs, isCitationCorrupt } from '../core.js'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const WORKSPACE = '--tmp-workspace--'
const SESSION = 'session-11111111-1111-1111-1111-111111111111'
const CLI = fileURLToPath(new URL('../bin/backfill.js', import.meta.url))

function decode(file) {
  const buf = readFileSync(file)
  const starts = []
  let index = buf.indexOf(MAGIC, 0)
  while (index >= 0) {
    starts.push(index)
    index = buf.indexOf(MAGIC, index + 4)
  }
  const events = []
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    let text
    try {
      text = zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8')
    } catch {
      continue // a torn frame is skipped, same as the host reader
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      events.push(JSON.parse(line))
    }
  }
  return events
}

/** A log with two human prompts, one injected guidance turn, and a title event. */
function makeHome(titleSeqs) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-backfill-'))
  const dir = join(home, 'sessions', WORKSPACE, SESSION)
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

  const events = [
    { type: 'user/message', seq: 1, time: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我做一个插件' }] } },
    { type: 'user/message', seq: 2, time: 2, data: { role: 'user', source: { kind: 'dsh-ops:batching-guidance' }, content: [{ type: 'text', text: 'Your last program did file work' }] } },
    { type: 'user/message', seq: 3, time: 3, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再加一个设置页' }] } },
    { type: 'assistant/message', seq: 4, time: 4, data: { role: 'assistant', content: [] } },
  ]
  if (titleSeqs !== undefined) {
    events.push({
      type: 'session/title',
      seq: 5,
      time: 5,
      data: { title: '💻🚧 旧标题', messageSeqs: titleSeqs, source: { kind: 'provider', provider: 'session-status-title' } },
    })
  }

  // One frame per event, exactly like the host appends them.
  const log = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(log, Buffer.concat(events.map(event => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))

  const cache = join(home, 'storages', 'session_projcache', 'sessions', SESSION + '.json')
  writeFileSync(cache, JSON.stringify({
    version: 7,
    // Stale row on purpose: this is what the sidebar draws before the log is
    // replayed, and the broken backfill left rows like it behind.
    record: { rows: { title: { ver: 1, seq: 5, val: '💻🚧 过期标题' }, turnBoundary: { ver: 2, seq: 4, val: {} } } },
  }))
  return { home, log, cache }
}

function run(home, args) {
  return execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
}

test('repair rewrites non-human citations and keeps the title', () => {
  const { home, log } = makeHome([1, 2, 3])
  const before = decode(log)
  assert.equal(isCitationCorrupt(before.at(-1).data.messageSeqs, 5, new Set([1, 3])), true)

  const report = JSON.parse(run(home, ['repair', '--apply']))
  assert.equal(report.affected, 1)
  assert.equal(report.results[0].ok, true)

  const after = decode(log)
  assert.equal(after.length, before.length) // nothing dropped
  const title = after.at(-1)
  assert.equal(title.type, 'session/title')
  assert.equal(title.data.title, '💻🚧 旧标题') // title survives the repair
  assert.deepEqual(title.data.messageSeqs, [1, 3]) // injected seq 2 is gone
  assert.equal(isCitationCorrupt(title.data.messageSeqs, title.seq, new Set([1, 3])), false)
  rmSync(home, { recursive: true, force: true })
})

test('repair leaves the projection cache untouched', () => {
  // The cache holds the title text and a row version, not the cited seqs, so a
  // repair must not rewrite it: only the log carries the citations.
  const { home, cache } = makeHome([1, 2, 3])
  const before = readFileSync(cache)
  run(home, ['repair', '--apply'])
  assert.deepEqual(readFileSync(cache), before)
  rmSync(home, { recursive: true, force: true })
})

test('repair is a no-op on a log the host already accepts', () => {
  const { home, log } = makeHome([1, 3])
  const before = readFileSync(log)
  const report = JSON.parse(run(home, ['repair', '--apply']))
  assert.equal(report.affected, 0)
  assert.deepEqual(readFileSync(log), before)
  rmSync(home, { recursive: true, force: true })
})

test('apply filters a plan that cites injected or out-of-range seqs', () => {
  const { home, log } = makeHome([1, 3])
  const plan = join(home, 'plan.json')
  writeFileSync(plan, JSON.stringify([{
    session: SESSION,
    workspace: WORKSPACE,
    title: '💻✅ 新标题',
    // 2 is injected, 9 does not exist, 1 repeats.
    messageSeqs: [2, 9, 1, 1],
  }]))

  const report = JSON.parse(run(home, ['apply', plan]))
  assert.equal(report[0].seq, 6) // appended after seq 5
  assert.deepEqual(report[0].messageSeqs, [1])
  assert.deepEqual(report[0].droppedSeqs, [2, 9])

  const title = decode(log).at(-1)
  assert.equal(title.data.title, '💻✅ 新标题')
  assert.deepEqual(title.data.messageSeqs, [1])
  assert.equal(isCitationCorrupt(title.data.messageSeqs, title.seq, new Set([1, 3])), false)
  rmSync(home, { recursive: true, force: true })
})

test('apply falls back to the newest human prompt when the plan cites nothing usable', () => {
  const { home, log } = makeHome([1, 3])
  const plan = join(home, 'plan.json')
  writeFileSync(plan, JSON.stringify([{ session: SESSION, workspace: WORKSPACE, title: '📝✅ 兜底', messageSeqs: [2] }]))

  const report = JSON.parse(run(home, ['apply', plan]))
  assert.deepEqual(report[0].messageSeqs, [3])
  assert.equal(isCitationCorrupt(decode(log).at(-1).data.messageSeqs, 6, new Set([1, 3])), false)
  rmSync(home, { recursive: true, force: true })
})

test('list only offers human prompts as citable seqs', () => {
  const { home } = makeHome([1, 3])
  const plan = JSON.parse(run(home, ['list']))
  assert.equal(plan.length, 1)
  assert.deepEqual(plan[0].prompts.map(item => item.seq), [1, 3])
  assert.deepEqual(plan[0].suggestedMessageSeqs, [1, 3])
  assert.ok(plan[0].prompts.every(item => item.seq !== 2))
  rmSync(home, { recursive: true, force: true })
})

test('a torn frame never blocks the repair of the frames around it', () => {
  const { home, log } = makeHome([1, 2, 3])
  // Append a frame that cannot be decoded: the reader must skip it, not throw.
  writeFileSync(log, Buffer.concat([readFileSync(log), MAGIC, Buffer.from([0, 0, 0, 0])]))
  const report = JSON.parse(run(home, ['repair', '--apply']))
  assert.equal(report.results[0].ok, true)
  assert.deepEqual(decode(log).at(-1).data.messageSeqs, [1, 3])
  rmSync(home, { recursive: true, force: true })
})

test('humanCitationSeqs with no human set still enforces order and distinctness', () => {
  assert.deepEqual(humanCitationSeqs([3, 1, 3, 99], 10, undefined), [1, 3])
  assert.equal(isCitationCorrupt([1, 1], 10, new Set([1])), true)
})
