/**
 * Host half of dsh-session-status-title.
 *
 * Registers a whole-conversation title provider with the session-title service
 * and mounts the settings route the Settings page talks to. All pure logic
 * (parsing, width clipping, sampling, prompt text) lives in ./core.js so it can
 * be unit tested without DSH.
 *
 * Design notes:
 *  - Titles are shaped "💻 内容": one emoji for the type. A single glyph costs
 *    one and a half display cells where a 【开发·进行中】 prefix cost eight, so
 *    the visible content gets most of the sidebar row.
 *  - The first real question of a session is always titled at once; later
 *    revisions wait for the configured number of new prompts. The host's own
 *    fallback title is NOT a title of ours, so it must not suppress that first
 *    drawing (that mistake froze every session on its opening message).
 *  - A prompt that cannot change the topic (a bare "继续"/"谢谢") is answered
 *    with the current title and no model call at all, which keeps the
 *    auxiliary cost near zero.
 *  - A manual rename is never overridden: the title service pins user-sourced
 *    titles, and this provider only ever sees the accepted automatic title.
 *  - A rename is otherwise invisible — the sidebar row just changes. Every
 *    accepted title is therefore published as a notice; the settings page polls
 *    the route and lists the recent renames.
 *  - Nothing here imports @deepseek-ai/*: a profile-installed bundle is a
 *    tarball or a symlink, and bare specifiers would not resolve from it.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import {
  acknowledgementOnly,
  buildSystemPrompt,
  composeTitle,
  composeUniqueTitle,
  DEFAULTS,
  extractJson,
  fallbackTitle,
  humanCitationSeqs,
  keywordMatch,
  lastCoveredSeq,
  normalizeWorkspacePath,
  WORKSPACE_MODES,
  workspaceAllowed,
  LANGUAGES,
  normalizeContent,
  resolveConfig,
  resolveParts,
  selectInput,
  splitTitle,
  statusPrefix,
  titleDedupeKey,
  TRIGGERS,
} from './core.js'

export const name = 'session-status-title'

export const inject = ['sessionTitle', 'llm', 'sessions']

/** Path the Settings page reads and writes. */
export const SETTINGS_PATH = '/plugins/dsh-session-status-title/config.json'

/** How many recent title changes are remembered for the browser half. */
const NOTICE_LIMIT = 30

/** On-disk shape of a persisted Session and its current title row. */
const SESSION_LOG_NAME = 'session.v4.jsonl.zstd'
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const BACKUP_DIR_NAME = 'backup-before-workspace-reset'

function dshHomeDir() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** Route for the auxiliary title call: the configured pair, else the logged main request. */
function resolveRoute(config, request) {
  if (config.route !== undefined) return config.route
  if (request.route === undefined) {
    throw new Error('session-status-title: no logged request route yet; configure provider and model together')
  }
  return request.route
}

/** Report a problem without ever failing the turn because of it. */
function report(ctx, message, error) {
  const text = error === undefined ? message : message + ': ' + (error instanceof Error ? error.message : String(error))
  try {
    if (typeof ctx.logger === 'function') ctx.logger('session-status-title').warn(text)
    else if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(text)
    else console.warn('[session-status-title] ' + text)
  } catch {
    /* diagnostics are best effort */
  }
}

/** Frame offsets in a persisted log; every event batch is its own zstd frame. */
function frameStarts(buf) {
  const starts = []
  let index = buf.indexOf(ZSTD_MAGIC, 0)
  while (index >= 0) {
    starts.push(index)
    index = buf.indexOf(ZSTD_MAGIC, index + 4)
  }
  return starts
}

/** Decode every zstd frame of one stored session log into its events. */
export function readStoredEvents(logPath) {
  const buf = readFileSync(logPath)
  const starts = frameStarts(buf)
  const events = []
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    let text = ''
    try {
      text = zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      try { events.push(JSON.parse(line)) } catch { /* a torn line must not abort the scan */ }
    }
  }
  return events
}

/** Text a human typed, flattened from the content blocks of a user/message event. */
function humanTextOf(event) {
  const content = event?.data?.message?.content ?? event?.data?.content ?? []
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join(' ')
    .trim()
}

/** Human prompts cited by titles: only source.kind === 'user', never injected context. */
export function humanPromptMessages(events) {
  const out = []
  for (const event of events) {
    if (event?.type !== 'user/message' || event?.data?.source?.kind !== 'user') continue
    const text = humanTextOf(event)
    if (text.length === 0) continue
    out.push({ seq: event.seq, text })
  }
  return out
}

/** Latest title event in a log, or undefined for a session that has none yet. */
export function latestStoredTitle(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'session/title') return events[i]
  }
  return undefined
}

/** Provider/model of the latest logged main request, used for a stored session's title call. */
export function storedRequestRoute(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'request/header') continue
    const config = event?.data?.header?.config
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  }
  return undefined
}

