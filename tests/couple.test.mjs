import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  COUPLE_DEFAULTS,
  decideRestore,
  lineLabel,
  newInstanceId,
  normalizeLevel,
} from '../lib/couple.js'

test('实例 id：同毫秒两次也不撞', () => {
  const a = newInstanceId(1000, () => 0.1)
  const b = newInstanceId(1000, () => 0.2)
  assert.notEqual(a, b, '同毫秒必须能区分——重载窗口就是几十毫秒')
  assert.match(a, /^[0-9a-z]+-[0-9a-z]+$/)
})

test('level：不知道就 unknown，不许拿 hard 兜底', () => {
  assert.equal(normalizeLevel('warn'), 'warn')
  assert.equal(normalizeLevel('hard'), 'hard')
  assert.equal(normalizeLevel(null), 'unknown')
  assert.equal(normalizeLevel(undefined), 'unknown')
  assert.equal(normalizeLevel(''), 'unknown')
  assert.equal(normalizeLevel('wat'), 'unknown')
})

test('线名', () => {
  assert.equal(lineLabel('warn'), '动笔线')
  assert.equal(lineLabel('hard'), '硬线')
  assert.equal(lineLabel(null), '')
})

test('宽限期到点：有更新的实例 → claim（重载，不还原）', () => {
  const r = decideRestore({ myInstanceId: 'A', stateInstanceId: 'B', hasPending: true })
  assert.equal(r.action, 'claim')
  assert.equal(r.reason, 'reloaded')
})

test('宽限期到点：还是我自己 → restore（真卸载）', () => {
  const r = decideRestore({ myInstanceId: 'A', stateInstanceId: 'A', hasPending: true })
  assert.equal(r.action, 'restore')
  assert.equal(r.reason, 'uninstalled')
})

test('宽限期到点：state 里没有 id → restore（宁可还原，不留「没人交接」）', () => {
  const r = decideRestore({ myInstanceId: 'A', stateInstanceId: '', hasPending: true })
  assert.equal(r.action, 'restore')
})

test('没有待还原 → skip', () => {
  const r = decideRestore({ myInstanceId: 'A', stateInstanceId: 'B', hasPending: false })
  assert.equal(r.action, 'skip')
  assert.equal(r.reason, 'no-pending')
})

test('默认宽限期是 5000ms（NAS 实测间隔 2.6s，2000ms 太紧）', () => {
  assert.equal(COUPLE_DEFAULTS.restoreGraceMs, 5000)
})
