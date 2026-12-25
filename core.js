/**
 * Pure title logic for dsh-session-status-title.
 *
 * Nothing here imports DSH, so the whole module runs under "node --test".
 * The server half (index.js) turns these pieces into a title provider; the
 * browser half only edits the settings that the same pieces read.
 *
 * Titles are shaped "💻 内容": one emoji stands in for the type, which costs
 * one and a half display cells instead of the eight a 【开发·进行中】 prefix
 * took, so the visible content gets most of the sidebar row.
 */

/** Every configurable field, with the value used when the row omits it. */
export const DEFAULTS = {
  enabled: true,
  trigger: 'every-n',
  everyNPrompts: 3,
  preserveAccurateTitle: true,
  skipAcknowledgements: true,
  language: 'auto',
  maxTitleCjkCharacters: 16,
  targetWords: 6,
  maxInputBytes: 8192,
  maxOutputTokens: 1500,
  timeoutMs: 90000,
  maxMessages: 12,
  maxCharsPerMessage: 600,
  statusKinds: ['开发:💻', '排查:🔍', '写作:📝', '调研:🔬', '咨询:💬', '运维:⚙️'],
  // Which workspaces this plugin titles at all. 'all' everywhere, 'only' just
  // the listed paths, 'except' everywhere but them.
  workspaceMode: 'all',
  workspaces: [],
  // Keyword rules that pin a type regardless of what the model says:
  // "关键词:类型名" per line, e.g. "论文:写作".
  keywordRules: [],
  // How often a failed title request is retried before the current title is kept.
  maxRetries: 1,
}

/** Workspace scopes the settings page offers. */
export const WORKSPACE_MODES = ['all', 'only', 'except']

/** Cadences the settings page offers; anything else falls back to the first. */
export const TRIGGERS = ['every-prompt', 'every-n']

/** Title languages: follow the conversation, or force one. */
export const LANGUAGES = ['auto', 'zh', 'en']

export const BRACKET_OPEN = '【'
export const BRACKET_CLOSE = '】'
export const ELLIPSIS = '…'
export const TITLE_BYTE_CEILING = 320

/** Built at runtime so this file never nests a fence literal. */
const FENCE = String.fromCharCode(96, 96, 96)
const TICK = String.fromCharCode(96)

const ACK_PATTERN = /^(?:继续|好|好的|好呀|嗯|嗯嗯|谢谢|多谢|收到|明白|懂了|可以|行|对|是的|没问题|辛苦了|继续吧|go\s*on|continue|ok|okay|k|yes|yep|no|nope|thanks|thank\s*you|thx|got\s*it|sure)[\s!！。.,，、?？~～…:：)）]*$/iu

const WRAPPING_QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
]

const LEADING_LABEL = /^(?:#{1,6}\s*|>\s*|[-*]\s+|(?:标题|会话标题|title|session title)\s*[:：]\s*)/iu

/** A leading emoji run, used to strip a prefix the model echoed back. */
const LEADING_PICTO = /^[\p{Extended_Pictographic}\uFE0F\u200D]+\s*/u

/** The first emoji cluster of a run: one pictograph plus its joiners/selectors. */
const FIRST_EMOJI_CLUSTER = /^\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\u200D\p{Extended_Pictographic})*/u

/** Joiners and selectors that occupy no cell of their own. */
const ZERO_WIDTH_CHAR = /^[\u200d\ufe0e\ufe0f]$/u

/**
 * One display cell per glyph. CJK, full-width and emoji count 1, latin counts
 * half, and the emoji joiners (ZWJ, variation selectors) count nothing.
 */
const WIDE_CHAR = /[\u00b7\u1100-\u115f\u2600-\u27bf\u2b00-\u2bff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\p{Extended_Pictographic}]/u

/** Read one boolean option, falling back to its default. */
function booleanOption(config, field) {
  const value = config[field]
  if (value === undefined || value === null) return DEFAULTS[field]
  if (typeof value !== 'boolean') throw new Error('session-status-title: ' + field + ' must be a boolean')
  return value
}