/** True when cwd is the workspace itself or a directory inside it. */
function inWorkspace(workspace, cwd) {
  const root = normalizeWorkspacePath(workspace)
  const target = normalizeWorkspacePath(cwd)
  if (root.length === 0 || target.length === 0) return false
  return target === root || target.startsWith(root.endsWith('/') ? root : root + '/')
}

/**
 * Every stored session that belongs to one workspace, from the projection cache.
 *
 * identity.cwd in the cache is the same workspace path the sidebar grouped the
 * session under; the log is located by scanning the encoded sessions folders
 * because their names are not reversible.
 */
export function listWorkspaceSessions(home, workspace) {
  const cacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
  const sessionsRoot = join(home, 'sessions')
  let cacheNames = []
  let workspaceDirs = []
  try { cacheNames = readdirSync(cacheRoot).filter(name => name.endsWith('.json')) } catch { return [] }
  try {
    workspaceDirs = readdirSync(sessionsRoot)
      .map(name => join(sessionsRoot, name))
      .filter(path => existsSync(path))
  } catch { /* no stored sessions */ }

  const out = []
  for (const name of cacheNames) {
    const cachePath = join(cacheRoot, name)
    let doc
    try { doc = JSON.parse(readFileSync(cachePath, 'utf8')) } catch { continue }
    const cwd = doc?.record?.identity?.cwd
    if (typeof cwd !== 'string' || !inWorkspace(workspace, cwd)) continue
    const sessionId = name.slice(0, -'.json'.length)
    let logPath
    for (const dir of workspaceDirs) {
      const candidate = join(dir, sessionId, SESSION_LOG_NAME)
      if (existsSync(candidate)) { logPath = candidate; break }
    }
    const titleRow = doc?.record?.rows?.title
    out.push({
      sessionId,
      cachePath,
      logPath,
      cwd,
      createdAt: Number(doc?.record?.identity?.createdAt) || 0,
      isSeeded: doc?.record?.identity?.isSeeded === true,
      before: typeof titleRow?.val === 'string' ? titleRow.val : null,
    })
  }
  out.sort((left, right) => right.createdAt - left.createdAt)
  return out
}

/**
 * Append one accepted title to a session that is NOT live, and update both the
 * log and the projection-cache row the sidebar reads right now.
 *
 * This mirrors bin/backfill.js apply: backup first, cache then log. The caller
 * must make sure the host is not holding this session in memory.
 */
