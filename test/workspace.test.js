import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listWorkspaces } from '../index.js'

/** Write a workspace registry into a throwaway DSH home. */
function seedHome(t, doc) {
  const home = mkdtempSync(join(tmpdir(), 'dst-ws-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify(doc))
  return home
}

test('the current registry shape resolves the workspace path from its environment', t => {
  const home = seedHome(t, {
    global: { workspaceIds: ['ws-2', 'ws-1'] },
    tables: {
      workspaces: {
        'ws-1': { title: '居家', defaultEnvironmentId: 'env-1', sessionIds: [], createdAt: '', updatedAt: '' },
        'ws-2': { title: '论文', defaultEnvironmentId: 'env-2', sessionIds: [], createdAt: '', updatedAt: '' },
      },
      environments: {
        'env-1': { resources: [{ kind: 'dir', path: '/tmp/居家' }], createdAt: '', updatedAt: '' },
        'env-2': { resources: [{ kind: 'dir', path: '/tmp/论文' }], createdAt: '', updatedAt: '' },
      },
    },
  })
  const workspaces = listWorkspaces(home)
  assert.deepEqual(workspaces.map(item => item.path), ['/tmp/论文', '/tmp/居家'])
  assert.deepEqual(workspaces.map(item => item.title), ['论文', '居家'])
})

test('the legacy registry shape with a path on the record still resolves', t => {
  const home = seedHome(t, {
    tables: {
      workspaces: {
        'ws-1': { title: '旧工作区', path: '/tmp/legacy' },
      },
      environments: {},
    },
  })
  const workspaces = listWorkspaces(home)
  assert.equal(workspaces.length, 1)
  assert.equal(workspaces[0].path, '/tmp/legacy')
})

test('a missing or unreadable registry yields an empty list instead of throwing', t => {
  const home = mkdtempSync(join(tmpdir(), 'dst-ws-empty-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.deepEqual(listWorkspaces(home), [])
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), '{ not json')
  assert.deepEqual(listWorkspaces(home), [])
})

test('a workspace whose environment is gone is skipped, not listed with an empty path', t => {
  const home = seedHome(t, {
    tables: {
      workspaces: {
        'ws-1': { title: '坏工作区', defaultEnvironmentId: 'missing' },
        'ws-2': { title: '好工作区', defaultEnvironmentId: 'env-2' },
      },
      environments: {
        'env-2': { resources: [{ kind: 'dir', path: '/tmp/good' }], createdAt: '', updatedAt: '' },
      },
    },
  })
  const workspaces = listWorkspaces(home)
  assert.deepEqual(workspaces.map(item => item.path), ['/tmp/good'])
})