/** Read one integer option, bounded by an inclusive range. */
function integerOption(config, field, min, max) {
  const value = config[field]
  if (value === undefined || value === null) return DEFAULTS[field]
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error('session-status-title: ' + field + ' must be an integer between ' + min + ' and ' + max)
  }
  return value
}

/**
 * Normalise one workspace path for comparison: expand a leading ~, collapse
 * duplicate slashes and drop the trailing one. The host reports a session's cwd
 * as an absolute path, and every settings entry has to compare equal to it.
 */
export function normalizeWorkspacePath(value) {
  if (typeof value !== 'string') return ''
  let text = value.trim().replace(/\/{2,}/gu, '/').replace(/\/+$/u, '')
  if (text === '~') text = process.env.HOME ?? '' 
  else if (text.startsWith('~/')) text = (process.env.HOME ?? '') + text.slice(1)
  return text
}

/** Read one list of workspace paths, normalised and de-duplicated. */
function workspaceListOption(config, field) {
  const value = config[field]
  if (value === undefined || value === null) return [...DEFAULTS[field]]
  if (!Array.isArray(value)) throw new Error('session-status-title: ' + field + ' must be a list of paths')
  const out = []
  for (const item of value) {
    const path = normalizeWorkspacePath(item)
    if (path.length > 0 && !out.includes(path)) out.push(path)
  }
  return out
}

/**
 * True when this session's workspace is in scope.
 *
 * A listed path also covers its own subdirectories, so a workspace opened one
 * level down still follows the parent's setting. An unreadable cwd falls back to
 * the permissive answer: a filter typo must never silently stop titling.
 */
export function workspaceAllowed(config, cwd) {
  const mode = WORKSPACE_MODES.includes(config?.workspaceMode) ? config.workspaceMode : DEFAULTS.workspaceMode
  if (mode === 'all') return true
  const listed = (config?.workspaces ?? []).map(normalizeWorkspacePath).filter(path => path.length > 0)
  const here = normalizeWorkspacePath(typeof cwd === 'string' ? cwd : '')
  if (here.length === 0) return true
  const hit = listed.some(path => here === path || here.startsWith(path + '/'))
  return mode === 'only' ? hit : !hit
}

/**
 * Read the keyword rules: one "keyword:type" pair per line.
 *
 * A rule wins over the model's choice, so a keyword the user cares about never
 * gets second-guessed. The type must exist in the vocabulary; a rule naming an
 * unknown type is dropped rather than failing the whole row.
 */
function keywordRuleOption(config, field, kinds) {
  const raw = config[field]
  if (raw === undefined || raw === null) return []
  const lines = (Array.isArray(raw) ? raw : String(raw).split(/\r?\n/u))
    .map(line => String(line).trim())
    .filter(line => line.length > 0)
  const rules = []
  for (const line of lines) {
    const index = line.search(/[:：]/u)
    if (index <= 0) continue
    const keyword = line.slice(0, index).trim()
    const label = line.slice(index + 1).trim()
    if (keyword.length === 0 || label.length === 0) continue
    const kind = kinds.find(entry => entry.label === label)
    if (kind === undefined) continue
    if (rules.some(rule => rule.keyword === keyword)) continue
    rules.push({ keyword, kind })
  }
  return rules
}

/**
 * The type a keyword rule forces, or undefined when no rule matches.
 *
 * The longest matching keyword wins, so "论文" and "论文格式" can coexist.
 */
export function keywordMatch(rules, text) {
  if (!Array.isArray(rules) || rules.length === 0) return undefined
  const haystack = String(text ?? '').toLowerCase()
  if (haystack.length === 0) return undefined
  let best
  for (const rule of rules) {
    const needle = String(rule.keyword ?? '').toLowerCase()
    if (needle.length === 0 || !haystack.includes(needle)) continue
    if (best === undefined || needle.length > best.keyword.length) best = rule
  }
  return best?.kind
}

