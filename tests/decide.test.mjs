import test from 'node:test'
import assert from 'node:assert/strict'

import { decide, judgePressure, ratioOf, percentOf, buildHandoffDoc, buildSuccessorPrompt, planSteps, DEFAULTS } from '../lib/decide.js'

test('百分数：pressure ÷ 预算，一位小数', () => {
  assert.equal(percentOf({ pressureTokens: 325_000 }, 500_000), 65)
  assert.equal(percentOf({ pressureTokens: 350_000 }, 500_000), 70)
  assert.equal(percentOf({ pressureTokens: 141_397 }, 500_000), 28.3)
  assert.equal(percentOf({ pressureTokens: 0 }, 500_000), null)
  assert.equal(percentOf(null, 500_000), null)
  assert.equal(percentOf({ pressureTokens: 100 }, 0), null)
})

test('三档边界：49.9 不是提醒，50 是提醒，54.9 还是提醒，55 是硬线', () => {
  assert.equal(decide(49.9).level, 'ok')
  assert.equal(decide(50).level, 'warn')
  assert.equal(decide(54.9).level, 'warn')
  assert.equal(decide(55).level, 'hard')
  assert.equal(decide(100).level, 'hard')
  assert.equal(decide(null).level, 'unknown')
})

test('阈值可配：换成 50 / 60 立刻生效', () => {
  assert.equal(decide(55, { warnPercent: 50, hardPercent: 60 }).level, 'warn')
  assert.equal(decide(61, { warnPercent: 50, hardPercent: 60 }).level, 'hard')
})

test('L-05：判级用未舍入比例，一位小数只展示（50/55 精确边界）', () => {
  const at = (tokens, thresholds) => judgePressure({ pressureTokens: tokens }, 500_000, thresholds)
  assert.equal(ratioOf({ pressureTokens: 274_999 }, 500_000), 274_999 / 500_000)
  assert.equal(at(249_999).level, 'ok')
  assert.equal(at(250_000).level, 'warn')
  assert.equal(at(274_999).level, 'warn')
  assert.equal(at(274_999).pct, 55) // 显示可以四舍五入成 55.0，但档位仍是 warn
  assert.equal(at(275_000).level, 'hard')
  assert.equal(at(275_000).pct, 55)
  assert.equal(at(350_000, { warnPercent: 50, hardPercent: 60 }).level, 'hard')
  assert.equal(at(299_999, { warnPercent: 50, hardPercent: 60 }).level, 'warn')
  assert.equal(at(300_000, { warnPercent: 50, hardPercent: 60 }).level, 'hard')
  assert.equal(judgePressure(null, 500_000).level, 'unknown')
})