export function writeStoredTitle({ home, jobId, entry, title, messageSeqs, route }) {
  const events = readStoredEvents(entry.logPath)
  let lastSeq = 0
  for (const event of events) {
    if (Number.isInteger(event?.seq) && event.seq > lastSeq) lastSeq = event.seq
  }
  const seq = lastSeq + 1
  const human = humanPromptMessages(events).map(message => message.seq)
  const cited = humanCitationSeqs(messageSeqs, seq, human)
  if (cited.length === 0) throw new Error('session has no human prompt to cite')

  const event = {
    type: 'session/title',
    seq,
    time: Date.now(),
    data: {
      title,
      messageSeqs: cited,
      source: { kind: 'provider', provider: name, model: route },
    },
  }

  const backupDir = join(home, 'storages', 'session_projcache', BACKUP_DIR_NAME, jobId)
  mkdirSync(backupDir, { recursive: true })
  copyFileSync(entry.logPath, join(backupDir, entry.sessionId + '.session.v4.jsonl.zstd'))
  copyFileSync(entry.cachePath, join(backupDir, entry.sessionId + '.projcache.json'))

  const doc = JSON.parse(readFileSync(entry.cachePath, 'utf8'))
  const before = doc?.record?.rows?.title?.val ?? null
  doc.record.rows.title = { ver: 1, seq, val: title }
  const tmp = entry.cachePath + '.' + process.pid + '.' + seq + '.tmp-reset'
  try {
    writeFileSync(tmp, JSON.stringify(doc))
    renameSync(tmp, entry.cachePath)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
  // Appending one independent zstd frame is what the host's own persistence does.
  writeFileSync(entry.logPath, zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')), { flag: 'a' })
  return { before, seq }
}

/**
 * Titles already in use by OTHER sessions of the same workspace.
 *
 * The projection caches cover every stored session, including closed ones;
 * live sessions are overlaid because their in-memory title can be newer than
 * the cache row. The returned `keys` are normalized for deterministic
 * collision checks and `titles` are shown to the model as existingTitles.
 */
export function collectSiblingTitles(ctx, sessionId, cwd) {
  const target = normalizeWorkspacePath(cwd)
  const keys = new Set()
  const titles = []
  if (target.length === 0) return { keys, titles }
  const bySession = new Map()
  try {
    const dir = join(dshHomeDir(), 'storages', 'session_projcache', 'sessions')
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const sid = name.slice(0, -'.json'.length)
      try {
        const doc = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (normalizeWorkspacePath(doc?.record?.identity?.cwd) !== target) continue
        const title = doc?.record?.rows?.title?.val
        if (typeof title === 'string' && title.length > 0) bySession.set(sid, title)
      } catch { /* one unreadable cache must not hide the others */ }
    }
  } catch { /* no projection cache yet */ }
  try {
    const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined
    const titleService = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined
    if (sessions !== undefined && typeof sessions.list === 'function') {
      for (const session of sessions.list()) {
        const sid = session?.id
        if (typeof sid !== 'string' || sid.length === 0) continue
        const sessionCwd = normalizeWorkspacePath(session?.header?.cwd ?? session?.cwd)
        if (sessionCwd !== target) continue
        let title
        try {
          const snapshot = typeof titleService?.get === 'function' ? titleService.get(session) : undefined
          if (typeof snapshot?.title === 'string') title = snapshot.title
        } catch { /* title may not be materialized for a fresh session */ }
        if (title !== undefined) bySession.set(sid, title)
      }
    }
  } catch { /* live services are optional for the offline reset path */ }
  for (const [sid, title] of bySession) {
    if (sid === sessionId) continue
    const key = titleDedupeKey(title)
    if (key.length === 0) continue
    keys.add(key)
    if (!titles.includes(title)) titles.push(title)
  }
  titles.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'))
  return { keys, titles: titles.slice(0, 40) }
}

/** Add one assigned title to a workspace-reset reservation set. */
function reserveTitle(reserved, title) {
  const key = titleDedupeKey(title)
  if (key.length > 0) reserved.keys.add(key)
  if (typeof title === 'string' && title.length > 0 && !reserved.titles.includes(title)) {
    reserved.titles.push(title)
    if (reserved.titles.length > 40) reserved.titles.shift()
  }
}

/** True unless this is a seeded (forked) session that only has its inherited title. */
function hasOwnTitleAfterSeed(session) {
  if (session?.header?.isSeeded !== true) return true
  try {
    const cut = session?.inheritedEventCount
    if (!Number.isInteger(cut) || cut < 0 || typeof session.snapshotEvents !== 'function') return true
    return session.snapshotEvents(cut).some(event => event?.type === 'session/title')
  } catch {
    return true
  }
}

/**
 * True when the title begins with one of the configured type prefixes.
 *
 * A genuine title from this plugin is always "类型前缀 + 内容". When the host
 * kept a fallback title (first message text, no prefix) and the provider call
 * failed, that fallback used to be recorded as a provider title — exactly the
 * same text, so the session looked named and the cadence never retried it.
 * Treating a prefix-less title as unnamed lets the next prompt fetch a real one.
 */
function hasTypePrefix(title, settings) {
  const text = typeof title === 'string' ? title : ''
  if (text.length === 0) return false
  return settings.statusKinds.some(entry => {
    const prefix = statusPrefix(entry)
    return prefix.length > 0 && text.startsWith(prefix)
  })
}

/**
 * Stream one auxiliary title request and return its text plus terminal reason.
 *
 * The returned text may be truncated: the JSON object is often complete before
 * the budget runs out, and only a stream that produced nothing at all counts
 * as a failure.
 */
async function completeTitle(ctx, config, request, route, system, input) {
  const timeout = AbortSignal.timeout(config.timeoutMs)
  const signal = AbortSignal.any([request.signal, timeout])
  signal.throwIfAborted()
  // Do NOT force a reasoning effort here. A title is a 20-token JSON object;
  // on a thinking model the reasoning tokens are billed against maxTokens, so a
  // forced effort can eat the whole budget and the call ends as 'max-tokens' —
  // which used to be swallowed and left the title frozen on the first prompt.
  const call = await ctx.llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: config.maxOutputTokens },
    signal,
    (controls, info) => {
      // A title is a short JSON object. On a thinking model the model default
      // effort is often "high" (and sometimes the only level), which spends the
      // whole output budget on reasoning and delays the title by tens of
      // seconds. Use the lowest effort the model offers, like the host's own
      // title slot does.
      const lowest = info?.reasoning?.efforts?.[0]
      return lowest === undefined ? controls : { ...controls, reasoningEffort: lowest.id }
    },
  )
  const options = {
    ...call.config,
    messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
    system,
    sessionId: request.session.id,
    purpose: 'session-title',
    signal,
  }
  let text = ''
  let sawToolCall = false
  let finish
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') sawToolCall = true
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  signal.throwIfAborted()
  if (finish === undefined) throw new Error('session-status-title: the title stream ended without a finish reason')
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    const error = new Error(finish.failure?.message ?? 'title request failed')
    error.code = finish.failure?.code
    throw error
  }
  if (sawToolCall) throw new Error('session-status-title: the title output must be text only')
  if (finish.kind === 'max-tokens' && text.trim().length === 0) {
    throw new Error('session-status-title: the title output reached maxOutputTokens')
  }
  return text
}