/** Read one optional non-empty string option. */
function optionalString(config, field) {
  const value = config[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('session-status-title: ' + field + ' must be a non-empty string when present')
  }
  return value
}

/**
 * Read one vocabulary entry: "开发:💻", or a bare word when no emoji is given.
 * A bare word still works; it just renders as text instead of a glyph.
 */
export function parseVocabularyEntry(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0) return undefined
  const index = text.search(/[:：]/u)
  if (index < 0) return { label: text, emoji: '' }
  const label = text.slice(0, index).trim()
  const emoji = text.slice(index + 1).trim()
  if (label.length === 0) return undefined
  return { label, emoji }
}

/** Read a status vocabulary from an array or a comma separated string. */
function vocabularyOption(config, field) {
  const raw = config[field]
  const source = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、|]/u) : undefined
  if (source === undefined) return DEFAULTS[field].map(parseVocabularyEntry)
  const entries = source.map(parseVocabularyEntry).filter(entry => entry !== undefined)
  const unique = []
  for (const entry of entries) {
    if (!unique.some(seen => seen.label === entry.label)) unique.push(entry)
  }
  if (unique.length === 0) throw new Error('session-status-title: ' + field + ' must not be empty')
  if (unique.length > 12) throw new Error('session-status-title: ' + field + ' accepts at most 12 words')
  return unique
}

/**
 * Validate the raw row config once, at activation.
 * @param raw - the row's config object from cordis.patch.yml, possibly empty.
 */
export function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  const provider = optionalString(config, 'provider')
  const model = optionalString(config, 'model')
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error('session-status-title: provider and model must be configured together')
  }
  const trigger = TRIGGERS.includes(config.trigger) ? config.trigger : DEFAULTS.trigger
  const language = LANGUAGES.includes(config.language) ? config.language : DEFAULTS.language
  const everyN = integerOption(config, 'everyNPrompts', 1, 50)
  const kinds = vocabularyOption(config, 'statusKinds')
  return {
    enabled: booleanOption(config, 'enabled'),
    trigger,
    enabledCadence: trigger === 'every-n' ? everyN : 1,
    everyNPrompts: everyN,
    preserveAccurateTitle: booleanOption(config, 'preserveAccurateTitle'),
    skipAcknowledgements: booleanOption(config, 'skipAcknowledgements'),
    language,
    maxTitleCjkCharacters: integerOption(config, 'maxTitleCjkCharacters', 6, 60),
    targetWords: integerOption(config, 'targetWords', 1, 20),
    maxInputBytes: integerOption(config, 'maxInputBytes', 512, 65536),
    maxOutputTokens: integerOption(config, 'maxOutputTokens', 64, 4096),
    timeoutMs: integerOption(config, 'timeoutMs', 1000, 300000),
    maxMessages: integerOption(config, 'maxMessages', 1, 60),
    maxCharsPerMessage: integerOption(config, 'maxCharsPerMessage', 20, 4000),
    statusKinds: kinds,
    workspaceMode: WORKSPACE_MODES.includes(config.workspaceMode) ? config.workspaceMode : DEFAULTS.workspaceMode,
    workspaces: workspaceListOption(config, 'workspaces'),
    keywordRules: keywordRuleOption(config, 'keywordRules', kinds),
    maxRetries: integerOption(config, 'maxRetries', 0, 3),
    route: provider === undefined ? undefined : { provider, model },
  }
}

/** Display width of a string: one cell per CJK or emoji glyph, half per latin. */
export function measureWidth(text) {
  let width = 0
  for (const char of String(text)) {
    if (ZERO_WIDTH_CHAR.test(char)) continue
    width += WIDE_CHAR.test(char) ? 1 : 0.5
  }
  return width
}

/**
 * Clip to a display width without splitting a surrogate pair. A clipped string
 * keeps one cell for an ellipsis so a cut word reads as cut, not as complete.
 */
