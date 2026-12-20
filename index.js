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
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  acknowledgementOnly,
  buildSystemPrompt,
  composeTitle,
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
  TRIGGERS,
} from './core.js'

export const name = 'session-status-title'

export const inject = ['sessionTitle', 'llm', 'sessions']

/** Path the Settings page reads and writes. */
export const SETTINGS_PATH = '/plugins/dsh-session-status-title/config.json'

/** How many recent title changes are remembered for the browser half. */
const NOTICE_LIMIT = 30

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
    (controls) => controls,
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

          // Workspace scope is decided per request, not at registration: the
          // provider is global to the profile and one session may be open in a
          // workspace the settings page excluded.
          if (!workspaceAllowed(settings, request.session?.header?.cwd ?? request.session?.cwd)) {
            return restateTitle(current, messages, settings)
          }

          // A manual rename is final; the host pins user-sourced titles and this
          // provider must never talk over one.
          if (current?.source?.kind === 'user') return restateTitle(current, messages, settings)

          // One rename per session at a time. The host supersedes older work,
          // but a second request while the first is still streaming would still
          // cost a second call.
          const key = request.session?.id ?? 'unknown'
          if (running.has(key)) return restateTitle(current, messages, settings)
          running.add(key)

          try {
            /** Type glyph already on screen, reused when a revision cannot resolve a kind. */
            const carry = splitTitle(current?.title).emoji

            // Has THIS plugin named the session yet? The host writes its own
            // fallback title before the provider runs, so a defined currentTitle
            // does not mean the session has been named. Treating that fallback as
            // a real title is what froze every session on its first message.
            const ours = current?.source?.kind === 'provider'
              && String(current.source.provider) === String(name)

            // Prompts that cannot move the topic ("继续", "谢谢", "ok") neither
            // count towards the cadence nor trigger a call.
            const counted = settings.skipAcknowledgements
              ? messages.filter(message => !acknowledgementOnly(message.text))
              : messages

            if (ours) {
              // Already named: wait for the configured number of new prompts.
              const covered = lastCoveredSeq(current)
              const fresh = counted.filter(message => message.seq > covered)
              if (fresh.length < settings.enabledCadence) return restateTitle(current, messages, settings)
            } else if (counted.length === 0) {
              // Nothing worth naming yet (a session that opened on "继续").
              return restateTitle(current, messages, settings)
            }

            const selected = selectInput(counted, current?.title ?? null, settings)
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
              const title = composeTitle(kind, parts.content, settings, carry)
              publish(key, title, ours ? 'updated' : 'created')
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
              return { ...restateTitle(current, messages, settings), model: route }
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

  registerSettingsRoute(ctx, { settings, notices, publish })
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
 */
function listWorkspaces() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  try {
    const raw = readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')
    const doc = JSON.parse(raw)
    const table = doc?.tables?.workspaces ?? {}
    const out = []
    for (const entry of Object.values(table)) {
      const path = normalizeWorkspacePath(entry?.path)
      if (path.length === 0) continue
      out.push({ path, title: typeof entry?.title === 'string' && entry.title.length > 0 ? entry.title : path })
    }
    out.sort((left, right) => left.title.localeCompare(right.title, 'zh-Hans-CN'))
    return out
  } catch {
    return []
  }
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
 * Besides the configuration the route also serves the recent-title notices and
 * accepts an explicit "retitle this session now" request, which is what the
 * browser half's button calls.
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

    /** Rename one live session right now, bypassing the cadence. */
    const refresh = async (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { ok: false, error: 'no session id' }
      }
      const sessions = ctx.get('sessions')
      const session = sessions === undefined ? undefined : sessions.get(sessionId)
      if (session === undefined) {
        return { ok: false, error: 'that session is not open in this host' }
      }
      const titleService = ctx.get('sessionTitle')
      if (titleService === undefined || typeof titleService.refresh !== 'function') {
        return { ok: false, error: 'the host has no title service' }
      }
      try {
        const snapshot = await titleService.refresh(session)
        return { ok: true, title: snapshot?.title ?? null }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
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

        if (body?.action === 'refresh') {
          reply(res, 200, await refresh(body.sessionId))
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
