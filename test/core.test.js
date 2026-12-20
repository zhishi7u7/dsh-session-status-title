import test from 'node:test'
import assert from 'node:assert/strict'

import {
  acknowledgementOnly,
  buildSystemPrompt,
  clipText,
  clipToWidth,
  composeTitle,
  contentBudget,
  DEFAULTS,
  extractJson,
  fallbackTitle,
  humanCitationSeqs,
  isCitationCorrupt,
  lastCoveredSeq,
  maxPrefixWidth,
  measureWidth,
  normalizeContent,
  parseModelOutput,
  parseVocabularyEntry,
  pickFromVocabulary,
  resolveConfig,
  resolveParts,
  resolveTitle,
  selectInput,
  splitTitle,
  statusPrefix,
  TITLE_BYTE_CEILING,
  normalizeWorkspacePath,
  workspaceAllowed,
  keywordMatch,
  topicChangeAnchor,
  pickMessagesWithContext,
} from '../core.js'

const config = resolveConfig({})

test('resolveConfig fills defaults and rejects bad rows', () => {
  assert.equal(config.enabled, true)
  assert.equal(config.trigger, 'every-n')
  assert.equal(config.maxTitleCjkCharacters, 16)
  assert.deepEqual(config.statusKinds.map(entry => entry.label), ['开发', '排查', '写作', '调研', '咨询', '运维'])
  assert.deepEqual(config.statusKinds.map(entry => entry.emoji), ['💻', '🔍', '📝', '🔬', '💬', '⚙️'])
  assert.equal(config.route, undefined)

  assert.throws(() => resolveConfig({ everyNPrompts: 0 }), /everyNPrompts/)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /enabled/)
  assert.throws(() => resolveConfig({ provider: 'p' }), /provider and model/)
  assert.deepEqual(resolveConfig({ provider: 'p', model: 'm' }).route, { provider: 'p', model: 'm' })
  assert.throws(() => resolveConfig({ statusKinds: [] }), /must not be empty/)
})

test('unknown trigger falls back to the default instead of throwing', () => {
  const resolved = resolveConfig({ trigger: 'sometimes' })
  assert.equal(resolved.trigger, 'every-n')
  assert.equal(resolved.enabledCadence, 3)
})

test('every-n cadence is honoured', () => {
  assert.equal(resolveConfig({ trigger: 'every-n', everyNPrompts: 4 }).enabledCadence, 4)
})

test('vocabulary entries parse with and without an emoji', () => {
  assert.deepEqual(parseVocabularyEntry('开发:💻'), { label: '开发', emoji: '💻' })
  assert.deepEqual(parseVocabularyEntry('开发：💻'), { label: '开发', emoji: '💻' })
  assert.deepEqual(parseVocabularyEntry('开发'), { label: '开发', emoji: '' })
  assert.equal(parseVocabularyEntry('   '), undefined)
  assert.deepEqual(resolveConfig({ statusKinds: '开发:💻，写作:📝' }).statusKinds, [
    { label: '开发', emoji: '💻' },
    { label: '写作', emoji: '📝' },
  ])
  assert.deepEqual(resolveConfig({ statusKinds: ['开发:💻', '开发:🔧'] }).statusKinds, [{ label: '开发', emoji: '💻' }])
})

test('width measurement counts CJK and emoji as one, latin as half', () => {
  assert.equal(measureWidth('中文'), 2)
  assert.equal(measureWidth('ab'), 1)
  assert.equal(measureWidth('💻🚧'), 2)
  assert.equal(measureWidth('⚙️'), 1)
})

test('the emoji prefix costs 1.5 cells, not eight', () => {
  const kinds = config.statusKinds
  assert.equal(statusPrefix(kinds[0]), '💻 ')
  // One emoji plus the half-cell space: 1.5 cells where 【开发·进行中】 took 8.
  assert.equal(measureWidth(statusPrefix(kinds[0])), 1.5)
  assert.equal(contentBudget(config, kinds[0]), 14)
  assert.equal(statusPrefix(undefined), '')
})

test('composeTitle clips the content so the whole title fits the budget', () => {
  const title = composeTitle(config.statusKinds[0], 'DSH 会话自动改名插件实现细节说明', config)
  assert.ok(title.startsWith('💻 '), title)
  assert.ok(measureWidth(title) <= config.maxTitleCjkCharacters, title + ' is too wide')
  assert.ok(title.endsWith('…'), title)
  assert.equal(composeTitle(config.statusKinds[0], '', config), '💻')
})

test('an unresolved kind carries the previous glyph forward', () => {
  const title = composeTitle(undefined, 'DSH 插件', config, '💻')
  assert.equal(title, '💻 DSH 插件')
  assert.equal(composeTitle(undefined, 'DSH 插件', config, ''), 'DSH 插件')
})