/**
 * Ask the model for one title and parse it.
 *
 * A model that answers with prose instead of the requested JSON is common
 * enough to be worth one retry: the retry repeats the request with an
 * explicit "answer with the JSON object only" reminder.
 */
async function requestTitle(ctx, config, request, route, selected, attempt) {
  const system = buildSystemPrompt(config)
  const input = attempt === 0
    ? selected.input
    : selected.input + '\n\n（上一次回答无法解析，请只输出一个 JSON 对象，不要任何解释文字。）'
  const text = await completeTitle(ctx, config, request, route, system, input)
  // The model was asked for one JSON object. Prose instead of that object is
  // the common failure: it parses as "content", so the title would become the
  // apology itself. That counts as unparsable and earns a retry.
  const json = extractJson(text)
  const parts = resolveParts(text, config)
  const usable = json !== undefined && parts.content.length > 0
  if (!usable) {
    if (attempt < config.maxRetries) {
      report(ctx, 'the title output could not be parsed; retrying')
      return requestTitle(ctx, config, request, route, selected, attempt + 1)
    }
    throw new Error('session-status-title: the model produced an empty title')
  }
  return parts
}

/**
 * Answer without spending a model call, whatever state the session is in.
 *
 * The host rejects a result that is not an object with a non-empty title and at
 * least one seq from the request, so every "do nothing" path has to produce a
 * well-formed restatement rather than undefined.
 */
function restateTitle(current, messages, settings) {
  if (current !== undefined && messages.length > 0) {
    return keepTitle(current, messages, messages[messages.length - 1])
  }
  if (current !== undefined) {
    return { title: current.title, messageSeqs: humanCitationSeqs(current.messageSeqs, Number.MAX_SAFE_INTEGER, undefined) }
  }
  const first = messages[0]
  if (first === undefined) throw new Error('session-status-title: no prompt to name yet')
  const text = fallbackTitle(messages, settings)
  return { title: typeof text === 'string' && text.length > 0 ? text : '新会话', messageSeqs: [first.seq] }
}

/** Keep the accepted title untouched, without spending a model call. */
function keepTitle(current, messages, newest) {
  const covered = new Set(messages.map(message => message.seq))
  const keep = (current?.messageSeqs ?? []).filter(seq => covered.has(seq))
  // Every write path goes through the host's citation contract. The host's own
  // request messages are already filtered, so this only ever removes duplicates
  // and anything that is not strictly older — but it guarantees the log stays
  // loadable no matter what an older title row held.
  const cited = humanCitationSeqs(keep.length > 0 ? keep : [newest.seq], newest.seq + 1, undefined)
  return { title: current.title, messageSeqs: cited }
}

/**
 * Register the whole-conversation title provider and, when the host can
 * persist configuration, the settings route the Settings page talks to.
 * @param ctx - context exposing the session-title and LLM services.
 * @param raw - the row's config from cordis.patch.yml.
 */
