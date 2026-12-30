import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, sanitizePatch, settingsView, vocabularyText, SETTINGS_PATH } from '../index.js'
import { resolveConfig } from '../core.js'

/** Minimal stand-in for the Cordis context: records the provider, fakes the LLM. */
function makeContext(reply) {
  const state = { provider: undefined, calls: 0, warnings: [] }
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle: { register: provider => { state.provider = provider } },
    llm: {
      async prepareCall() {
        return {
          config: {},
          stream: async function* () {
            state.calls += 1
            yield { type: 'text-delta', text: typeof reply === 'function' ? reply() : reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
    inject: () => () => {},
    effect: () => {},
  }
  return { ctx, state }
}

/** A snapshot of a title this plugin itself wrote; "ours" keys on its source. */
const titled = (title, messageSeqs) => ({
  title,
  messageSeqs,
  source: { kind: 'provider', provider: 'session-status-title' },
})

/** A snapshot of the plain title the host writes before any provider runs. */
const fallbackTitled = (title, messageSeqs) => ({ title, messageSeqs, source: { kind: 'fallback' } })

const request = (messages, currentTitle) => ({
  messages,
  currentTitle,
  route: { provider: 'p', model: 'm' },
  signal: new AbortController().signal,
  session: { id: 'session-00000000-0000-0000-0000-000000000000' },
})

test('a fresh prompt produces an emoji-prefixed title', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"DSH 自动改名插件"}')
  apply(ctx, {})
  assert.equal(state.provider.id, 'session-status-title')
  const result = await state.provider.generate(request([{ seq: 1, text: '帮我做一个自动改会话标题的插件' }]))
  assert.equal(result.title, '💻 DSH 自动改名插件')
  assert.deepEqual(result.messageSeqs, [1])
  assert.deepEqual(result.model, { provider: 'p', model: 'm' })
})

test('an acknowledgement neither counts nor spends a model call', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"不该出现"}')
  apply(ctx, {})
  const current = titled('💻 DSH 插件', [1])
  const result = await state.provider.generate(request([{ seq: 1, text: '做插件' }, { seq: 2, text: '谢谢' }], current))
  assert.equal(result.title, current.title)
  assert.equal(state.calls, 0)
})

test('the first meaningful prompt is named at once, then every N prompts', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"新标题"}')
  apply(ctx, { trigger: 'every-n', everyNPrompts: 3 })

  // The host writes its own fallback title before the provider runs; that must
  // not be mistaken for "already named", or the session freezes on message one.
  const fallback = fallbackTitled('帮我做插件', [1])
  const first = await state.provider.generate(request([{ seq: 1, text: '帮我做插件' }], fallback))
  assert.equal(first.title, '💻 新标题')
  assert.deepEqual(first.messageSeqs, [1])
  assert.equal(state.calls, 1)

  // Named by us: the next two prompts keep the title, the third one revises it.
  const accepted = titled(first.title, first.messageSeqs)
  const waiting = await state.provider.generate(
    request([{ seq: 1, text: '帮我做插件' }, { seq: 2, text: '再加个设置页' }], accepted),
  )
  assert.equal(waiting.title, accepted.title)
  assert.equal(state.calls, 1)

  const stillWaiting = await state.provider.generate(
    request([{ seq: 1, text: '帮我做插件' }, { seq: 2, text: '再加个设置页' }, { seq: 3, text: '标题要能改' }], accepted),
  )
  assert.equal(stillWaiting.title, accepted.title)
  assert.equal(state.calls, 1)

  const revised = await state.provider.generate(
    request([
      { seq: 1, text: '帮我做插件' },
      { seq: 2, text: '再加个设置页' },
      { seq: 3, text: '标题要能改' },
      { seq: 4, text: '长度也要能改' },
    ], accepted),
  )
  assert.equal(revised.title, '💻 新标题')
  assert.equal(state.calls, 2)
})

test('a session that opens on an acknowledgement waits for the first real prompt', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"不该出现"}')
  apply(ctx, { trigger: 'every-n', everyNPrompts: 3 })

  const empty = await state.provider.generate(request([{ seq: 1, text: '继续' }]))
  assert.equal(state.calls, 0)

  const fallback = fallbackTitled('继续', [1])
  const stillEmpty = await state.provider.generate(
    request([{ seq: 1, text: '继续' }, { seq: 2, text: '好的' }], fallback),
  )
  assert.equal(stillEmpty.title, fallback.title)
  assert.equal(state.calls, 0)

  const named = await state.provider.generate(
    request([{ seq: 1, text: '继续' }, { seq: 2, text: '好的' }, { seq: 3, text: '帮我把插件的工作区开关做出来' }], fallback),
  )
  assert.equal(named.title, '💻 不该出现')
  assert.equal(state.calls, 1)
})