test('splitTitle returns the type emoji and content, dropping any retired second glyph', () => {
  assert.deepEqual(splitTitle('💻 DSH 插件'), { emoji: '💻', content: 'DSH 插件' })
  // An old two-emoji title keeps only the type glyph.
  assert.deepEqual(splitTitle('💻🚧 DSH 插件'), { emoji: '💻', content: 'DSH 插件' })
  assert.deepEqual(splitTitle('【开发·进行中】DSH 插件'), { emoji: '', content: 'DSH 插件' })
  assert.deepEqual(splitTitle('DSH 插件'), { emoji: '', content: 'DSH 插件' })
  assert.deepEqual(splitTitle(''), { emoji: '', content: '' })
})

test('normalizeContent strips prefixes, quotes, emoji and control characters', () => {
  assert.equal(normalizeContent('【开发·进行中】DSH 插件'), 'DSH 插件')
  assert.equal(normalizeContent('💻🚧 DSH 插件'), 'DSH 插件')
  assert.equal(normalizeContent('「DSH 插件」'), 'DSH 插件')
  assert.equal(normalizeContent('**DSH 插件**'), 'DSH 插件')
  assert.equal(normalizeContent('  多个   空格  '), '多个 空格')
  assert.equal(normalizeContent('a\u0007b'), 'a b')
})

test('clipText never splits a surrogate pair', () => {
  assert.equal(clipText('😀😀😀', 2), '😀😀…')
  assert.equal(clipText('abc', 10), 'abc')
})

test('clipping leaves a visible ellipsis instead of a silent cut', () => {
  const clipped = clipToWidth('DSH 会话自动改名插件', 6)
  assert.ok(clipped.endsWith('…'), clipped)
  assert.ok(measureWidth(clipped) <= 6, clipped)
  assert.equal(clipToWidth('短', 6), '短')
})

test('acknowledgements are recognised', () => {
  for (const text of ['继续', '好的', '谢谢！', 'ok', 'Thanks.', '嗯嗯']) {
    assert.equal(acknowledgementOnly(text), true, text)
  }
  for (const text of ['继续做插件', '帮我把标题改成中文', 'ok but change the colour']) {
    assert.equal(acknowledgementOnly(text), false, text)
  }
})

test('pickFromVocabulary prefers exact, then containment, and accepts an emoji', () => {
  const kinds = config.statusKinds
  assert.equal(pickFromVocabulary('开发', kinds)?.label, '开发')
  assert.equal(pickFromVocabulary('💻', kinds)?.label, '开发')
  assert.equal(pickFromVocabulary('前端开发', kinds)?.label, '开发')
  assert.equal(pickFromVocabulary('开', kinds), undefined)
  assert.equal(pickFromVocabulary(undefined, kinds), undefined)
})

test('extractJson handles fences, prose and broken payloads', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 })
  const fenced = String.fromCharCode(96, 96, 96)
  assert.deepEqual(extractJson(fenced + 'json\n{"a":2}\n' + fenced), { a: 2 })
  assert.deepEqual(extractJson('好的：{"a":3} 以上'), { a: 3 })
  assert.equal(extractJson('no json here'), undefined)
  assert.equal(extractJson('{"a":'), undefined)
})

test('parseModelOutput prefers JSON and ignores a leftover stage field', () => {
  assert.deepEqual(parseModelOutput('{"kind":"开发","title":"DSH 插件"}', config), {
    kind: '开发', content: 'DSH 插件',
  })
  // Older prompts asked for a stage; the field is simply ignored now.
  assert.deepEqual(parseModelOutput('{"kind":"开发","stage":"进行中","title":"DSH 插件"}', config), {
    kind: '开发', content: 'DSH 插件',
  })
  assert.deepEqual(parseModelOutput('登录超时', config), { kind: undefined, content: '登录超时' })
  // A legacy bracketed line loses the prefix, keeping only the content.
  assert.deepEqual(parseModelOutput('【排查·待确认】登录超时', config), { kind: undefined, content: '登录超时' })
  // JSON that carries no title must not leak its raw text as the title.
  assert.deepEqual(parseModelOutput('{"kind":"开发"}', config), { kind: '开发', content: '' })
})

test('resolveTitle always produces a prefixed, clipped title', () => {
  assert.equal(resolveTitle('{"kind":"开发","title":"DSH 插件"}', config), '💻 DSH 插件')
  // An out-of-vocabulary kind is dropped rather than shown raw.
  assert.equal(resolveTitle('{"kind":"随便","title":"DSH"}', config), 'DSH')
  // A model that repeats the glyphs must not double them up.
  assert.equal(resolveTitle('{"kind":"开发","title":"💻 DSH"}', config), '💻 DSH')
  assert.throws(() => resolveTitle('   ', config), /empty title/)
})