export function apply(ctx, raw) {
  const config = resolveConfig(raw)
  /** Live settings, replaced in place when the row reloads with new values. */
  const settings = { ...config }
  /** Recent accepted titles, published for the browser half to show. */
  const notices = []
  /** Sessions with a rename already running, so two never overlap. */
  const running = new Set()
  /** Sessions a workspace reset is forcing right now: bypass cadence, pin and scope once. */
  const forcedResets = new Map()

  const publish = (sessionId, title, kind) => {
    notices.unshift({
      id: sessionId + ':' + notices.length + ':' + Date.now(),
      sessionId,
      title,
      kind,
      at: Date.now(),
    })
    if (notices.length > NOTICE_LIMIT) notices.length = NOTICE_LIMIT
  }

  if (settings.enabled) {
    try {
      ctx.sessionTitle.register({
        id: name,
        automatic: 'all-prompts',
        async generate(request) {
          const messages = request.messages
          const current = request.currentTitle
          const key = request.session?.id ?? 'unknown'
          const forcedInfo = forcedResets.get(key)
          const isForced = forcedInfo !== undefined
          const cwd = request.session?.header?.cwd ?? request.session?.cwd
          const seeded = request.session?.header?.isSeeded === true
          const inheritedOnly = seeded && !hasOwnTitleAfterSeed(request.session)

          // Workspace scope is decided per request, not at registration: the
          // provider is global to the profile and one session may be open in a
          // workspace the settings page excluded.
          if (!isForced && !workspaceAllowed(settings, cwd)) {
            return restateTitle(current, messages, settings)
          }

          // A manual rename is final; the host pins user-sourced titles and this
          // provider must never talk over one.
          if (!isForced && current?.source?.kind === 'user') return restateTitle(current, messages, settings)

          // One rename per session at a time. The host supersedes older work,
          // but a second request while the first is still streaming would still
          // cost a second call.
          if (running.has(key) && !isForced) return restateTitle(current, messages, settings)
          running.add(key)

          try {
            /** Type glyph already on screen, reused when a revision cannot resolve a kind. */
            const freshDerivation = isForced || inheritedOnly
            const carry = freshDerivation ? '' : splitTitle(current?.title).emoji

            // Has THIS plugin named the session yet? The host writes its own
            // fallback title before the provider runs, so a defined currentTitle
            // does not mean the session has been named. Treating that fallback as
            // a real title is what froze every session on its first message.
            // A title without a type prefix is not one of ours either: a failed
            // first request used to restate the host fallback as a provider
            // title, which made the session look named and froze it for good.
            const ours = current?.source?.kind === 'provider'
              && String(current.source.provider) === String(name)
              && hasTypePrefix(current.title, settings)

            // Prompts that cannot move the topic ("继续", "谢谢", "ok") neither
            // count towards the cadence nor trigger a call.
            const counted = settings.skipAcknowledgements
              ? messages.filter(message => !acknowledgementOnly(message.text))
              : messages

            if (isForced) {
              // A workspace reset ignores the cadence and re-derives the title
              // from the conversation alone; the old title is not an anchor.
              if (counted.length === 0) return restateTitle(current, messages, settings)
            } else if (ours && !inheritedOnly) {
              // Already named: wait for the configured number of new prompts.
              const covered = lastCoveredSeq(current)
              const fresh = counted.filter(message => message.seq > covered)
              if (fresh.length < settings.enabledCadence) return restateTitle(current, messages, settings)
            } else if (counted.length === 0) {
              // Nothing worth naming yet (a session that opened on "继续").
              return restateTitle(current, messages, settings)
            }

            // Sibling titles already in use in this workspace: the reset job
            // tracks its own assigned titles, automatic naming reads the cache.
            const siblings = isForced && forcedInfo.siblings !== undefined
              ? forcedInfo.siblings
              : collectSiblingTitles(ctx, key, cwd)
            const selected = selectInput(
              counted,
              freshDerivation ? null : current?.title ?? null,
              settings,
              siblings.titles,
            )
            const route = resolveRoute(settings, request)
            try {
              const parts = await requestTitle(ctx, settings, request, route, selected, 0)

              // A keyword rule outranks the model: the user named the type they
              // want for that keyword, so the model must not second-guess it.
              const forced = keywordMatch(settings.keywordRules, selected.messages.map(m => m.text).join(' '))
              const kind = forced ?? parts.kind

              const seqs = selected.messages.map(message => message.seq)
              const newestSeq = Math.max(...seqs)
              // The host validates messageSeqs against the request it just made:
              // they must be seqs from that list, ascending and unique. Order by
              // the request's own sequence, not by numeric sort.
              const ordered = seqs.filter((seq, index) => seqs.indexOf(seq) === index)
              const branch = isForced ? forcedInfo.branch === true : seeded
              const title = composeUniqueTitle(kind, parts.content, settings, siblings.keys, carry, { branch })
              publish(key, title, isForced ? 'reset' : ours && !inheritedOnly ? 'updated' : 'created')
              return {
                title,
                messageSeqs: humanCitationSeqs(ordered, newestSeq + 1, undefined)
                  .sort((left, right) => ordered.indexOf(left) - ordered.indexOf(right)),
                model: route,
              }
            } catch (error) {
              // A failed title request must never break the turn. Keep what is on
              // screen; a session we have not named yet stays "not ours", so the
              // next prompt retries the first drawing immediately.
              report(ctx, ours ? 'title revision failed; keeping the current title' : 'first title request failed', error)
              // A forced reset is an explicit request: let it fail loudly so the
              // settings page reports the failure instead of showing a fake success.
              if (isForced) throw error
              // Never record the host fallback as a provider title: that would
              // mark the session as named and stop the cadence from retrying.
              // Rethrow instead — the host keeps its fallback and logs a warning,
              // and the next prompt schedules a fresh attempt.
              if (!ours || inheritedOnly) throw error
              return restateTitle(current, messages, settings)
            }
          } finally {
            running.delete(key)
          }
        },
      })
    } catch (error) {
      // Another title provider is already registered (for example
      // dsh-session-auto-title). Never take the whole profile down for that.
      report(ctx, 'could not register the title provider; automatic naming is off', error)
    }
  }

  /** Running or most recently finished workspace reset, polled by the settings page. */
  let resetJob = null

  /**
   * Re-name one LIVE session through the host title service. The forced marker
   * tells this plugin's provider to bypass cadence, workspace scope and the
   * manual-title pin for this one explicit reset.
   */
  async function resetLive(entry, live, reserved) {
    const item = { sessionId: entry.sessionId, before: entry.before, status: 'skipped' }
    const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : []
    const titleEvent = latestStoredTitle(events)
    if (typeof titleEvent?.data?.title === 'string') item.before = titleEvent.data.title
    const prompts = humanPromptMessages(events)
    const counted = settings.skipAcknowledgements ? prompts.filter(message => !acknowledgementOnly(message.text)) : prompts
    if (counted.length === 0) {
      item.reason = 'no-human-prompt'
      return item
    }
    const headerConfig = typeof live.requestHeader === 'function' ? live.requestHeader()?.config : undefined
    const routeReady = settings.route !== undefined
      || (typeof headerConfig?.provider === 'string' && typeof headerConfig?.model === 'string')
    if (!routeReady) {
      item.reason = 'no-route'
      return item
    }
    const titleService = ctx.get('sessionTitle')
    if (titleService === undefined || typeof titleService.refresh !== 'function') {
      item.status = 'failed'
      item.error = 'the host has no title service'
      return item
    }
    const branch = entry.isSeeded === true || live?.header?.isSeeded === true
    forcedResets.set(entry.sessionId, { branch, siblings: reserved })
    try {
      const snapshot = await titleService.refresh(live)
      item.after = typeof snapshot?.title === 'string' ? snapshot.title : null
      item.status = 'ok'
      // The provider publishes the accepted title itself; do not add a second
      // identical notice here.
    } finally {
      forcedResets.delete(entry.sessionId)
    }
    return item
  }

  /** Worker: reset every conversation of one workspace, newest first, one model call at a time. */
  async function runWorkspaceReset(job, entries) {
    const home = dshHomeDir()
    /** Titles this job has already assigned (plus titles left on screen by skipped sessions). */
    const reserved = { keys: new Set(), titles: [] }
    try {
      // Original conversations go first so a forked copy does not take the
      // original title and leave the original with a numbered suffix.
      const ordered = [...entries].sort((left, right) =>
        Number(left.isSeeded === true) - Number(right.isSeeded === true)
        || right.createdAt - left.createdAt)
      for (const entry of ordered) {
        const item = { sessionId: entry.sessionId, before: entry.before, status: 'skipped' }
        try {
          const sessions = ctx.get('sessions')
          const live = typeof sessions?.get === 'function' ? sessions.get(entry.sessionId) : undefined
          let result
          if (live !== undefined) {
            result = await resetLive(entry, live, reserved)
          } else if (!entry.logPath || !existsSync(entry.logPath)) {
            result = { ...item, reason: 'no-log' }
          } else {
            const events = readStoredEvents(entry.logPath)
            const titleEvent = latestStoredTitle(events)
            if (typeof titleEvent?.data?.title === 'string') item.before = titleEvent.data.title
            const prompts = humanPromptMessages(events)
            const counted = settings.skipAcknowledgements ? prompts.filter(message => !acknowledgementOnly(message.text)) : prompts
            if (counted.length === 0) {
              result = { ...item, reason: 'no-human-prompt' }
            } else {
              const route = settings.route ?? storedRequestRoute(events)
              if (route === undefined) {
                result = { ...item, reason: 'no-route' }
              } else {
                const selected = selectInput(counted, null, settings, reserved.titles)
                const parts = await requestTitle(ctx, settings, {
                  signal: new AbortController().signal,
                  session: { id: entry.sessionId },
                }, route, selected, 0)
                const locked = keywordMatch(settings.keywordRules, selected.messages.map(message => message.text).join(' '))
                const kind = locked ?? parts.kind
                const title = composeUniqueTitle(kind, parts.content, settings, reserved.keys, '', {
                  branch: entry.isSeeded === true,
                })
                const written = writeStoredTitle({
                  home,
                  jobId: job.id,
                  entry,
                  title,
                  messageSeqs: selected.messages.map(message => message.seq),
                  route,
                })
                if (typeof written.before === 'string') item.before = written.before
                item.after = title
                item.status = 'ok'
                publish(entry.sessionId, title, 'reset')
                result = item
              }
            }
          }
          item.status = result.status
          if (result.before !== undefined) item.before = result.before
          if (result.after !== undefined) item.after = result.after
          if (result.reason !== undefined) item.reason = result.reason
          if (result.error !== undefined) item.error = result.error
        } catch (error) {
          item.status = 'failed'
          item.error = error instanceof Error ? error.message : String(error)
        }
        job.items.push(item)
        job.processed += 1
        if (item.status === 'ok') {
          job.succeeded += 1
          if (typeof item.after === 'string') reserveTitle(reserved, item.after)
        } else {
          if (item.status === 'failed') job.failed += 1
          else job.skipped += 1
          // A skipped/failed conversation keeps its old title on screen, so a
          // later generated title must still avoid colliding with it.
          if (typeof item.before === 'string') reserveTitle(reserved, item.before)
        }
      }
    } catch (error) {
      job.status = 'error'
      job.error = error instanceof Error ? error.message : String(error)
    } finally {
      if (job.status === 'running') job.status = 'done'
      job.finishedAt = Date.now()
    }
  }

  /** Start the one-click workspace reset; returns immediately with a pollable job. */
  function startWorkspaceReset(rawWorkspace, rawTitle) {
    const workspace = typeof rawWorkspace === 'string' ? normalizeWorkspacePath(rawWorkspace) : ''
    if (workspace.length === 0) return { ok: false, error: 'no workspace selected' }
    if (resetJob !== null && resetJob.status === 'running') {
      return { ok: false, error: 'a workspace reset is already running', resetJob }
    }
    const home = dshHomeDir()
    const entries = listWorkspaceSessions(home, workspace)
    const id = 'reset-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
    const known = listWorkspaces().find(item => item.path === workspace)
    const workspaceTitle = typeof rawTitle === 'string' && rawTitle.length > 0
      ? rawTitle
      : known?.title ?? workspace
    const job = {
      id,
      workspace,
      workspaceTitle,
      startedAt: Date.now(),
      finishedAt: null,
      status: 'running',
      total: entries.length,
      processed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      error: null,
      backupDir: join(home, 'storages', 'session_projcache', BACKUP_DIR_NAME, id),
      items: [],
    }
    resetJob = job
    void runWorkspaceReset(job, entries)
    return { ok: true, resetJob: job }
  }

  registerSettingsRoute(ctx, {
    settings,
    notices,
    publish,
    getResetJob: () => resetJob,
    startWorkspaceReset,
  })
}