test('a manually renamed session is never overwritten', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"不该出现"}')
  apply(ctx, {})
  const manual = { title: '我自己起的名', messageSeqs: [1], source: { kind: 'user' } }
  const result = await state.provider.generate(
    request([{ seq: 1, text: 'a' }, { seq: 2, text: '换个话题聊聊部署' }], manual),
  )
  assert.equal(result.title, '我自己起的名')
  assert.equal(state.calls, 0)
})

test('a kind change swaps the leading emoji', async () => {
  const { ctx, state } = makeContext('{"kind":"排查","title":"登录超时"}')
  apply(ctx, { trigger: 'every-prompt' })
  const current = titled('💻 登录超时', [1])
  const result = await state.provider.generate(request([{ seq: 1, text: 'x' }, { seq: 2, text: '改成排查一下登录超时' }], current))
  assert.equal(result.title, '🔍 登录超时')
})

test('an unresolvable kind carries the previous glyph instead of dropping it', async () => {
  const { ctx, state } = makeContext('{"kind":"不知道","title":"DSH 插件"}')
  apply(ctx, { trigger: 'every-prompt' })
  const current = titled('💻 旧标题', [1])
  const result = await state.provider.generate(request([{ seq: 1, text: 'x' }, { seq: 2, text: '换个话题聊聊部署' }], current))
  assert.equal(result.title, '💻 DSH 插件')
})

test('a legacy two-emoji title still yields its type glyph to carry forward', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"DSH 插件"}')
  apply(ctx, { trigger: 'every-prompt' })
  const result = await state.provider.generate(
    request([{ seq: 1, text: 'x' }, { seq: 2, text: '继续做插件' }], titled('🔍🚧 旧标题', [1])),
  )
  assert.equal(result.title, '💻 DSH 插件')
})

test('a retired stage field in an older title is not kept', async () => {
  const { ctx, state } = makeContext('{"kind":"随便","title":"保留旧表情"}')
  apply(ctx, { trigger: 'every-prompt' })
  // The old title's second emoji (🚧) is dropped; only the type glyph survives.
  const result = await state.provider.generate(
    request([{ seq: 1, text: 'x' }, { seq: 2, text: '继续做插件' }], titled('💻🚧 旧标题', [1])),
  )
  assert.equal(result.title, '💻 保留旧表情')
})

test('a failed title request keeps an owned title, and rejects when the session has none yet', async () => {
  const ctx = {
    logger: () => ({ warn: () => {} }),
    sessionTitle: { register: provider => { ctx.provider = provider } },
    llm: {
      async prepareCall() {
        return {
          config: {},
          stream: async function* () {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'E_BOOM' } } }
          },
        }
      },
    },
    inject: () => () => {},
    effect: () => {},
  }
  apply(ctx, {})
  const current = titled('🔍 登录超时', [1])
  const kept = await ctx.provider.generate(request([{ seq: 1, text: 'x' }, { seq: 2, text: '换个话题聊聊部署' }], current))
  assert.equal(kept.title, current.title)
  assert.deepEqual(kept.messageSeqs, [1])
  // A restate after a failed revision must not claim a model produced it.
  assert.equal('model' in kept, false)

  // No title of our own yet: reject so the host keeps its fallback and the
  // next prompt retries, instead of recording the fallback as a provider title.
  await assert.rejects(
    ctx.provider.generate(request([{ seq: 1, text: '帮我把登录接口的超时问题查一下' }])),
    /boom/,
  )
})