test('resolveParts returns the type entry plus the cleaned content', () => {
  const parts = resolveParts('{"kind":"写作","title":"发布公告"}', config)
  assert.equal(parts.kind.label, '写作')
  assert.equal(parts.content, '发布公告')
})

test('fallbackTitle clips the first message', () => {
  const title = fallbackTitle([{ seq: 1, text: '帮我把这个插件的标题改好一点' }], config)
  assert.ok(title.length > 0)
  assert.ok(measureWidth(title) <= config.maxTitleCjkCharacters)
  assert.equal(fallbackTitle([{ seq: 1, text: '   ' }], config), undefined)
})

test('selectInput keeps the anchor plus the newest window and fits the budget', () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({ seq: index + 1, text: '消息 ' + (index + 1) + ' ' + 'x'.repeat(50) }))
  const selected = selectInput(messages, '💻🚧 旧标题', { ...config, maxMessages: 6, maxInputBytes: 900 })
  assert.equal(selected.messages[0].seq, 1)
  assert.ok(selected.messages.length <= 6)
  assert.ok(Buffer.byteLength(selected.input, 'utf8') <= 900)
  const shrunk = selectInput([{ seq: 1, text: 'x'.repeat(4000) }], null, { ...config, maxInputBytes: 512 })
  assert.equal(shrunk.messages.length, 1)
  assert.ok(Buffer.byteLength(shrunk.input, 'utf8') <= 512)
})

test('lastCoveredSeq reports the highest covered seq', () => {
  assert.equal(lastCoveredSeq(undefined), -1)
  assert.equal(lastCoveredSeq({ messageSeqs: [] }), -1)
  assert.equal(lastCoveredSeq({ messageSeqs: [2, 9, 4] }), 9)
})

test('maxPrefixWidth matches the widest prefix the vocabulary allows', () => {
  assert.equal(maxPrefixWidth(config), 1.5)
  const wide = resolveConfig({ statusKinds: '开发:🖥️' })
  assert.equal(maxPrefixWidth(wide), 1.5)
})

test('humanCitationSeqs keeps only distinct earlier human seqs', () => {
  const human = new Set([8, 41, 90])
  // 41 is not human here on purpose: injected guidance shares the event type.
  const injected = new Set([8])
  assert.deepEqual(humanCitationSeqs([8, 41], 100, injected), [8])
  assert.deepEqual(humanCitationSeqs([8, 8, 8], 100, human), [8])
  // A seq at or after the title event cannot be cited: the title is newer.
  assert.deepEqual(humanCitationSeqs([90, 100, 140], 140, human), [90])
  assert.deepEqual(humanCitationSeqs([], 140, human), [])
  assert.deepEqual(humanCitationSeqs(undefined, 140, human), [])
  // Junk that a hand-edited plan might carry is dropped, not written through.
  assert.deepEqual(humanCitationSeqs([8, '41', null, 3.5, -1], 100, human), [8])
  assert.deepEqual(humanCitationSeqs([90, 8], 140, human), [8, 90])
})

test('isCitationCorrupt mirrors the host log validator', () => {
  const human = new Set([8, 90])
  assert.equal(isCitationCorrupt([8], 100, human), false)
  assert.equal(isCitationCorrupt([8, 41], 100, human), true) // not human
  assert.equal(isCitationCorrupt([8, 8], 100, human), true) // duplicated
  assert.equal(isCitationCorrupt([8, 100], 100, human), true) // not earlier
  assert.equal(isCitationCorrupt([], 100, human), false)
  assert.equal(isCitationCorrupt(undefined, 100, human), false)
  // Applying the sanitiser must always produce a row the validator accepts.
  for (const input of [[8, 41, 41, 900], [41], [900], [90, 8, 'x']]) {
    const fixed = humanCitationSeqs(input, 100, human)
    assert.equal(isCitationCorrupt(fixed, 100, human), false)
  }
})

test('a composed title never exceeds the host byte ceiling', () => {
  // A long ZWJ emoji chain as a vocabulary glyph plus max-length content is the
  // worst case: display cells stay under budget while UTF-8 bytes blow past it.
  const wide = resolveConfig({ statusKinds: '开发:👨‍👩‍👧‍👦', maxTitleCjkCharacters: 60 })
  const title = composeTitle(wide.statusKinds[0], '很'.repeat(60), wide)
  assert.ok(Buffer.byteLength(title, 'utf8') <= TITLE_BYTE_CEILING, String(Buffer.byteLength(title, 'utf8')))
  assert.ok(title.startsWith('👨‍👩‍👧‍👦 '))
  // The normal case still produces the full title.
  const normal = composeTitle(config.statusKinds[0], 'DSH 自动改名插件', config)
  assert.equal(normal, '💻 DSH 自动改名插件')
})