/** Render one vocabulary as the editable "label:emoji" list the page shows. */
export function vocabularyText(entries) {
  return entries.map(entry => (entry.emoji.length > 0 ? entry.label + ':' + entry.emoji : entry.label)).join('、')
}

/** Fields the settings page may change, with the values it should show. */
export function settingsView(config) {
  return {
    enabled: config.enabled,
    trigger: config.trigger,
    everyNPrompts: config.everyNPrompts,
    preserveAccurateTitle: config.preserveAccurateTitle,
    skipAcknowledgements: config.skipAcknowledgements,
    language: config.language,
    maxTitleCjkCharacters: config.maxTitleCjkCharacters,
    targetWords: config.targetWords,
    maxMessages: config.maxMessages,
    statusKinds: vocabularyText(config.statusKinds),
    workspaceMode: config.workspaceMode,
    workspaces: config.workspaces,
    keywordRules: config.keywordRules.map(rule => rule.keyword + ':' + rule.kind.label).join('\n'),
    maxRetries: config.maxRetries,
  }
}

/** Accept only the fields this page owns, and only with usable values. */
export function sanitizePatch(body) {
  const patch = {}
  if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled
  if (TRIGGERS.includes(body?.trigger)) patch.trigger = body.trigger
  if (Number.isInteger(body?.everyNPrompts) && body.everyNPrompts >= 1 && body.everyNPrompts <= 50) {
    patch.everyNPrompts = body.everyNPrompts
  }
  if (typeof body?.preserveAccurateTitle === 'boolean') patch.preserveAccurateTitle = body.preserveAccurateTitle
  if (typeof body?.skipAcknowledgements === 'boolean') patch.skipAcknowledgements = body.skipAcknowledgements
  if (LANGUAGES.includes(body?.language)) patch.language = body.language
  if (Number.isInteger(body?.maxTitleCjkCharacters) && body.maxTitleCjkCharacters >= 6 && body.maxTitleCjkCharacters <= 60) {
    patch.maxTitleCjkCharacters = body.maxTitleCjkCharacters
  }
  if (Number.isInteger(body?.targetWords) && body.targetWords >= 1 && body.targetWords <= 20) {
    patch.targetWords = body.targetWords
  }
  if (Number.isInteger(body?.maxMessages) && body.maxMessages >= 1 && body.maxMessages <= 60) {
    patch.maxMessages = body.maxMessages
  }
  const kinds = sanitizeVocabulary(body?.statusKinds)
  if (kinds !== undefined) patch.statusKinds = kinds
  if (WORKSPACE_MODES.includes(body?.workspaceMode)) patch.workspaceMode = body.workspaceMode
  const workspaces = sanitizeWorkspaces(body?.workspaces)
  if (workspaces !== undefined) patch.workspaces = workspaces
  if (typeof body?.keywordRules === 'string') patch.keywordRules = body.keywordRules
  if (Number.isInteger(body?.maxRetries) && body.maxRetries >= 0 && body.maxRetries <= 3) {
    patch.maxRetries = body.maxRetries
  }
  return patch
}

