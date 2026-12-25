import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { apply, readStoredEvents } from '../index.js'

const SID_A = 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const SID_LIVE = 'session-cccccccc-cccc-cccc-cccc-cccccccccccc'

/** Minimal HTTP route + fake LLM + fake host services for the settings handler. */
function makeContext(state, { reply, liveSessions = new Map(), titleService } = {}) {
  const llm = {
    async prepareCall(options) {
      state.calls += 1
      state.lastPrepare = options
      return {
        config: {},
        stream: async function* () {
          yield { type: 'text-delta', text: typeof reply === 'function' ? reply() : reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const sessionTitle = {
    register(provider) { state.provider = provider },
    refresh: titleService,
  }
  const sessions = {
    get: id => liveSessions.get(id),
    list: () => [...liveSessions.values()],
  }
  const child = {
    get(key) {
      if (key === 'webServer') return { register(route) { state.handler = route.handler; return () => {} } }
      if (key === 'configEditor') return { async edit() {} }
      return undefined
    },
    effect(fn) { return typeof fn === 'function' ? fn() : undefined },
    fiber: { entry: { options: { config: {} } } },
  }
  const ctx = {
    logger: () => ({ warn: message => state.warnings.push(message) }),
    sessionTitle,
    llm,
    sessions,
    get(key) {
      if (key === 'sessions') return sessions
      if (key === 'sessionTitle') return sessionTitle
      return child.get(key)
    },
    inject(deps, callback) { callback(child); return () => {} },
    effect() {},
  }
  return ctx
}

function makeReq(method, body) {
  return {
    method,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
}

function makeRes() {
  const out = { status: 0, body: '' }
  return {
    writeHead(status) { out.status = status },
    end(body) { out.body = String(body ?? '') },
    get result() { return { status: out.status, json: out.body.length > 0 ? JSON.parse(out.body) : null } },
  }
}

async function call(state, method, body) {
  assert.ok(state.handler, 'the settings route must be registered')
  const res = makeRes()
  await state.handler(makeReq(method, body), res)
  return res.result
}

async function waitDone(state, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const { json } = await call(state, 'GET')
    if (json?.resetJob !== null && json?.resetJob?.status !== 'running') return json.resetJob
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('reset job did not finish in time')
}

function baseEvents(sid, cwd, prompt, oldTitle, source = { kind: 'provider', provider: 'session-status-title' }) {
  return [
    { type: 'session', version: 4, id: sid, createdAt: 1, cwd, isSeeded: false },
    { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: prompt }], source: { kind: 'user' } } },
    { type: 'request/header', seq: 2, time: 2, data: { header: { config: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } } },
    { type: 'session/title', seq: 3, time: 3, data: { title: oldTitle, messageSeqs: [1], source } },
  ]
}

function seedStoredSession(home, { sid, cwd, events, title, isSeeded = false, createdAt = 1 }) {
  const dir = join(home, 'sessions', 'encoded-workspace', sid)
  mkdirSync(dir, { recursive: true })
  const log = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(log, zstdCompressSync(Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n')))
  const cache = join(home, 'storages', 'session_projcache', 'sessions', sid + '.json')
  mkdirSync(dirname(cache), { recursive: true })
  writeFileSync(cache, JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt, cwd, isSeeded },
      rows: { title: { ver: 1, seq: 3, val: title } },
    },
  }))
  return { log, cache }
}

test('one-click workspace reset renames stored sessions and updates log and cache', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-reset-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })

  const workspace = '/tmp/example-workspace'
  const eventsA = baseEvents(SID_A, workspace, '给我配一个午夜色，就是深蓝色', '给我配一个午夜色 就是深蓝色')
  const filesA = seedStoredSession(home, { sid: SID_A, cwd: workspace, events: eventsA, title: '给我配一个午夜色 就是深蓝色' })

  // A conversation from another workspace must never be touched.
  const otherCwd = '/tmp/other-workspace'
  const otherEvents = baseEvents(SID_B, otherCwd, '别的项目', '别的项目标题')
  const filesB = seedStoredSession(home, { sid: SID_B, cwd: otherCwd, events: otherEvents, title: '别的项目标题' })

  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null }
  apply(makeContext(state, { reply: '{"kind":"排查","title":"夜间主题配色调整"}' }), {})

  const started = await call(state, 'POST', { action: 'reset-workspace', workspace })
  assert.equal(started.status, 200)
  assert.equal(started.json.ok, true)
  assert.equal(started.json.resetJob.total, 1)

  const job = await waitDone(state)
  assert.equal(job.status, 'done')
  assert.equal(job.processed, 1)
  assert.equal(job.succeeded, 1)
  assert.equal(job.failed, 0)
  assert.equal(job.items[0].status, 'ok')
  assert.equal(job.items[0].before, '给我配一个午夜色 就是深蓝色')
  assert.equal(job.items[0].after, '🔍 夜间主题配色调整')
  assert.equal(state.calls, 1)
  assert.deepEqual(state.lastPrepare, { provider: 'workbuddy', model: 'deepseek-v4.1-flash', maxTokens: 1500 })

  const afterEvents = readStoredEvents(filesA.log)
  const last = afterEvents[afterEvents.length - 1]
  assert.equal(last.type, 'session/title')
  assert.equal(last.seq, 4)
  assert.equal(last.data.title, '🔍 夜间主题配色调整')
  assert.deepEqual(last.data.messageSeqs, [1])
  assert.deepEqual(last.data.source, {
    kind: 'provider',
    provider: 'session-status-title',
    model: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
  })

  const cacheA = JSON.parse(readFileSync(filesA.cache, 'utf8'))
  assert.deepEqual(cacheA.record.rows.title, { ver: 1, seq: 4, val: '🔍 夜间主题配色调整' })
  const cacheB = JSON.parse(readFileSync(filesB.cache, 'utf8'))
  assert.deepEqual(cacheB.record.rows.title, { ver: 1, seq: 3, val: '别的项目标题' })

  assert.ok(existsSync(join(job.backupDir, SID_A + '.session.v4.jsonl.zstd')))
  assert.ok(existsSync(join(job.backupDir, SID_A + '.projcache.json')))
  assert.ok(!existsSync(join(job.backupDir, SID_B + '.projcache.json')))
})