test('workspaceAllowed honours the three scopes', () => {
  const only = resolveConfig({ workspaceMode: 'only', workspaces: ['/a/one'] })
  assert.equal(workspaceAllowed(only, '/a/one'), true)
  assert.equal(workspaceAllowed(only, '/a/one/sub/dir'), true)
  assert.equal(workspaceAllowed(only, '/a/two'), false)

  const except = resolveConfig({ workspaceMode: 'except', workspaces: ['/a/one'] })
  assert.equal(workspaceAllowed(except, '/a/one'), false)
  assert.equal(workspaceAllowed(except, '/a/one/sub'), false)
  assert.equal(workspaceAllowed(except, '/a/two'), true)

  const all = resolveConfig({})
  assert.equal(all.workspaceMode, 'all')
  assert.equal(workspaceAllowed(all, '/anything'), true)
  assert.equal(workspaceAllowed(all, undefined), true)

  // A prefix that is not a path boundary must not match.
  assert.equal(workspaceAllowed(only, '/a/onesie'), false)
  // An unknown cwd never silently disables the plugin.
  assert.equal(workspaceAllowed(only, undefined), true)
})

test('normalizeWorkspacePath makes hand-written paths comparable', () => {
  assert.equal(normalizeWorkspacePath('/a/b/'), '/a/b')
  assert.equal(normalizeWorkspacePath('  /a//b  '), '/a/b')
  assert.equal(normalizeWorkspacePath(''), '')
  assert.equal(normalizeWorkspacePath(undefined), '')
  const home = process.env.HOME ?? ''
  assert.equal(normalizeWorkspacePath('~/x'), home + '/x')
  // resolveConfig stores them normalised and de-duplicated.
  const config = resolveConfig({ workspaceMode: 'only', workspaces: ['/a/b/', '/a/b', ''] })
  assert.deepEqual(config.workspaces, ['/a/b'])
  assert.deepEqual(resolveConfig({}).workspaces, [])
})

test('keyword rules pin a type and outrank the model', () => {
  const config = resolveConfig({ keywordRules: '论文:写作\n部署:运维\n论文:写作' })
  assert.equal(config.keywordRules.length, 2)
  assert.equal(config.keywordRules[0].kind.label, '写作')
  assert.equal(keywordMatch(config.keywordRules, '帮我写一篇论文的摘要').label, '写作')
  assert.equal(keywordMatch(config.keywordRules, '部署到服务器').label, '运维')
  assert.equal(keywordMatch(config.keywordRules, '随便聊聊'), undefined)
  // A rule naming a type that is not in the vocabulary is dropped.
  const bad = resolveConfig({ keywordRules: '论文:不存在的类型' })
  assert.deepEqual(bad.keywordRules, [])
})

test('the longest matching keyword wins', () => {
  const config = resolveConfig({ keywordRules: '论文:写作\n论文格式:排查' })
  assert.equal(keywordMatch(config.keywordRules, '论文格式不对').label, '排查')
  assert.equal(keywordMatch(config.keywordRules, '写论文').label, '写作')
})

test('the topic-change anchor is kept next to the newest prompts', () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({ seq: index + 1, text: '消息 ' + (index + 1) }))
  messages[9] = { seq: 10, text: '换个话题，我想做点别的' }
  const anchor = topicChangeAnchor(messages)
  assert.equal(anchor.seq, 10)
  const picked = pickMessagesWithContext(messages, { ...config, maxMessages: 5, maxCharsPerMessage: 100 })
  assert.ok(picked.some(message => message.seq === 10), JSON.stringify(picked.map(m => m.seq)))
  assert.ok(picked.length <= 5)
  // Without a topic change the sampling is unchanged.
  const plain = Array.from({ length: 20 }, (_, index) => ({ seq: index + 1, text: '消息 ' + (index + 1) }))
  assert.equal(topicChangeAnchor(plain), undefined)
})

test('the prompt states the real content budget and forbids emoji in the body', () => {
  const prompt = buildSystemPrompt(config)
  assert.ok(prompt.includes('不超过 14 个字'), prompt.slice(0, 500))
  assert.ok(prompt.includes('开发'))
  assert.ok(prompt.includes('不要再写任何表情'))
  // The retired stage field must not be asked for any more.
  assert.equal(prompt.includes('"stage"'), false)
  assert.equal(prompt.includes('进度'), false)
})

test('the prompt tells the model about the keyword rules', () => {
  const config = resolveConfig({ keywordRules: '论文:写作' })
  const prompt = buildSystemPrompt(config)
  assert.ok(prompt.includes('论文'), prompt.slice(-400))
  assert.ok(prompt.includes('写作'), prompt.slice(-400))
})