export function clipToWidth(text, budget) {
  const source = String(text)
  if (measureWidth(source) <= budget) return source
  let out = ''
  for (const char of source) {
    if (measureWidth(out + char) > budget - 1) break
    out += char
  }
  const trimmed = out.trim()
  return trimmed.length === 0 ? trimmed : trimmed + ELLIPSIS
}

/** Truncate by code points, appending an ellipsis when something was dropped. */
export function clipText(text, maxChars) {
  const chars = Array.from(String(text))
  if (chars.length <= maxChars) return text
  return chars.slice(0, maxChars).join('') + ELLIPSIS
}

/** Drop control characters the sidebar row cannot render, then collapse spacing. */
export function normalizeContent(text) {
  let out = String(text)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (out.startsWith(BRACKET_OPEN)) {
    const close = out.indexOf(BRACKET_CLOSE)
    if (close > 0) out = out.slice(close + 1).trim()
  }
  if (out.length > 2 && out.startsWith(TICK) && out.endsWith(TICK)) out = out.slice(1, -1).trim()
  const emphasis = /^(?<marker>\*{1,3})(?<inner>\S(?:[\s\S]*\S)?)\k<marker>$/u.exec(out)
  const marker = emphasis?.groups?.['marker']
  const inner = emphasis?.groups?.['inner']
  if (marker !== undefined && inner !== undefined && !inner.includes(marker)) out = inner.trim()
  for (const [open, close] of WRAPPING_QUOTE_PAIRS) {
    if (out.length > open.length + close.length && out.startsWith(open) && out.endsWith(close)) {
      out = out.slice(open.length, out.length - close.length).trim()
    }
  }
  // The type glyph lives in the prefix; a model that repeats it would
  // otherwise double it up in front of the content.
  return out.replace(LEADING_PICTO, '').trim()
}

/** The emoji (or word) standing in for one vocabulary entry. */
export function entryGlyph(entry) {
  if (entry === undefined) return ''
  return entry.emoji.length > 0 ? entry.emoji : entry.label
}

/** Prefix shown before the content, such as "💻 ". */
export function statusPrefix(kind) {
  const glyph = entryGlyph(kind)
  return glyph.length > 0 ? glyph + ' ' : ''
}

/**
 * How many display cells the content may use once the prefix is accounted for.
 * Floored to a whole cell so the number quoted in the prompt is a plain integer
 * and the composed title never overshoots the budget.
 */
export function contentBudget(config, kind) {
  const prefix = statusPrefix(kind)
  return Math.max(2, Math.floor(config.maxTitleCjkCharacters - measureWidth(prefix)))
}

/**
 * Compose the final title: the type prefix plus a clipped, normalized body.
 * carryEmoji is the type emoji of the previous title, reused when this round
 * could not resolve a type, so the glyph never flickers away on a bad response.
 */
export function composeTitle(kind, content, config, carryEmoji, suffix = '') {
  const resolved = statusPrefix(kind)
  const prefix = resolved.length > 0
    ? resolved
    : typeof carryEmoji === 'string' && carryEmoji.length > 0 ? carryEmoji + ' ' : ''
  const tail = typeof suffix === 'string' ? suffix : ''
  const budget = Math.max(2, Math.floor(config.maxTitleCjkCharacters - measureWidth(prefix) - measureWidth(tail)))
  let body = clipToWidth(normalizeContent(content), budget)
  if (body.length === 0) return (prefix + tail).trimEnd()

  // The host stores titles in a bounded field; a vocabulary entry with a long
  // ZWJ emoji chain (or a carried legacy prefix) can push the composed title
  // past it even when the content budget is respected. Trim the body until the
  // whole title fits, so a title is never rejected at write time.
  let title = prefix + body + tail
  // Shrink by one display cell at a time; a body can measure 1 cell yet still
  // carry many bytes (a ZWJ chain), so fall back to dropping code points once
  // the cell walk stops making progress.
  const cells = measureWidth(body)
  for (let i = 0; i < cells + 8 && Buffer.byteLength(title, 'utf8') > TITLE_BYTE_CEILING; i += 1) {
    body = clipToWidth(body, Math.max(1, measureWidth(body) - 1))
    title = prefix + body + tail
  }
  while (Buffer.byteLength(title, 'utf8') > TITLE_BYTE_CEILING && body.length > 0) {
    body = Array.from(body).slice(0, -1).join('')
    title = prefix + body + tail
  }
  return body.length === 0 ? (prefix + tail).trimEnd() : title
}

