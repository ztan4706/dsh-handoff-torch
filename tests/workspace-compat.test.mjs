import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { isWorkspaceV3Registry, successorWorkspacePlacement, workspaceDirectory } from '../lib/workspace-compat.js'

const dirA = path.join(os.tmpdir(), 'dsh-torch-ws-a')
const dirB = path.join(os.tmpdir(), 'dsh-torch-ws-b')

function v3(workspaces, { bySession = {}, dirs = {}, duplicate = false } = {}) {
  const environments = {
    mainDirectory(id) {
      if (Object.hasOwn(dirs, id)) return dirs[id]
      throw new Error(`missing environment ${id}`)
    },
  }
  const registry = {
    environments,
    list: () => workspaces,
  }
  if (!duplicate) registry.resolveBySession = (id) => bySession[id]
  return registry
}

test('rc.4 registry has no environments: keep cwd and never read workspace.path', () => {
  const registry = { list: () => [{ id: 'old', path: dirA }] }
  assert.equal(isWorkspaceV3Registry(registry), false)
  assert.equal(workspaceDirectory(registry, { id: 'old', path: dirA }), dirA)
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-old', '/workspace/demo'), { cwd: '/workspace/demo' })
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-old', ''), {})
})

test('v3: workspace directory comes from the default environment, not Workspace.path', () => {
  const workspace = { id: 'ws-a', title: 'A', defaultEnvironmentId: 'env-a' }
  const registry = v3([workspace], { dirs: { 'env-a': dirA } })
  assert.equal(workspaceDirectory(registry, workspace), dirA)
  assert.equal(workspaceDirectory(registry, { id: 'bad', defaultEnvironmentId: 'missing' }), '')
})

test('v3: source session membership wins over its cwd', () => {
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a' }
  const wsB = { id: 'ws-b', defaultEnvironmentId: 'env-b' }
  const registry = v3([wsA, wsB], { dirs: { 'env-a': dirA, 'env-b': dirB }, bySession: { 'session-old': wsA } })
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-old', dirB), { workspaceId: 'ws-a' })
})

test('v3: no membership result falls back to a unique main-directory match', () => {
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a' }
  const wsB = { id: 'ws-b', defaultEnvironmentId: 'env-b' }
  const registry = v3([wsA, wsB], { dirs: { 'env-a': dirA, 'env-b': dirB } })
  // 大小写别名只在大小写不敏感的 Windows 上成立；Linux 上必须传原路径。
  const cwd = process.platform === 'win32' ? dirA.toUpperCase() : dirA
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-old', cwd), { workspaceId: 'ws-a' })
})

test('v3: a genuinely ungrouped session keeps its cwd', () => {
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a' }
  const registry = v3([wsA], { dirs: { 'env-a': dirA } })
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-old', dirB), { cwd: dirB })
})

test('v3: ambiguous directory is rejected, never silently selects the first workspace', () => {
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a' }
  const wsA2 = { id: 'ws-a2', defaultEnvironmentId: 'env-a2' }
  const registry = v3([wsA, wsA2], { dirs: { 'env-a': dirA, 'env-a2': dirA } })
  assert.throws(
    () => successorWorkspacePlacement(registry, 'session-old', dirA),
    (err) => /Ambiguous workspace/.test(err.message) && /ws-a, ws-a2/.test(err.message),
  )
})

test('v3: without resolveBySession, a known workspace still permits id lookup', () => {
  const wsA = { id: 'ws-a', defaultEnvironmentId: 'env-a' }
  const registry = v3([wsA], { dirs: { 'env-a': dirA } })
  assert.deepEqual(successorWorkspacePlacement(registry, 'session-any', dirA), { workspaceId: 'ws-a' })
})
