// 链路拼接的纯逻辑测试：node --test tests/
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildChains, positionInChain, relinkHandoff, shortCode } from '../lib/chains.js'

const T = (n) => `2026-12-0${n}T10:00:00.000Z`

function metaMap(map) {
  return (id) => ({ title: map[id] || '', preset: 'cordis' })
}

test('两节链：拼成一条，链尾在役，位置从 1 起', () => {
  const sessions = {
    a: { lastPct: 71.2, handoff: { to: 'b', at: T(1), docPath: 'D:/x/交接-a.md', pct: 71.2 } },
    b: { lastPct: 14.8, title: 'demo-chain' },
  }
  const built = buildChains(sessions, metaMap({ a: 'demo-chain', b: 'demo-chain' }))
  assert.equal(built.chains.length, 1)
  const c = built.chains[0]
  assert.equal(c.name, 'demo-chain')
  assert.equal(c.nodes.length, 2)
  assert.equal(c.active, true)
  assert.equal(c.head, 'b')
  assert.equal(c.nodes[0].status, 'handed')
  assert.equal(c.nodes[1].status, 'active')
  assert.equal(c.nodes[0].docPath, 'D:/x/交接-a.md')
  assert.equal(c.nodes[0].pct, 71.2)
  const pos = positionInChain(built, 'a')
  assert.deepEqual([pos.index, pos.total], [1, 2])
  assert.deepEqual([positionInChain(built, 'b').index, positionInChain(built, 'b').total], [2, 2])
})

test('两条链并行：各自一条、都在役，按最近活动排', () => {
  const sessions = {
    a: { lastPct: 71.2, handoff: { to: 'b', at: T(1) } },
    b: { lastPct: 14.8 },
    c: { lastPct: 40.9, handoff: { to: 'd', at: T(3) } },
    d: { lastPct: 5 },
  }
  const built = buildChains(
    sessions,
    metaMap({ a: 'demo-chain', b: 'demo-chain', c: 'maint-chain', d: 'maint-chain' }),
  )
  assert.equal(built.chains.length, 2)
  assert.deepEqual(
    built.chains.map((c) => c.name),
    ['maint-chain', 'demo-chain'], // 更新的链在前
  )
  assert.ok(built.chains.every((c) => c.active))
  assert.equal(built.bySession.b, built.bySession.a)
  assert.notEqual(built.bySession.b, built.bySession.d)
})

test('接班那一棒还没自己的行：也当成链尾，标题留空', () => {
  const built = buildChains({ a: { lastPct: 70, handoff: { to: 'zzz', at: T(2) } } }, metaMap({ a: 'maint-chain' }))
  assert.equal(built.chains.length, 1)
  const tail = built.chains[0].nodes.at(-1)
  assert.equal(tail.sessionId, 'zzz')
  assert.equal(tail.title, '')
  assert.equal(tail.status, 'active')
})

test('环防护：互相指的边不会死循环，也不产出链', () => {
  const built = buildChains(
    { a: { handoff: { to: 'b', at: T(1) } }, b: { handoff: { to: 'a', at: T(2) } } },
    metaMap({}),
  )
  assert.equal(built.chains.length, 0)
})

test('孤立会话、dryRun 没交出下一棒的都不算链', () => {
  const built = buildChains(
    { a: { lastPct: 70, handoff: { to: null, at: T(1), dryRun: true } }, solo: { lastPct: 3 } },
    metaMap({}),
  )
  assert.equal(built.chains.length, 0)
})

test('链上名字换过：写成 A → B', () => {
  const built = buildChains(
    { a: { handoff: { to: 'b', at: T(1) } }, b: {} },
    metaMap({ a: 'maint-chain', b: 'demo-chain' }),
  )
  assert.equal(built.chains[0].name, 'maint-chain → demo-chain')
})

test('metaOf 抛错也不崩，退回 state 行里的标题', () => {
  const built = buildChains(
    { a: { title: '兜底名', handoff: { to: 'b', at: T(1) } }, b: { title: '兜底名' } },
    () => {
      throw new Error('projcache 不在')
    },
  )
  assert.equal(built.chains[0].name, '兜底名')
})

test('整条链都归档了：尾巴不能还挂着「在役」', () => {
  const built = buildChains(
    { a: { handoff: { to: 'b', at: T(1) } }, b: {} },
    metaMap({ a: 'maint-chain', b: 'demo-chain' }),
    { archived: ['a', 'b'] },
  )
  const c = built.chains[0]
  assert.equal(c.active, false, '全归档的链不是在役')
  assert.equal(c.archivedAll, true)
  assert.deepEqual(c.nodes.map((n) => n.status), ['archived', 'archived'])
})