test('acknowledgement-only conversations are skipped without spending a model call', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-reset-skip-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })

  const workspace = '/tmp/example-workspace'
  const sid = 'session-dddddddd-dddd-dddd-dddd-dddddddddddd'
  const events = baseEvents(sid, workspace, '谢谢', '谢谢')
  seedStoredSession(home, { sid, cwd: workspace, events, title: '谢谢' })

  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null }
  apply(makeContext(state, { reply: '{"kind":"咨询","title":"不该出现"}' }), {})
  await call(state, 'POST', { action: 'reset-workspace', workspace })
  const job = await waitDone(state)
  assert.equal(job.status, 'done')
  assert.equal(job.processed, 1)
  assert.equal(job.succeeded, 0)
  assert.equal(job.skipped, 1)
  assert.equal(job.items[0].status, 'skipped')
  assert.equal(job.items[0].reason, 'no-human-prompt')
  assert.equal(state.calls, 0)
})

test('a live session is reset through the host title service, even when manually named', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-reset-live-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })

  const workspace = '/tmp/example-workspace'
  const events = baseEvents(SID_LIVE, workspace, '帮我排查构建失败', '我自己起的名', { kind: 'user' })
  seedStoredSession(home, { sid: SID_LIVE, cwd: workspace, events, title: '我自己起的名' })

  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null, refreshed: 0 }
  const live = {
    id: SID_LIVE,
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' } }),
  }
  const liveSessions = new Map([[SID_LIVE, live]])
  const titleService = async session => {
    state.refreshed += 1
    const messages = events
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
      .map(event => ({ seq: event.seq, text: event.data.content[0].text }))
    const result = await state.provider.generate({
      session,
      messages,
      currentTitle: { title: '我自己起的名', messageSeqs: [1], source: { kind: 'user' } },
      route: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
      signal: new AbortController().signal,
    })
    return { title: result.title }
  }

  apply(makeContext(state, { reply: '{"kind":"排查","title":"构建失败排查"}', liveSessions, titleService }), {
    trigger: 'every-n', everyNPrompts: 50,
  })
  await call(state, 'POST', { action: 'reset-workspace', workspace })
  const job = await waitDone(state)
  assert.equal(job.status, 'done')
  assert.equal(job.processed, 1)
  assert.equal(job.succeeded, 1)
  assert.equal(state.refreshed, 1)
  assert.equal(state.calls, 1)
  assert.equal(job.items[0].before, '我自己起的名')
  assert.equal(job.items[0].after, '🔍 构建失败排查')
})

