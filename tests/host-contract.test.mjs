import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyScheduleRunResult, isScheduleOnlyRefusal, isSubagentRefusal } from '../lib/host-contract.js'

const entry = (patch = {}) => ({
  id: 'task-rc2', kind: 'at', title: 'dsh-torch 接班', status: 'active',
  target: { kind: 'session', sessionId: 'session-next' }, ...patch,
})

test('rc.2 真实成功条目：无 code 的 ScheduleCatalogEntry 才是 admitted', () => {
  assert.equal(classifyScheduleRunResult(entry(), 'task-rc2'), 'admitted')
  assert.equal(classifyScheduleRunResult(entry({ status: 'ended' }), 'task-rc2'), 'admitted')
  assert.equal(classifyScheduleRunResult(entry({ code: undefined }), 'task-rc2'), 'admitted')
})

test('旧 code:ok 兼容；pending／not-found 各归其类', () => {
  assert.equal(classifyScheduleRunResult({ code: 'ok' }, 'any-created-id'), 'admitted')
  assert.equal(classifyScheduleRunResult({ id: 'task-rc2', code: 'schedule_execution_pending' }, 'task-rc2'), 'pending')
  assert.equal(classifyScheduleRunResult({ id: 'task-rc2', code: 'schedule_not_found' }, 'task-rc2'), 'not-found')
})

test('坏形状／别的任务／未知 code 与未知 status 不冒充确认', () => {
  for (const bad of [
    null, undefined, 'ok', 1, [], {}, { id: 'another-task', status: 'active', target: { kind: 'session', sessionId: 'session-next' } },
    entry({ target: null }), entry({ target: [] }), entry({ status: undefined }), entry({ status: 'mystery' }),
    entry({ code: 'something-new' }),
  ]) assert.equal(classifyScheduleRunResult(bad, 'task-rc2'), 'unknown', JSON.stringify(bad))
  assert.equal(classifyScheduleRunResult(entry(), ''), 'unknown')
})

const controllerRefusal = (activity = [{ kind: 'schedule', items: [{ id: 't-far', label: 'peer inbox' }] }], patch = {}) => Object.assign(
  Object.assign(new Error('the session is active'), {
    name: 'RemoteError', code: 'workspace/session-active', details: { sessionId: 'session-old', activity },
  }), patch,
)

test('rc.2 controller：只对此会话、非空且仅 schedule 的结构化拒绝返回 true', () => {
  assert.equal(isScheduleOnlyRefusal(controllerRefusal(), 'session-old'), true)
  assert.equal(isScheduleOnlyRefusal({ rpcError: controllerRefusal() }, 'session-old'), true)
})

test('rc.2 registry fallback：WorkspaceActiveSessionError.activity 同样识别', () => {
  const err = Object.assign(new Error('active'), {
    name: 'WorkspaceActiveSessionError', sessionId: 'session-old',
    activity: [{ kind: 'schedule', items: [] }],
  })
  assert.equal(isScheduleOnlyRefusal(err, 'session-old'), true)
})

test('混合族、空活动、错会话、普通错误、坏 details 一律不升级', () => {
  assert.equal(isScheduleOnlyRefusal(controllerRefusal([{ kind: 'schedule' }, { kind: 'turn' }]), 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal(controllerRefusal([{ kind: 'turn' }]), 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal(controllerRefusal([]), 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal(controllerRefusal(undefined, { details: { sessionId: 'someone-else', activity: [{ kind: 'schedule' }] } }), 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal(new Error("cannot archive session 'session-old': the session is active (schedule)"), 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal({ code: 'workspace/session-active', details: { sessionId: 'session-old' } }, 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal({ code: 'workspace/session-active', details: { activity: [{ kind: 'schedule' }] } }, 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal({ name: 'WorkspaceActiveSessionError', activity: [{ kind: 'schedule' }] }, 'session-old'), false)
  assert.equal(isScheduleOnlyRefusal(null, 'session-old'), false)
})

test('issue #4：subagent 活动拒绝可识别（结构化 controller／registry＋旧宿主文案安全否决）', () => {
  const sub = [{ kind: 'subagent', items: [{ id: 'session-child' }] }]
  assert.equal(isSubagentRefusal(controllerRefusal(sub), 'session-old'), true)
  assert.equal(isSubagentRefusal(controllerRefusal([{ kind: 'schedule' }, ...sub]), 'session-old'), true)
  const registry = Object.assign(new Error('active'), {
    name: 'WorkspaceActiveSessionError', sessionId: 'session-old', activity: sub,
  })
  assert.equal(isSubagentRefusal(registry, 'session-old'), true)
  assert.equal(isSubagentRefusal(new Error("cannot archive session 'session-old': the session is active (subagent)"), 'session-old'), true)
  assert.equal(isSubagentRefusal(new Error("cannot archive session 'session-old': the session is active (schedule)"), 'session-old'), false)
  assert.equal(isSubagentRefusal(controllerRefusal([{ kind: 'turn' }]), 'session-old'), false)
  assert.equal(isSubagentRefusal(controllerRefusal(sub), 'other-session'), false)
  assert.equal(isSubagentRefusal(null, 'session-old'), false)
})