test('链尾没归档：链在役，尾巴是 active', () => {
  const built = buildChains(
    { a: { handoff: { to: 'b', at: T(1) } }, b: {} },
    metaMap({}),
    { archived: ['session-a'] },
  )
  assert.equal(built.chains[0].active, true)
  assert.equal(built.chains[0].nodes.at(-1).status, 'active')
})

test('短码与「交接自 / 交接给」：两端都给得出，时间用当次交接', () => {
  assert.equal(shortCode('session-13b65bbf-eb55-4dea-a090-cfcff4b6266d'), '13b65bbf')
  assert.equal(shortCode(''), '')
  const built = buildChains(
    {
      'session-aaaaaaaa-1': { handoff: { to: 'session-bbbbbbbb-2', at: T(1) } },
      'session-bbbbbbbb-2': { handoff: { to: 'session-cccccccc-3', at: T(2) } },
      'session-cccccccc-3': {},
    },
    metaMap({}),
  )
  const [a, b, c] = built.chains[0].nodes
  assert.equal(a.code, 'aaaaaaaa')
  assert.equal(a.fromCode, '')
  assert.equal(a.toCode, 'bbbbbbbb')
  assert.equal(a.at, T(1))
  assert.equal(b.fromCode, 'aaaaaaaa')
  assert.equal(b.fromAt, T(1))
  assert.equal(b.toCode, 'cccccccc')
  assert.equal(b.at, T(2))
  assert.equal(c.fromCode, 'bbbbbbbb')
  assert.equal(c.toCode, '')
})

// 2026-12-04：接班撞车后「真正在役的那棒没有上一棒」，链从中间断掉。
const LINKS = {
  'session-aaaa1111-1': {
    lastPct: 73.5,
    handedAt: T(3),
    handoff: { to: 'session-cccccccc-9', at: T(3), docPath: 'D:/交接/自动/84a2.md', pct: 73.5 },
  },
  'session-cccccccc-9': { lastPct: 73.5, handedAt: T(3) },
  'session-bbbbbbbb-2': { lastPct: 20.1 },
}

test('改指：换掉下一棒，保留当次交接的时间与文档', () => {
  const sessions = structuredClone(LINKS)
  const out = relinkHandoff(sessions, { from: 'aaaa1111', to: 'bbbbbbbb', note: '重复接班作废', at: T(4) })
  assert.equal(out.fromId, 'session-aaaa1111-1')
  assert.equal(out.toId, 'session-bbbbbbbb-2')
  assert.equal(out.previous, 'session-cccccccc-9')
  assert.equal(out.unchanged, false)
  const edge = sessions['session-aaaa1111-1'].handoff
  assert.equal(edge.to, 'session-bbbbbbbb-2')
  assert.equal(edge.at, T(3), '原来的交接时间还在')
  assert.equal(edge.docPath, 'D:/交接/自动/84a2.md', '文档路径还在')
  assert.equal(edge.relinkNote, '重复接班作废')

  const built = buildChains(sessions, metaMap({ 'session-aaaa1111-1': 'demo-chain', 'session-bbbbbbbb-2': 'demo-chain' }))
  assert.equal(built.chains.length, 1, 'cccccccc 不再有上一棒，真正在役的那棒接回来了')
  assert.equal(built.chains[0].head, 'session-bbbbbbbb-2')
  assert.equal(built.chains[0].nodes.length, 2)
})

test('改指：同一件事做第二遍算没变（幂等），不乱写时间', () => {
  const sessions = structuredClone(LINKS)
  relinkHandoff(sessions, { from: 'aaaa1111', to: 'bbbbbbbb', at: T(4) })
  const out = relinkHandoff(sessions, { from: 'aaaa1111', to: 'bbbbbbbb', at: T(5) })
  assert.equal(out.unchanged, true)
  assert.equal(sessions['session-aaaa1111-1'].handoff.relinkedAt, T(4))
})

test('改指：会成环的边拒绝', () => {
  const sessions = {
    a: { handoff: { to: 'b' } },
    b: { handoff: { to: 'c' } },
    c: {},
  }
  assert.throws(() => relinkHandoff(sessions, { from: 'b', to: 'a' }), /环/)
})

test('改指：一棒不能有两个上一棒', () => {
  const sessions = {
    a: {},
    b: { handoff: { to: 'c' } },
    c: {},
  }
  assert.throws(() => relinkHandoff(sessions, { from: 'a', to: 'c' }), /已经有上一棒/)
})

test('改指：找不到会话就报错，不悄悄新建一条边', () => {
  assert.throws(() => relinkHandoff({ a: {} }, { from: 'nosuch', to: 'a' }), /没有这个会话/)
})