/**
 * Known workspaces, as the sidebar itself sees them.
 *
 * The host keeps the registry in <DSH_HOME>/storages/workspace.json; reading it
 * gives the settings page the same titles and paths the user already knows, so
 * the picker never asks them to type an absolute path from memory. A missing or
 * unreadable registry is not an error — the page then falls back to free text.
 *
 * The registry has two stored shapes. The current one keeps the directory in
 * the environment record: the workspace names an environment and the
 * environment lists its resources, the first of which is the main folder. The
 * older one put the path on the workspace record itself. Both are read, so a
 * host upgrade does not empty the picker.
 */
export function listWorkspaces(home = dshHomeDir()) {
  let doc
  try {
    doc = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
  } catch {
    return []
  }
  const workspaces = doc?.tables?.workspaces ?? {}
  const environments = doc?.tables?.environments ?? {}
  const out = []
  for (const [id, entry] of Object.entries(workspaces)) {
    if (typeof entry !== 'object' || entry === null) continue
    const environment = environments[entry.defaultEnvironmentId]
    const resources = Array.isArray(environment?.resources) ? environment.resources : []
    const main = resources.find(resource => resource?.kind === 'dir') ?? resources[0]
    const path = normalizeWorkspacePath(entry.path ?? main?.path)
    if (path.length === 0) continue
    out.push({
      id,
      path,
      title: typeof entry.title === 'string' && entry.title.length > 0 ? entry.title : path,
    })
  }
  // The registry keeps the sidebar's display order in global.workspaceIds.
  const order = Array.isArray(doc?.global?.workspaceIds) ? doc.global.workspaceIds : []
  if (order.length > 0) {
    const position = new Map(order.map((id, index) => [id, index]))
    out.sort((left, right) => {
      const leftIndex = position.get(left.id) ?? Number.MAX_SAFE_INTEGER
      const rightIndex = position.get(right.id) ?? Number.MAX_SAFE_INTEGER
      return leftIndex - rightIndex
    })
  } else {
    out.sort((left, right) => left.title.localeCompare(right.title, 'zh-Hans-CN'))
  }
  return out
}

