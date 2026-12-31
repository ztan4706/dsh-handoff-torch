// 1.15.3（CAPA-016）：工具返回值要过宿主的「无损 JSON」校验——toJsonSafe／losslessViolations 单测。
import test from 'node:test'
import assert from 'node:assert/strict'
import { toJsonSafe, losslessViolations } from '../lib/json-safe.js'

test('toJsonSafe：undefined/function/symbol 属性丢弃，数组里转 null', () => {
  const out = toJsonSafe({
    a: undefined,
    f: () => 1,
    s: Symbol('x'),
    keep: 'ok',
    arr: [1, undefined, () => 2, 'z'],
  })
  assert.deepEqual(out, { keep: 'ok', arr: [1, null, null, 'z'] })
  assert.equal('a' in out, false)
  assert.equal('f' in out, false)
  assert.equal('s' in out, false)
  assert.deepEqual(losslessViolations(out), [])
})

test('toJsonSafe：非有限数与 -0 → null／0', () => {
  const out = toJsonSafe({ nan: NaN, inf: Infinity, ninf: -Infinity, neg: -0, zero: 0, n: 1.5 })
  assert.equal(out.nan, null)
  assert.equal(out.inf, null)
  assert.equal(out.ninf, null)
  assert.equal(Object.is(out.neg, 0), true)
  assert.equal(Object.is(out.neg, -0), false)
  assert.equal(out.zero, 0)
  assert.equal(out.n, 1.5)
  assert.deepEqual(losslessViolations(out), [])
})

test('toJsonSafe：Date→ISO（无效日期→null）、bigint→字符串、Map→对象、Set→数组、class 实例→普通对象', () => {
  class Thing {
    constructor() {
      this.x = 1
      this.gone = undefined
    }
  }
  const out = toJsonSafe({
    d: new Date('2026-12-31T00:00:00.000Z'),
    bad: new Date(NaN),
    big: 12n,
    m: new Map([['k', 1], ['gone', undefined]]),
    s: new Set([1, undefined, 2]),
    t: new Thing(),
  })
  assert.equal(out.d, '2026-12-31T00:00:00.000Z')
  assert.equal(out.bad, null)
  assert.equal(out.big, '12')
  assert.deepEqual(out.m, { k: 1 })
  assert.deepEqual(out.s, [1, null, 2])
  assert.deepEqual(out.t, { x: 1 })
  assert.deepEqual(losslessViolations(out), [])
})

test('toJsonSafe：循环引用→[Circular]，共享引用不当成环', () => {
  const shared = { v: 1 }
  const obj = { a: shared, b: shared }
  obj.self = obj
  const out = toJsonSafe(obj)
  assert.equal(out.self, '[Circular]')
  assert.deepEqual(out.a, { v: 1 })
  assert.deepEqual(out.b, { v: 1 })
  assert.deepEqual(losslessViolations(out), [])
})

test('losslessViolations：同一套宿主规则能抓出不合规值', () => {
  assert.ok(losslessViolations({ a: undefined }).some((x) => /undefined/.test(x)))
  assert.ok(losslessViolations({ a: NaN }).some((x) => /non-finite/.test(x)))
  assert.ok(losslessViolations({ a: -0 }).some((x) => /-0/.test(x)))
  assert.ok(losslessViolations({ d: new Date() }).some((x) => /non-plain/.test(x)))
  const arr = [1]
  arr.extra = true
  assert.ok(losslessViolations(arr).some((x) => /extra own property/.test(x)))
  const cyc = {}
  cyc.self = cyc
  assert.ok(losslessViolations(cyc).some((x) => /circular/.test(x)))
  assert.deepEqual(losslessViolations(toJsonSafe(cyc)), [])
})