test('the removed immediate-retitle action is no longer served', async () => {
  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null }
  apply(makeContext(state, { reply: '{"kind":"咨询","title":"x"}' }), {})
  const { status } = await call(state, 'POST', { action: 'refresh', sessionId: 'whatever' })
  assert.equal(status, 400)
})

test('a workspace reset never assigns the same title to two conversations', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-reset-dedupe-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })
  const workspace = '/tmp/example-workspace'
  const first = 'session-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
  const second = 'session-ffffffff-ffff-ffff-ffff-ffffffffffff'
  const filesA = seedStoredSession(home, {
    sid: first,
    cwd: workspace,
    events: baseEvents(first, workspace, '帮我排查一下构建失败的问题', '旧标题一'),
    title: '旧标题一',
  })
  const filesB = seedStoredSession(home, {
    sid: second,
    cwd: workspace,
    events: baseEvents(second, workspace, '帮我看看构建为什么总是失败', '旧标题二'),
    title: '旧标题二',
  })

  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null }
  apply(makeContext(state, { reply: '{"kind":"排查","title":"构建失败排查"}' }), {})
  await call(state, 'POST', { action: 'reset-workspace', workspace })
  const job = await waitDone(state)
  assert.equal(job.status, 'done')
  assert.equal(job.succeeded, 2)
  const titles = job.items.map(item => item.after).sort()
  assert.deepEqual(titles, ['🔍 构建失败排查', '🔍 构建失败排查（2）'])
  assert.equal(state.calls, 2)

  const cacheA = JSON.parse(readFileSync(filesA.cache, 'utf8')).record.rows.title.val
  const cacheB = JSON.parse(readFileSync(filesB.cache, 'utf8')).record.rows.title.val
  assert.deepEqual([cacheA, cacheB].sort(), titles)
  const lastA = readStoredEvents(filesA.log).at(-1)
  const lastB = readStoredEvents(filesB.log).at(-1)
  assert.deepEqual([lastA.data.title, lastB.data.title].sort(), titles)
})

test('a workspace reset keeps the original title and marks the forked copy as a branch', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-reset-fork-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  })
  const workspace = '/tmp/example-workspace'
  const original = 'session-11111111-1111-1111-1111-111111111111'
  const fork = 'session-22222222-2222-2222-2222-222222222222'
  const filesOriginal = seedStoredSession(home, {
    sid: original,
    cwd: workspace,
    events: baseEvents(original, workspace, '帮我排查构建失败', '旧标题'),
    title: '旧标题',
    isSeeded: false,
    createdAt: 1,
  })
  const filesFork = seedStoredSession(home, {
    sid: fork,
    cwd: workspace,
    events: baseEvents(fork, workspace, '帮我排查构建失败', '旧标题'),
    title: '旧标题',
    isSeeded: true,
    createdAt: 100,
  })

  const state = { handler: null, provider: null, calls: 0, warnings: [], lastPrepare: null }
  apply(makeContext(state, { reply: '{"kind":"排查","title":"构建失败排查"}' }), {})
  await call(state, 'POST', { action: 'reset-workspace', workspace })
  const job = await waitDone(state)
  assert.equal(job.status, 'done')
  assert.equal(job.succeeded, 2)
  const bySession = new Map(job.items.map(item => [item.sessionId, item.after]))
  assert.equal(bySession.get(original), '🔍 构建失败排查')
  assert.equal(bySession.get(fork), '🔍 构建失败排查（分支）')
  assert.equal(JSON.parse(readFileSync(filesOriginal.cache, 'utf8')).record.rows.title.val, '🔍 构建失败排查')
  assert.equal(JSON.parse(readFileSync(filesFork.cache, 'utf8')).record.rows.title.val, '🔍 构建失败排查（分支）')
})