test('a failed first request leaves the next prompt to retry instead of freezing on the fallback', async () => {
  let fail = true
  const state = { provider: null, calls: 0, warnings: [] }
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle: { register: provider => { state.provider = provider } },
    llm: {
      async prepareCall() {
        return {
          config: {},
          stream: async function* () {
            state.calls += 1
            if (fail) {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 rate limited', code: 'RATE_LIMIT' } } }
              return
            }
            yield { type: 'text-delta', text: '{"kind":"排查","title":"换包签名校验失败"}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
    inject: () => () => {},
    effect: () => {},
  }
  apply(ctx, {})
  await assert.rejects(
    state.provider.generate(request([{ seq: 9, text: '失败: 无法核实新版宿主签名或文件归属，取消换包。' }])),
    /429/,
  )
  // The host kept its fallback title (raw first-message text).
  const fallback = fallbackTitled('失败: 无法核实新版宿主签名', [9])
  fail = false
  const first = await state.provider.generate(request([{ seq: 27, text: '模型换好了，继续看这个报错' }], fallback))
  assert.equal(state.calls, 2)
  assert.equal(first.title, '🔍 换包签名校验失败')
})

test('a provider title without a type prefix counts as unnamed and is re-derived', async () => {
  // Reproduces the stuck state: the host fallback text was recorded as a
  // provider title, so the title looked named but had no type glyph.
  const { ctx, state } = makeContext('{"kind":"排查","title":"换包签名校验失败"}')
  apply(ctx, { trigger: 'every-n', everyNPrompts: 50 })
  const stillFallback = titled('失败: 无法核实新版宿主签名', [9])
  const result = await state.provider.generate(request([
    { seq: 9, text: '失败: 无法核实新版宿主签名或文件归属，取消换包。' },
    { seq: 27, text: '换了个模型，再看下这个问题' },
  ], stillFallback))
  assert.equal(state.calls, 1)
  assert.equal(result.title, '🔍 换包签名校验失败')
})

test('a registration clash is reported and never thrown', () => {
  const ctx = {
    logger: () => ({ warn: message => { ctx.warning = message } }),
    sessionTitle: { register: () => { throw new Error('provider already registered') } },
    llm: {},
    inject: () => () => {},
    effect: () => {},
  }
  apply(ctx, {})
  assert.match(ctx.warning, /already registered/)
})

test('a disabled row registers no provider at all', () => {
  const { ctx, state } = makeContext('{}')
  apply(ctx, { enabled: false })
  assert.equal(state.provider, undefined)
})

/** Fake context that lets a test control the terminal finish reason. */
function makeContextWithFinish(reply, finishKind, effortSeen) {
  const state = { provider: undefined, calls: 0, warnings: [] }
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle: { register: provider => { state.provider = provider } },
    llm: {
      async prepareCall(config, signal, configure) {
        if (typeof configure === 'function') {
          const controls = {}
          const out = configure(controls, { reasoning: { efforts: [{ id: 'max' }] } })
          effortSeen.push(out.reasoningEffort)
        }
        return {
          config: {},
          stream: async function* () {
            state.calls += 1
            yield { type: 'text-delta', text: typeof reply === 'function' ? reply() : reply }
            yield { type: 'finish', reason: { kind: finishKind } }
          },
        }
      },
    },
    inject: () => () => {},
    effect: () => {},
  }
  return { ctx, state }
}

test('a truncated stream still yields the title it already produced', async () => {
  // Thinking models spend reasoning tokens against maxTokens; the answer JSON
  // often arrives complete before the budget runs out. Dropping that text was
  // why a long session kept its first-prompt title.
  const effortSeen = []
  const { ctx, state } = makeContextWithFinish(
    '{"kind":"排查","title":"标题不再更新"}',
    'max-tokens',
    effortSeen,
  )
  apply(ctx, {})
  const result = await state.provider.generate(request([{ seq: 1, text: '帮我查一下标题为什么不更新' }]))
  assert.equal(result.title, '🔍 标题不再更新')
})

test('the title request picks the lowest reasoning effort the model offers', async () => {
  const effortSeen = []
  const { ctx, state } = makeContextWithFinish('{"kind":"开发","title":"X"}', 'stop', effortSeen)
  apply(ctx, {})
  await state.provider.generate(request([{ seq: 1, text: '做点东西' }]))
  assert.deepEqual(effortSeen, ['max'])
})

test('a model without reasoning metadata gets no reasoning effort at all', async () => {
  const effortSeen = []
  const state = { provider: null, calls: 0, warnings: [] }
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle: { register: provider => { state.provider = provider } },
    llm: {
      async prepareCall(config, signal, configure) {
        if (typeof configure === 'function') effortSeen.push(configure({}, {}))
        return {
          config: {},
          stream: async function* () {
            state.calls += 1
            yield { type: 'text-delta', text: '{"kind":"开发","title":"X"}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
    inject: () => () => {},
    effect: () => {},
  }
  apply(ctx, {})
  await state.provider.generate(request([{ seq: 1, text: '做点东西' }]))
  assert.deepEqual(effortSeen, [{}])
})

test('a workspace outside the scope never spends a model call', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"不该出现"}')
  apply(ctx, { workspaceMode: 'only', workspaces: ['/allowed/workspace'] })
  const outside = {
    ...request([{ seq: 1, text: '帮我做点东西' }]),
    session: {
      id: 'session-00000000-0000-0000-0000-000000000000',
      header: { cwd: '/other/workspace' },
    },
  }
  const result = await state.provider.generate(outside)
  assert.equal(state.calls, 0)
  // The host's validateResult rejects anything that is not an object, so an
  // out-of-scope session still answers — with the plain first message, no emoji.
  assert.equal(result.title, '帮我做点东西')
  assert.deepEqual(result.messageSeqs, [1])
  assert.equal(result.title.includes('💻'), false)
})

test('an out-of-scope session keeps the title already on screen', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"不该出现"}')
  apply(ctx, { workspaceMode: 'only', workspaces: ['/allowed/workspace'] })
  const outside = {
    ...request([{ seq: 1, text: '帮我做点东西' }], { title: '💻 已有标题', messageSeqs: [1] }),
    session: { id: 'session-00000000-0000-0000-0000-000000000000', header: { cwd: '/other/workspace' } },
  }
  const result = await state.provider.generate(outside)
  assert.equal(state.calls, 0)
  assert.equal(result.title, '💻 已有标题')
  assert.deepEqual(result.messageSeqs, [1])
})

test('a workspace inside the scope is retitled', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"被改名了"}')
  apply(ctx, { workspaceMode: 'only', workspaces: ['/allowed/workspace'] })
  const inside = {
    ...request([{ seq: 1, text: '帮我做点东西' }]),
    session: {
      id: 'session-00000000-0000-0000-0000-000000000000',
      header: { cwd: '/allowed/workspace/project' },
    },
  }
  const result = await state.provider.generate(inside)
  assert.equal(state.calls, 1)
  assert.equal(result.title, '💻 被改名了')
})

test('a keyword rule overrides the type the model chose', async () => {
  const { ctx, state } = makeContext('{"kind":"咨询","title":"论文摘要"}')
  apply(ctx, { keywordRules: '论文:写作' })
  const result = await state.provider.generate(request([{ seq: 1, text: '帮我写论文摘要' }]))
  assert.equal(result.title, '📝 论文摘要')
  assert.equal(state.calls, 1)
})

test('an unparsable answer is retried once', async () => {
  const { ctx, state } = makeContext('抱歉，我无法完成这个请求。')
  apply(ctx, { maxRetries: 1 })
  // The retry still produced nothing usable: reject instead of claiming a
  // title, so the host keeps its fallback and the next prompt tries again.
  await assert.rejects(
    state.provider.generate(request([{ seq: 1, text: '帮我做个插件' }])),
    /empty title/,
  )
  assert.equal(state.calls, 2)
})

test('a retry that succeeds returns the parsed title', async () => {
  let attempt = 0
  const { ctx, state } = makeContext(() => {
    attempt += 1
    return attempt === 1 ? '不是 JSON' : '{"kind":"开发","title":"重试成功"}'
  })
  apply(ctx, { maxRetries: 1 })
  const result = await state.provider.generate(request([{ seq: 1, text: '帮我做个插件' }]))
  assert.equal(result.title, '💻 重试成功')
  assert.equal(state.calls, 2)
})

test('two overlapping requests for one session only spend one model call', async () => {
  const { ctx, state } = makeContext('{"kind":"开发","title":"并发"}')
  apply(ctx, {})
  const req = request([{ seq: 1, text: '帮我做个插件' }])
  const [first, second] = await Promise.all([
    state.provider.generate(req),
    state.provider.generate(req),
  ])
  assert.equal(state.calls, 1)
  assert.equal(typeof first.title, 'string')
  assert.equal(typeof second.title, 'string')
})

test('the settings view round-trips through sanitizePatch', () => {
  const config = resolveConfig({})
  const view = settingsView(config)
  assert.equal(vocabularyText(config.statusKinds), '开发:💻、排查:🔍、写作:📝、调研:🔬、咨询:💬、运维:⚙️')
  assert.equal('statusStages' in view, false)
  assert.equal(view.maxTitleCjkCharacters, 16)
  assert.equal(view.keywordRules, '')
  assert.equal(view.maxRetries, 1)

  const patch = sanitizePatch({ ...view, enabled: false, maxTitleCjkCharacters: 20, statusKinds: '开发:💻，写作:📝' })
  assert.equal(patch.enabled, false)
  assert.equal(patch.maxTitleCjkCharacters, 20)
  assert.deepEqual(patch.statusKinds, ['开发:💻', '写作:📝'])
  assert.equal(patch.everyNPrompts, 3)
  assert.deepEqual(resolveConfig(patch).statusKinds.map(entry => entry.emoji), ['💻', '📝'])
  const rules = sanitizePatch({ keywordRules: '论文:写作' })
  assert.equal(rules.keywordRules, '论文:写作')
  assert.deepEqual(resolveConfig(rules).keywordRules.map(rule => rule.kind.label), ['写作'])
  assert.equal(sanitizePatch({ maxRetries: 9 }).maxRetries, undefined)
})

test('sanitizePatch rejects junk and empty vocabularies', () => {
  assert.deepEqual(sanitizePatch({ enabled: 'yes', trigger: 'nope', maxTitleCjkCharacters: 999 }), {})
  assert.equal(sanitizePatch({ statusKinds: '   ' }).statusKinds, undefined)
  assert.equal(sanitizePatch({ language: 'fr' }).language, undefined)
  assert.equal(SETTINGS_PATH, '/plugins/dsh-session-status-title/config.json')
})