/** Accept a list of workspace paths, normalised and de-duplicated. */
function sanitizeWorkspaces(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) {
    const path = normalizeWorkspacePath(item)
    if (path.length > 0 && !out.includes(path)) out.push(path)
  }
  return out
}

/** Split a comma separated "label:emoji" list into at most 12 distinct entries. */
function sanitizeVocabulary(value) {
  if (typeof value !== 'string') return undefined
  const words = value
    .split(/[,，、|/]/u)
    .map(item => item.trim())
    .filter(item => item.length > 0 && item.length <= 24)
  const unique = [...new Set(words)].slice(0, 12)
  return unique.length === 0 ? undefined : unique
}

/**
 * Register the settings route once the HTTP carrier is available.
 *
 * webServer is a sibling row that can mount after this bundle on a cold start,
 * so reading it once during apply would silently skip registration and leave
 * the Settings page fetching a 404. ctx.inject re-runs this child whenever the
 * service appears, which keeps the route alive across restarts and reloads.
 *
 * Besides the configuration the route serves the recent-title notices and the
 * one-click workspace reset job the browser half starts and polls.
 */
function registerSettingsRoute(ctx, state) {
  const mount = child => {
    const webServer = child.get('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') return

    const reply = (res, status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    }

    const handler = async (req, res) => {
      try {
        const entry = child.fiber?.entry ?? ctx.fiber?.entry
        if (entry === undefined) {
          reply(res, 503, { error: 'this profile row cannot be addressed for saving' })
          return
        }
        const current = resolveConfig(entry.options?.config ?? {})
        const editor = child.get('configEditor')
        if (req.method === 'GET' || req.method === 'HEAD') {
          reply(res, 200, {
            config: settingsView(current),
            canSave: editor !== undefined,
            workspaceChoices: listWorkspaces(),
            notices: state.notices,
            resetJob: state.getResetJob(),
          })
          return
        }
        if (req.method !== 'POST') {
          reply(res, 405, { error: 'use GET or POST' })
          return
        }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')

        if (body?.action === 'reset-workspace') {
          reply(res, 200, state.startWorkspaceReset(body.workspace, body.workspaceTitle))
          return
        }

        if (editor === undefined) {
          reply(res, 503, { error: 'this profile has no config editor, so changes cannot be saved' })
          return
        }
        const patch = sanitizePatch(body)
        if (Object.keys(patch).length === 0) {
          reply(res, 400, { error: 'no usable field in this request' })
          return
        }
        await editor.edit(entry, previous => ({ ...previous, ...patch }))
        const saved = resolveConfig(entry.options?.config ?? {})
        reply(res, 200, {
          config: settingsView(saved),
          canSave: true,
          workspaceChoices: listWorkspaces(),
          notices: state.notices,
          resetJob: state.getResetJob(),
        })
      } catch (error) {
        reply(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    }

    child.effect(() => webServer.register({ kind: 'exact', path: SETTINGS_PATH, handler }))
  }

  if (typeof ctx.inject !== 'function') {
    mount(ctx)
    return
  }
  const dispose = ctx.inject(['webServer'], mount)
  ctx.effect(() => dispose)
}

export { DEFAULTS, composeTitle, normalizeContent, splitTitle }