/** Comparison key for "is this the same title": type glyph, spacing and case do not matter. */
export function titleDedupeKey(title) {
  return normalizeContent(splitTitle(String(title ?? '')).content)
    .toLocaleLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Compose a title that does not collide with the reserved titles of sibling
 * sessions in the same workspace.
 *
 * The model is told about existing titles first; this is the deterministic
 * backstop for when it still returns the same wording (identical forked
 * conversations are the typical case). A branch gets 「（分支）」 first, then
 * numbered suffixes; an ordinary near-duplicate gets 「（2）」, 「（3）」…
 * The suffix is accounted for in the display-width budget, so the title never
 * overshoots maxTitleCjkCharacters.
 */
export function composeUniqueTitle(kind, content, config, reservedKeys, carryEmoji, options = {}) {
  const reserved = reservedKeys instanceof Set ? reservedKeys : new Set(reservedKeys ?? [])
  const base = composeTitle(kind, content, config, carryEmoji)
  if (!reserved.has(titleDedupeKey(base))) return base
  const candidates = []
  if (options.branch === true) {
    candidates.push('（分支）')
    for (let n = 2; n <= 99; n += 1) candidates.push(`（分支${n}）`)
  }
  for (let n = 2; n <= 999; n += 1) candidates.push(`（${n}）`)
  for (const suffix of candidates) {
    const candidate = composeTitle(kind, content, config, carryEmoji, suffix)
    if (!reserved.has(titleDedupeKey(candidate))) return candidate
  }
  return base
}

/**
 * Split a title back into its type emoji and content. Old titles from the
 * retired two-emoji format keep only the first (type) glyph; a 【…】 legacy
 * prefix carries no emoji at all.
 */
export function splitTitle(title) {
  const text = String(title ?? '').trim()
  if (text.length === 0) return { emoji: '', content: '' }
  if (text.startsWith(BRACKET_OPEN)) {
    const close = text.indexOf(BRACKET_CLOSE)
    if (close > 0) return { emoji: '', content: text.slice(close + 1).trim() }
  }
  const run = LEADING_PICTO.exec(text)
  if (run === null) return { emoji: '', content: text }
  // A retired two-emoji title starts with two pictographs; the whole run is
  // consumed but only its first cluster (the type) is kept, so the old stage
  // glyph is dropped instead of being carried forward.
  const cluster = FIRST_EMOJI_CLUSTER.exec(run[0].trimEnd())
  return { emoji: cluster?.[0] ?? '', content: text.slice(run[0].length).trim() }
}

/** True when the message is a bare acknowledgement that cannot change the topic. */
export function acknowledgementOnly(text) {
  const trimmed = normalizeContent(text)
  if (trimmed.length === 0) return true
  if (measureWidth(trimmed) > 12) return false
  return ACK_PATTERN.test(trimmed)
}

/** Pick the closest allowed entry: exact label or glyph first, then containment. */
export function pickFromVocabulary(value, entries) {
  if (typeof value !== 'string') return undefined
  const needle = value.trim()
  if (needle.length === 0) return undefined
  const exact = entries.find(entry => entry.label === needle || (entry.emoji.length > 0 && entry.emoji === needle))
  if (exact !== undefined) return exact
  const inner = entries.find(entry => needle.includes(entry.label))
  if (inner !== undefined) return inner
  // Only accept the reverse direction for a real word: a single stray
  // character must not be read as the whole vocabulary entry.
  if (needle.length < 2) return undefined
  return entries.find(entry => entry.label.includes(needle))
}

/** Remove wrapping emphasis, quotes and label noise from one candidate line. */
function stripWrapping(text) {
  let out = String(text).trim()
  const emphasis = /^(?<marker>\*{1,3})(?<inner>\S(?:[\s\S]*\S)?)\k<marker>$/u.exec(out)
  const marker = emphasis?.groups?.['marker']
  const inner = emphasis?.groups?.['inner']
  if (marker !== undefined && inner !== undefined && !inner.includes(marker)) out = inner.trim()
  return normalizeContent(out.replace(LEADING_LABEL, ''))
}

/** First non-empty line of a model response. */
function firstLine(text) {
  return String(text).split(/\r?\n/u).map(item => item.trim()).find(item => item.length > 0) ?? ''
}

/** Pull the JSON object a model may wrap in prose or a fenced block. */
export function extractJson(text) {
  const source = String(text)
  let candidate = source
  const fenceStart = source.indexOf(FENCE)
  if (fenceStart >= 0) {
    const bodyStart = fenceStart + FENCE.length
    const fenceEnd = source.indexOf(FENCE, bodyStart)
    candidate = fenceEnd > bodyStart ? source.slice(bodyStart, fenceEnd) : source.slice(bodyStart)
    candidate = candidate.replace(/^\s*json\s*/iu, '')
  }
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Read the first present string value among several candidate keys. */
function readKey(object, keys) {
  for (const key of keys) {
    const value = object[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

/**
 * Turn raw model output into { kind, content }.
 *
 * The preferred shape is JSON ({"kind","title"}); a bare line is accepted too
 * so a chatty model still lands. A leftover stage field from an older prompt is
 * simply ignored.
 */
export function parseModelOutput(text, config) {
  const json = extractJson(text)
  if (json !== undefined) {
    const kind = readKey(json, ['kind', 'type', 'category', '类型', '类别'])
    const content = readKey(json, ['title', 'content', 'topic', 'name', '标题', '内容'])
    // A JSON object without a title is still a failed answer: returning the raw
    // JSON as "content" would put {"kind":"开发"} in the sidebar as the title.
    return { kind, content: content ?? '' }
  }
  return { kind: undefined, content: stripWrapping(firstLine(text)) }
}

/** Resolve one model response into the type entry plus the cleaned content. */
export function resolveParts(text, config) {
  const parsed = parseModelOutput(text, config)
  return {
    kind: pickFromVocabulary(parsed.kind, config.statusKinds),
    content: normalizeContent(parsed.content),
  }
}

/** Validate and compose the final title from one model response. */
export function resolveTitle(text, config, carryEmoji) {
  const parts = resolveParts(text, config)
  if (parts.content.length === 0) throw new Error('session-status-title: the model produced an empty title')
  return composeTitle(parts.kind, parts.content, config, carryEmoji)
}

/** Degraded title used when the model call fails and nothing is on screen yet. */
export function fallbackTitle(messages, config) {
  const first = messages[0]?.text ?? ''
  const content = clipToWidth(normalizeContent(first.replace(/[#>*_\u0060]/gu, ' ')), config.maxTitleCjkCharacters)
  return content.length > 0 ? content : undefined
}

/** Frame the selection as JSON so user text cannot break structural delimiters. */
export function frameInput(messages, currentTitle, existingTitles = []) {
  const payload = {
    currentTitle: currentTitle ?? null,
    userMessages: messages.map(message => ({ seq: message.seq, text: message.text })),
  }
  if (Array.isArray(existingTitles) && existingTitles.length > 0) {
    payload.existingTitles = existingTitles.slice(0, 40)
  }
  return JSON.stringify(payload)
}

/** Keep the oldest prompt as an anchor plus the newest window, bounded by count. */
// (The topic-change anchor is added on top of this by pickMessagesWithContext.)
export function pickMessages(messages, config) {
  const clipped = messages.map(message => ({ seq: message.seq, text: clipText(message.text, config.maxCharsPerMessage) }))
  if (clipped.length <= config.maxMessages) return clipped
  const tail = Math.max(1, config.maxMessages - 1)
  return [clipped[0], ...clipped.slice(clipped.length - tail)]
}

/**
 * A prompt where the user says the topic changed.
 *
 * The newest window alone often misses such a turn: the model keeps naming the
 * session after the opening topic while the user has long since moved on. This
 * finds the most recent turn that announced a change, so the sampler can keep it
 * next to the newest prompts.
 */
const TOPIC_CHANGE_PATTERN = /(换个话题|换个方向|新的问题|另一个问题|重新开始|重新规划|换个思路|不说这个|先不说这个|重新做|改成)/u

/** The last prompt that announced a topic change, or undefined. */
export function topicChangeAnchor(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = String(messages[i].text ?? '')
    if (TOPIC_CHANGE_PATTERN.test(text)) return messages[i]
  }
  return undefined
}

/**
 * Sample the conversation for the model: the opening prompt, the newest window,
 * and the last turn that announced a topic change.
 *
 * The topic-change anchor is what keeps a long session's title honest; without
 * it the model only ever sees the start of the conversation.
 */
export function pickMessagesWithContext(messages, config) {
  const picked = pickMessages(messages, config)
  // Everything already fits, so the anchor is in there too.
  if (messages.length <= config.maxMessages) return picked
  const anchor = topicChangeAnchor(messages)
  if (anchor === undefined) return picked
  const already = picked.some(message => message.seq === anchor.seq)
  if (already) return picked
  // Drop one of the newer window entries to make room for the anchor.
  return [picked[0], anchor, ...picked.slice(1, picked.length - 1)]
}

/**
 * Sample the conversation down to the configured byte budget. Long sessions
 * lose older middle prompts instead of failing the request outright.
 */
export function selectInput(messages, currentTitle, config, existingTitles = []) {
  let picked = pickMessagesWithContext(messages, config)
  let input = frameInput(picked, currentTitle, existingTitles)
  let guard = config.maxMessages + 8
  while (Buffer.byteLength(input, 'utf8') > config.maxInputBytes && picked.length > 1 && guard-- > 0) {
    picked = [picked[0], ...picked.slice(Math.max(2, Math.ceil(picked.length / 2)))]
    input = frameInput(picked, currentTitle, existingTitles)
  }
  while (Buffer.byteLength(input, 'utf8') > config.maxInputBytes && guard-- > 0) {
    const chars = Array.from(picked[0].text)
    if (chars.length <= 8) throw new Error('session-status-title: the newest prompt alone exceeds maxInputBytes')
    picked = [{ ...picked[0], text: chars.slice(0, Math.floor(chars.length / 2)).join('') + ELLIPSIS }]
    input = frameInput(picked, currentTitle, existingTitles)
  }
  if (Buffer.byteLength(input, 'utf8') > config.maxInputBytes) {
    throw new Error('session-status-title: could not fit the conversation into maxInputBytes')
  }
  return { messages: picked, input }
}

/** Highest message seq already covered by the accepted title, or -1. */
export function lastCoveredSeq(currentTitle) {
  const seqs = currentTitle?.messageSeqs ?? []
  return seqs.length === 0 ? -1 : Math.max(...seqs)
}

/**
 * The seqs a session/title event is allowed to cite, in the order the host
 * validates them: strictly earlier than the title event, drawn only from turns
 * a human typed (source.kind === 'user'), and never repeated.
 *
 * The host enforces exactly this and refuses to load a session whose log breaks
 * it, so every write path must run through here rather than trusting a plan
 * file, a backfill list, or an older title row.
 */
export function humanCitationSeqs(seqs, titleSeq, human) {
  // human === undefined means "the caller cannot tell which turns are human";
  // the ordering and distinctness rules still apply, and those are the two the
  // host checks first.
  const allowed = human === undefined ? undefined : new Set(human)
  const out = []
  const seen = new Set()
  for (const seq of Array.isArray(seqs) ? seqs : []) {
    if (!Number.isInteger(seq) || seq >= titleSeq || seen.has(seq)) continue
    if (allowed !== undefined && !allowed.has(seq)) continue
    seen.add(seq)
    out.push(seq)
  }
  return out.sort((a, b) => a - b)
}

/** True when a title row would still be refused by the host's log validator. */
export function isCitationCorrupt(seqs, titleSeq, human) {
  if (!Array.isArray(seqs)) return false
  if (seqs.length !== new Set(seqs).size) return true
  const allowed = new Set(human instanceof Set ? human : new Set(human ?? []))
  return seqs.some(seq => !Number.isInteger(seq) || seq >= titleSeq || !allowed.has(seq))
}

/** Widest prefix the current vocabularies can produce, in display cells. */
export function maxPrefixWidth(config) {
  const widest = entries => Math.max(...entries.map(entry => measureWidth(entryGlyph(entry))))
  const glyphs = Math.max(0, widest(config.statusKinds))
  return glyphs === 0 ? 0 : glyphs + measureWidth(' ')
}

/** System instruction for one whole-conversation title revision. */
export function buildSystemPrompt(config) {
  const labels = entries => entries.map(entry => entry.label).join('、')
  const budget = Math.max(2, Math.floor(config.maxTitleCjkCharacters - maxPrefixWidth(config)))
  const language = config.language === 'zh'
    ? '无论对话用什么语言，标题内容一律用中文书写。'
    : config.language === 'en'
      ? 'Write the title content in English regardless of the conversation language.'
      : '标题内容用对话的主要语言书写；中文对话写中文，英文对话写英文。'
  const keep = config.preserveAccurateTitle
    ? '若 currentTitle 仍然准确描述这个会话，就把它的类型和内容原样返回，不要改写；只有话题明显变化或扩展时才重写。'
    : '不要照抄 currentTitle，请独立给出当前最贴切的类型和内容。'
  const rules = Array.isArray(config.keywordRules) ? config.keywordRules : []
  const ruleHint = rules.length === 0
    ? ''
    : '\n- 如果对话里出现了这些关键词，kind 必须用对应的类型（优先级高于你自己的判断）：'
      + rules.map(rule => rule.keyword + '→' + rule.kind.label).join('、') + '。'
  return [
    '你在为 AI 编程助手（DeepSeek Harness）的一个会话命名。标题由程序拼成「一个类型表情 + 内容」，你只负责选类型和写内容。',
    '输入是一个 JSON 对象：userMessages 按时间顺序列出用户在这个会话里说过的话，为了节省长度可能省略了较早的部分；currentTitle 是当前标题，没有则为 null；existingTitles 是同工作区其他会话正在使用的标题，没有则为空。',
    '只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字，形如：',
    '{"kind":"开发","title":"DSH 自动改名插件"}',
    '字段要求：',
    '- kind 必须严格取自：' + labels(config.statusKinds) + '。',
    '- title 是不含表情的内容部分，**必须短**：中文不超过 ' + budget + ' 个字，其他语言约 ' + config.targetWords + ' 个词。',
    '- 表情由程序自动加在前面，title 里不要再写任何表情、方括号或【】。',
    '- title 要具体、可辨识，点明真正在做的对象或任务；不要用「帮助」「问题」「对话」「聊天」这类空泛词。',
    '- 不能与其他会话重名：有 existingTitles 时，不能与其中任何一条相同（忽略表情、空格、大小写和标点后也不能相同）；话题相近时，要写出这个会话独有的对象、阶段、动作或差异，不要只换一个同义词。',
    '- ' + language,
    '- ' + keep,
    '- 内容不足以命名时，给出最简短合理的类型和内容。',
    ruleHint,
  ].filter(line => line.length > 0).join('\n')
}
