import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildSystemPrompt,
  composeTitle,
  composeUniqueTitle,
  measureWidth,
  resolveConfig,
  resolveParts,
  selectInput,
  titleDedupeKey,
} from '../core.js'
import { apply } from '../index.js'

const config = resolveConfig({})
const kind = resolveParts('{"kind":"排查","title":"x"}', config).kind

function seedOtherTitle(home, sessionId, cwd, title) {
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, sessionId + '.json'), JSON.stringify({
    version: 7,
    record: { identity: { formatVersion: 4, createdAt: 1, cwd }, rows: { title: { ver: 1, seq: 1, val: title } } },
  }))
}

function makeContext(state, reply) {
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle: { register: provider => { state.provider = provider } },
    llm: {
      async prepareCall() {
        return {
          config: {},
          stream: async function* (options) {
            state.calls += 1
            state.lastSystem = options.system
            state.lastInput = JSON.parse(options.messages[0].content[0].text)
            yield { type: 'text-delta', text: reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
    get() { return undefined },
    inject: () => () => {},
    effect: () => {},
  }
  return ctx
}

test('titleDedupeKey ignores the type glyph, case and spacing', () => {
  assert.equal(titleDedupeKey('🔍 构建失败排查'), titleDedupeKey('💻 构建失败排查'))
  assert.equal(titleDedupeKey('🔍 DSH  Auto Title'), titleDedupeKey('💬 dsh auto title'))
})

test('composeUniqueTitle appends a width-safe suffix on collision', () => {
  const reserved = new Set([titleDedupeKey('🔍 构建失败排查')])
  assert.equal(composeUniqueTitle(kind, '构建失败排查', config, reserved, ''), '🔍 构建失败排查（2）')
  const branch = composeUniqueTitle(kind, '构建失败排查', config, reserved, '', { branch: true })
  assert.equal(branch, '🔍 构建失败排查（分支）')
  reserved.add(titleDedupeKey(branch))
  const branch2 = composeUniqueTitle(kind, '构建失败排查', config, reserved, '', { branch: true })
  assert.equal(branch2, '🔍 构建失败排查（分支2）')
  reserved.add(titleDedupeKey(branch2))
  // Clipping must leave room for the suffix, so the whole title still fits.
  const longText = '这是一个非常非常长的会话标题内容需要被裁剪'
  reserved.add(titleDedupeKey(composeTitle(kind, longText, config)))
  const long = composeUniqueTitle(kind, longText, config, reserved, '')
  assert.ok(measureWidth(long) <= config.maxTitleCjkCharacters, long + ' width=' + measureWidth(long))
  assert.ok(long.endsWith('（2）'), long)
  reserved.add(titleDedupeKey(long))
  const longBranch = composeUniqueTitle(kind, longText, config, reserved, '', { branch: true })
  assert.ok(measureWidth(longBranch) <= config.maxTitleCjkCharacters, longBranch + ' width=' + measureWidth(longBranch))
  assert.ok(longBranch.endsWith('（分支）'), longBranch)
})

test('selectInput sends existingTitles and the prompt forbids duplicate titles', () => {
  const selected = selectInput([{ seq: 1, text: '排查构建失败' }], null, config, ['🔍 构建失败排查'])
  assert.deepEqual(JSON.parse(selected.input).existingTitles, ['🔍 构建失败排查'])
  assert.ok(buildSystemPrompt(config).includes('不能与其他会话重名'))
  assert.equal('existingTitles' in JSON.parse(selectInput([{ seq: 1, text: 'x' }], null, config).input), false)
})

test('automatic naming avoids a sibling title already in the same workspace', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-dedupe-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })
  const cwd = '/tmp/dedupe-workspace'
  seedOtherTitle(home, 'session-other', cwd, '🔍 构建失败排查')
  seedOtherTitle(home, 'session-self', cwd, '🔍 旧标题')
  // Same title in a different workspace must not count as a collision.
  seedOtherTitle(home, 'session-elsewhere', '/tmp/elsewhere', '🔍 登录超时')

  const state = { provider: null, calls: 0, warnings: [], lastInput: null, lastSystem: '' }
  apply(makeContext(state, '{"kind":"排查","title":"构建失败排查"}'), {})
  const result = await state.provider.generate({
    session: { id: 'session-self', header: { cwd, isSeeded: false } },
    messages: [{ seq: 1, text: '帮我排查一下构建失败的问题' }],
    route: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    signal: new AbortController().signal,
  })
  assert.equal(result.title, '🔍 构建失败排查（2）')
  assert.deepEqual(state.lastInput.existingTitles, ['🔍 构建失败排查'])
  assert.ok(state.lastSystem.includes('不能与其他会话重名'))
  assert.equal(state.calls, 1)
})

test('a seeded fork ignores its inherited title on the first new prompt and gets a branch title', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-dedupe-fork-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })
  const cwd = '/tmp/fork-workspace'
  seedOtherTitle(home, 'session-original', cwd, '🔍 构建失败排查')
  const inherited = {
    title: '🔍 构建失败排查',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'session-status-title' },
  }
  let ownTitleExists = false
  const fork = {
    id: 'session-fork',
    header: { cwd, isSeeded: true },
    inheritedEventCount: 7,
    snapshotEvents(from) {
      if (from < 7) return []
      return ownTitleExists ? [{ type: 'session/title', seq: 8 }] : []
    },
  }
  const state = { provider: null, calls: 0, warnings: [], lastInput: null, lastSystem: '' }
  apply(makeContext(state, '{"kind":"排查","title":"构建失败排查"}'), { trigger: 'every-n', everyNPrompts: 50 })

  // One new prompt is far below the every-50 cadence, yet an inherited fork title
  // must be re-derived immediately.
  const result = await state.provider.generate({
    session: fork,
    messages: [{ seq: 1, text: '帮我排查构建失败' }, { seq: 10, text: '现在分支里改成先修登录超时' }],
    currentTitle: inherited,
    route: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    signal: new AbortController().signal,
  })
  assert.equal(state.calls, 1)
  assert.equal(result.title, '🔍 构建失败排查（分支）')
  assert.equal(state.lastInput.currentTitle, null)
  assert.deepEqual(state.lastInput.existingTitles, ['🔍 构建失败排查'])

  // Once the fork has its own title event, normal cadence applies again.
  ownTitleExists = true
  const waiting = await state.provider.generate({
    session: fork,
    messages: [
      { seq: 1, text: '帮我排查构建失败' },
      { seq: 10, text: '现在分支里改成先修登录超时' },
      { seq: 11, text: '再看看日志' },
    ],
    currentTitle: { title: result.title, messageSeqs: [1, 10], source: { kind: 'provider', provider: 'session-status-title' } },
    route: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    signal: new AbortController().signal,
  })
  assert.equal(state.calls, 1)
  assert.equal(waiting.title, result.title)
})