test('交接文档带得动四样硬信息：旧会话、上下文、预设权限、上一轮原文', () => {
  const doc = buildHandoffDoc({
    at: '2026-11-29T10:40:00.000Z',
    reason: '到线 70.2%（硬线 70%）',
    sessionId: 'session-aaaa',
    title: 'demo-chain',
    pct: 70.2,
    tokens: 351_000,
    budget: 500_000,
    preset: 'cordis',
    permission: 'danger-full-access',
    lastOutput: '这一段是上一轮最后说的话。',
  })
  assert.match(doc, /session-aaaa/)
  assert.match(doc, /351,000 \/ 500,000 = 70\.2%/)
  assert.match(doc, /cordis/)
  assert.match(doc, /danger-full-access/)
  assert.match(doc, /这一段是上一轮最后说的话。/)
  assert.match(doc, /## 上一轮最后一段输出/)
})

test('读不到上一轮正文时，文档也不缺字段', () => {
  const doc = buildHandoffDoc({ sessionId: 's1', pct: null, lastOutput: '' })
  assert.match(doc, /读不到/)
  assert.match(doc, /## 上一轮最后一段输出/)
})

test('主动交接：模型给的小结进「这一轮做了什么」，没给就留占位', () => {
  const withSummary = buildHandoffDoc({ sessionId: 's1', pct: 66, summary: '- 修了 chain_relink\n- 发了 0.4.2' })
  assert.match(withSummary, /- 修了 chain_relink/)
  assert.doesNotMatch(withSummary, /插件不替你总结/)
  const without = buildHandoffDoc({ sessionId: 's1', pct: 66 })
  assert.match(without, /插件不替你总结/)
})

test('1.14.0 issue #4：交接时有在途 subagent 要写在文档前面，并说明回报回旧会话', () => {
  const doc = buildHandoffDoc({
    sessionId: 'session-old',
    pct: 56,
    subagents: [
      { id: 'session-child-1', path: 'bootstrap-impl', mode: 'continuable', depth: 1, hasChildren: false },
      { id: 'session-child-2', name: 'reviewer', mode: 'one-shot', depth: 2, hasChildren: true },
    ],
  })
  const warning = doc.indexOf('交接时仍有 2 个 subagent 在途')
  const lastOutput = doc.indexOf('## 上一轮最后一段输出')
  assert.ok(warning > 0 && warning < lastOutput, 'warning must come before the last-output section')
  assert.match(doc, /bootstrap-impl/)
  assert.match(doc, /session-child-1/)
  assert.match(doc, /reviewer/)
  assert.match(doc, /不会在 deadline 自动强归档/)
  assert.match(doc, /完成回报会回到旧会话/)
  assert.match(doc, /dsh-torch:inflight-subagents/)
})

test('1.14.0 issue #4：没有在途 subagent 时文档不加警告章节', () => {
  const doc = buildHandoffDoc({ sessionId: 'session-old', pct: 56, subagents: [] })
  assert.doesNotMatch(doc, /subagent 在途|dsh-torch:inflight-subagents/)
})

test('接班 prompt 压成三步，关键动作和底线还在', () => {
  const p = buildSuccessorPrompt({
    docPath: 'C:/x/交接.md',
    sessionId: 'session-old',
    title: 'demo-chain',
    pct: 70.2,
  })
  assert.match(p, /dsh-torch 接力/)
  assert.match(p, /handoff_wait\(\{sessionId:'session-old'\}\)/, '第一件事是先等旧会话说完这一轮')
  assert.match(p, /session_rename\(\{title:'demo-chain'\}\)/)
  assert.match(p, /session_archive\(\{sessionId:'session-old'\}\)/)
  assert.match(p, /上一轮最后一段输出/)
  assert.match(p, /挡路的才动/)
  assert.doesNotMatch(p, /归档\.md/, '不配 registryPath 就不提登记表')
})

test('1.15.0 issue #5：接班 prompt 不再点名 handoff_chains，链路与第几棒仍写明', () => {
  const p = buildSuccessorPrompt({
    docPath: 'C:/x/交接.md',
    sessionId: 'session-old',
    title: 'demo-chain',
    pct: 52.3,
    chainName: 'demo-chain',
    chainIndex: 38,
    chainTotal: 39,
  })
  assert.match(p, /只接这一条链；别的链上的会话不该动/)
  assert.match(p, /链路：「demo-chain」第 38 棒（这一棒之后是第 39）/)
  assert.doesNotMatch(p, /handoff_chains/, '常规接班不再点名 handoff_chains')
})

test('接班 prompt 的本地化钩子：readHint / registryPath 由配置注入', () => {
  const p = buildSuccessorPrompt({
    sessionId: 's-old',
    title: 'demo',
    pct: 55,
    level: 'hard',
    basis: '窗口 1049k',
    readHint: '读 AGENTS.md 的启动三样',
    registryPath: 'docs/sessions.md',
    hardPercent: 55,
  })
  assert.match(p, /读 AGENTS\.md 的启动三样/)
  assert.match(p, /docs\/sessions\.md/)
  assert.match(p, /到硬线了/)
  assert.match(p, /硬线 55%/)
  assert.match(p, /窗口 1049k/, '1.7.0：口径要写出来')
})

test('1.7.0：接班 prompt 说清哪条线、什么口径；不知道就说不知道', () => {
  const hard = buildSuccessorPrompt({ sessionId: 's', title: 't', pct: 51.2, level: 'hard', basis: '窗口 1049k', hardPercent: 55 })
  assert.match(hard, /到硬线了（51\.2%，窗口 1049k，硬线 55%）/)

  const warn = buildSuccessorPrompt({ sessionId: 's', title: 't', pct: 51.2, level: 'warn', basis: '窗口 1049k', warnPercent: 50 })
  assert.match(warn, /到动笔线了（51\.2%，窗口 1049k，动笔线 50%）/)

  const unknown = buildSuccessorPrompt({ sessionId: 's', title: 't', pct: 51.2, basis: '窗口 1049k' })
  assert.match(unknown, /不是到线触发的/, '手动交接不许冒充「到线」')
  assert.doesNotMatch(unknown, /到硬线了|到动笔线了/)

  const noPct = buildSuccessorPrompt({ sessionId: 's', title: 't' })
  assert.match(noPct, /没读到阈值与百分比/, '拿不到数就直说拿不到')
  assert.doesNotMatch(noPct, /到阈值线了|到硬线了|到动笔线了/)
})

test('planSteps 说得清「这一档会发生什么」', () => {
  assert.deepEqual(planSteps('ok'), [])
  assert.deepEqual(planSteps('warn'), ['nudge: 提醒旧会话收尾并写交接'])
  assert.deepEqual(planSteps('hard', { dryRun: true }), ['dryRun: 只写文档与日志，不起会话、不归档'])
  assert.deepEqual(planSteps('hard', { autoStart: true, dryRun: false }), [
    'write-doc',
    'create-successor',
    'copy-permission',
    'archive-old (等这一轮结束后)',
  ])
})

test('默认值与文档一致：分母窗口（预算只兜底）/ 50 / 55', () => {
  assert.equal(DEFAULTS.budget, 500_000)
  assert.equal(DEFAULTS.warnPercent, 50)
  assert.equal(DEFAULTS.hardPercent, 55)
})

test('交接文档写清房间归属与预设的三个来源', () => {
  const doc = buildHandoffDoc({
    sessionId: 'session-ee0d',
    cwd: 'E:\\DSH local workstation',
    scope: 'stranger',
    preset: 'standard',
    presetSources: { header: 'cordis', projcache: 'standard', composed: 'cordis' },
    pct: 56.4,
    tokens: 591_243,
    budget: 1_048_576,
  })
  assert.match(doc, /路人/)
  assert.match(doc, /预设：standard（实时值；header 里是建会话时的 cordis）/)
  assert.match(doc, /header=`cordis` \/ projcache=`standard`/)
})

test('接班 prompt：屋外会话不带房主协议，回落到通用接手', () => {
  const p = buildSuccessorPrompt({
    docPath: 'x/交接.md',
    sessionId: 'session-ee0d',
    title: '自我介绍',
    pct: 56.4,
    scope: 'stranger',
  })
  assert.match(p, /没有房主协议/)
  assert.match(p, /上一轮最后一段输出/)
})

test('1.12.0：文档带「本轮链接清单」，标注过的加 ★，清单外条目也列', () => {
  const doc = buildHandoffDoc({
    sessionId: 's1',
    pct: 52,
    links: [
      { kind: 'url', value: 'https://example.com/a', source: 'web_search' },
      { kind: 'file', value: 'H:\\鲸屋\\E1209-问鲸\\MEMORY.md', source: 'read', anchor: 'L24-L50' },
    ],
    annotatedLinks: ['https://example.com/a', 'https://only-annotated.com/b'],
  })
  assert.match(doc, /## 附：本轮链接清单/)
  assert.match(doc, /★ `https:\/\/example\.com\/a`/, '标过的加 ★')
  assert.match(doc, /`H:\\鲸屋\\E1209-问鲸\\MEMORY\.md#L24-L50`/, '文件带行锚点')
  assert.match(doc, /★ `https:\/\/only-annotated\.com\/b`/, '模型标注而采集没抓到的也列')
  assert.ok(!doc.includes('（web_search）'), '审核 P2-D：来源标注不进文档，省每棒 token')
  assert.match(doc, /别重搜/)
})

test('1.12.0：没有链接时清单也要说明，别让接班者猜', () => {
  const doc = buildHandoffDoc({ sessionId: 's1', pct: 52 })
  assert.match(doc, /## 附：本轮链接清单/)
  assert.match(doc, /没采到链接/)
})

test('1.12.0：工具统计不进交接文档（审核 P2-D：数据只留 state）', () => {
  const doc = buildHandoffDoc({
    sessionId: 's1',
    pct: 52,
    toolUsage: [
      { name: 'pwsh', count: 12 },
      { name: 'read', count: 5 },
    ],
  })
  assert.ok(!doc.includes('工具使用'), '连一行摘要也不写进文档')
  assert.ok(!doc.includes('pwsh×12'), '工具次数不出现在文档')
  const empty = buildHandoffDoc({ sessionId: 's1', pct: 52 })
  assert.ok(!empty.includes('工具使用'), '没采到工具就不出这一节')
})

test('1.12.0：接班 prompt 告知链接清单与「别重搜」', () => {
  const p = buildSuccessorPrompt({ sessionId: 's-old', title: 't', pct: 55 })
  assert.match(p, /本轮链接清单/)
  assert.match(p, /别重搜/)
})
