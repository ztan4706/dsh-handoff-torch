// 冒烟：不用 DSH，用一个假 ctx 把 apply() 接起来，验「到线会发生什么」。
// 提交前必须绿的那一关。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function fakeContext({
  pressure,
  permission = 'danger-full-access',
  noController = false,
  existing = {},
  webServer = null,
  scheduleItems = [],
} = {}) {
  const handlers = {}
  const calls = { schedule: [], registered: [], defs: [], archived: [], archivedVia: [], renamed: [], permissions: [], modelSaves: [] }
  // 全局默认模型：真实宿主里 `agentDefaultModel.saveSelection` 会写 profile 配置。
  const modelState = { current: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } }
  const live = [{ id: 'session-old' }]
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn) {
      handlers[event] = fn
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
      return () => {}
    },
    get(key) {
      const table = {
        tokenMeter: { contextPressure: () => ({ pressureTokens: pressure, contextWindow: 1_048_576 }) },
        permissionPresets: {
          current: () => permission,
          set: (session, preset) => calls.permissions.push([session?.id, preset]),
        },
        agentPresets: {
          composedPreset: () => 'cordis',
          list: async () => [
            { id: 'standard', name: 'standard', order: 1 },
            { id: 'code', name: '代码与插件', order: 7 },
          ],
        },
        agentDefaultModel: {
          currentSelection: () => ({ ...modelState.current }),
          saveSelection: async (next) => {
            calls.modelSaves.push(next)
            modelState.current = next
          },
        },
        agents: { get: (id) => ({ session: { id, header: { agentPreset: 'cordis' } } }) },
        workspaceRegistry: {
          archiveSession: async (id) => {
            calls.archived.push(id)
            calls.archivedVia.push('workspaceRegistry')
          },
        },
        sessionTitle: {
          rename: (session, title) => {
            calls.renamed.push([session?.id, title])
            return { title }
          },
        },
      }
      // 本机两个服务都在；`noController: true` 用来验「只有 registry 的老宿主」也能归档。
      if (!noController) {
        table.workspaceController = {
          archiveSession: async ({ sessionId }) => {
            calls.archived.push(sessionId)
            calls.archivedVia.push('workspaceController')
          },
        }
      }
      if (webServer) table.webServer = webServer
      return table[key]
    },
    workingDirectory: { get: () => '/workspace/demo' },
    schedule: {
      async list() {
        return scheduleItems
      },
      async create(req) {
        calls.schedule.push({ op: 'create', req })
        if (req?.target?.kind === 'new_once') live.push({ id: 'session-new' })
        return { id: 'task-1' }
      },
      async run() {
        return { code: 'ok' }
      },
      async edit(req) {
        calls.schedule.push({ op: 'edit', req })
        return {}
      },
    },
    sessions: { list: () => live },
    tools: {
      // 真宿主里 tools.get(name) 能查到「已经有人注册过的工具」；
      // 这里用 existing 注入一份，用来验注册闸门。
      get: (name) => existing[name],
      register(def) {
        calls.registered.push(def.name)
        calls.defs.push(def)
      },
    },
  }
  return { ctx, handlers, calls, cleanups }
}

function fakeAgent(id = 'session-old', cwd = '/workspace/demo', model = null) {
  return {
    ctx: {},
    session: {
      id,
      title: 'demo-chain',
      header: { cwd, agentPreset: 'cordis' },
      deriveMessages: () => [
        { role: 'user', content: '干这个' },
        { role: 'assistant', content: [{ type: 'text', text: '这一段是上一轮最后说的话。' }] },
      ],
    },
    // 1.6.1：源会话此刻的模型（真 Agent 上就是 agent.model.current()）。
    ...(model ? { model: { current: () => model } } : {}),
  }
}

let seq = 0
/** 每个用例一份独立的 DSH_HOME，免得状态串台。 */
async function load(config, opts = {}) {
  // opts.home：同一个 home 再加载一次＝模拟「profile 重载」（1.7.0 的重载/卸载判据要用）
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-home-'))
  process.env.DSH_HOME = home
  if (opts.seedState) {
    const store = path.join(home, 'storages', 'dsh-torch')
    fs.mkdirSync(store, { recursive: true })
    fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify(opts.seedState, null, 2), 'utf8')
  }
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  const fake = fakeContext(opts)
  // 1.5.0 起默认 autoStart=false；这里大多数用例验的是「到了线要交接」，
  // 所以没显式给 autoStart 的用例按 true 跑。默认关的行为有单独的用例。
  const effective = Object.prototype.hasOwnProperty.call(config || {}, 'autoStart')
    ? config
    : { ...(config || {}), autoStart: true }
  mod.apply(fake.ctx, effective)
  return { ...fake, mod, home }
}

function docs(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
}

test('apply() 注册了 turn-stopping 和七个工具', async () => {
  const { handlers, calls } = await load({ dryRun: true }, { pressure: 141_397 })
  assert.equal(typeof handlers['agent/turn-stopping'], 'function')
  assert.deepEqual(calls.registered, [
    'handoff_status',
    'session_rename',
    'session_archive',
    'handoff_chains',
    'chain_relink',
    'handoff_now',
    'handoff_wait',
  ])
})

test('第三方默认：不写 autoStart 时到硬线只提醒，不自动起棒', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-default-off-'))
  process.env.DSH_HOME = home
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  const fake = fakeContext({ pressure: 650_000 })
  mod.apply(fake.ctx, { dryRun: false })
  await fake.handlers['agent/turn-stopping']({ agent: fakeAgent('session-default-off') })
  const created = fake.calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(created.length, 0, '默认不该自动起棒')
  const st = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(st.sessions['session-default-off']?.handedAt, undefined, '只提醒不该标已交接')
  assert.ok(st.sessions['session-default-off']?.nudgedAt, '要记一次提醒过')
})

test('autoStart:false 只闸自动接班：模型显式 handoff_now 仍然真交接', async () => {
  const { calls } = await load({ dryRun: false, autoStart: false, settleMs: 5 }, { pressure: 650_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-explicit') })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.to, 'session-new')
  assert.ok(calls.schedule.some((c) => c.op === 'create' && c.req?.target?.kind === 'new_once'))
})

test('接班 id 用 schedule.run 的 target.sessionId，不靠列表差集猜', async () => {
  const fake = await load({ dryRun: false, autoStart: true, settleMs: 5 }, { pressure: 650_000 })
  fake.ctx.schedule.create = async (req) => {
    fake.calls.schedule.push({ op: 'create', req })
    return { id: 'task-target' }
  }
  fake.ctx.schedule.run = async () => ({ code: 'ok', target: { sessionId: 'session-picked' } })
  const def = fake.calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-claimer') })
  assert.equal(out.to, 'session-picked')
})

test('子代理 / 侧会话默认不参与交接', async () => {
  const { handlers, calls } = await load({ dryRun: false, autoStart: true }, { pressure: 650_000 })
  const child = fakeAgent('session-child')
  child.session.header = { cwd: '/workspace/demo', agentPreset: 'cordis', origin: 'subagent' }
  await handlers['agent/turn-stopping']({ agent: child })
  assert.equal(calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once').length, 0)
})

test('package.json 没有 BOM：宿主按 JSON 解析，BOM 会让插件装不上', () => {
  const buf = fs.readFileSync(new URL('../package.json', import.meta.url))
  assert.notEqual(buf[0], 0xef, 'package.json 开头不该有 BOM')
  JSON.parse(buf.toString('utf8'))
})

test('enabled:false：整个插件不注册任何东西（工具 / 面板 / peer 都不碰）', async () => {
  const { calls } = await load({ enabled: false })
  assert.equal(calls.registered.length, 0, '关掉就不该注册工具')
  assert.equal(calls.schedule.length, 0)
})

test('dryRun 只能加严：配置 dryRun:true 时，handoff_now 不带参数也不起会话', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 650_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-dry') })
  assert.equal(out.dryRun, true, '配置写死的 dryRun 不能被调用方放松')
  const created = calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(created.length, 0, 'dryRun 下不该起会话')
})

test('硬线起棒失败：不留「已交接」，下一轮还能重试', async () => {
  const fake = await load({ dryRun: false, autoStart: true }, { pressure: 650_000 })
  fake.ctx.schedule.create = async () => {
    throw new Error('boom')
  }
  await fake.handlers['agent/turn-stopping']({ agent: fakeAgent('session-fail') })
  const st = JSON.parse(fs.readFileSync(path.join(fake.home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(st.sessions['session-fail']?.handedAt, undefined, '失败不能留下 handedAt')
})

test('state.json 损坏：先改名留档，再从空白开始（不静默覆盖）', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-corrupt-'))
  const store = path.join(home, 'storages', 'dsh-torch')
  fs.mkdirSync(store, { recursive: true })
  fs.writeFileSync(path.join(store, 'state.json'), '{not json', 'utf8')
  process.env.DSH_HOME = home
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  const fake = fakeContext({ pressure: 1000 })
  mod.apply(fake.ctx, { dryRun: true })
  const files = fs.readdirSync(store)
  assert.ok(files.some((f) => f.startsWith('state.json.corrupt-')), '坏文件要留档')
})

test('数据收缩：handoffRetentionDays 到期清掉默认 handoffs 目录里的旧文档', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-retention-'))
  const dir = path.join(home, 'storages', 'dsh-torch', 'handoffs')
  fs.mkdirSync(dir, { recursive: true })
  const oldFile = path.join(dir, '交接-old.md')
  const freshFile = path.join(dir, '交接-fresh.md')
  fs.writeFileSync(oldFile, 'old', 'utf8')
  fs.writeFileSync(freshFile, 'fresh', 'utf8')
  const old = new Date(Date.now() - 3 * 86400_000)
  fs.utimesSync(oldFile, old, old)
  process.env.DSH_HOME = home
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000 }).ctx, { dryRun: true, handoffRetentionDays: 1 })
  assert.equal(fs.existsSync(oldFile), false, '超过 1 天的文档该被清掉')
  assert.equal(fs.existsSync(freshFile), true, '新文档不能动')
})

test('工具必须带 output{schema,render}——DSH 0.2.2-rc.5 缺了直接拒绝加载', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397 })
  for (const name of [
    'handoff_status',
    'session_rename',
    'session_archive',
    'handoff_chains',
    'chain_relink',
    'handoff_now',
    'handoff_wait',
  ]) {
    const def = calls.defs.find((d) => d.name === name)
    assert.ok(def, `注册里要有 ${name}`)
    assert.ok(def.output, `${name} 缺 output`)
    assert.ok(def.output.schema, `${name} 缺 output.schema`)
    assert.equal(typeof def.output.render, 'function', `${name} 缺 output.render`)
    assert.ok(def.parameters?.type === 'object', `${name} 缺 parameters`)
  }
})

test('28%：什么都不做', async () => {
  const { handlers, calls } = await load({ dryRun: true }, { pressure: 141_397 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 1 })
  assert.equal(calls.schedule.length, 0)
})

test('51%：投一条提醒，且同一会话只投一次', async () => {
  const { handlers, calls } = await load({ dryRun: true }, { pressure: 535_000 }) // 51.0%
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 1 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 2 })
  const creates = calls.schedule.filter((c) => c.op === 'create')
  assert.equal(creates.length, 1)
  assert.equal(creates[0].req.target.kind, 'session')
  assert.match(creates[0].req.prompt, /51%/)
  assert.match(creates[0].req.prompt, /动笔线 50%/)
  assert.match(creates[0].req.prompt, /硬线 55%/)
})

test('62% + dryRun：写文档、不建会话、不归档', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs-'))
  const { handlers, calls } = await load({ dryRun: true, handoffDir: dir }, { pressure: 650_000 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 3 })
  assert.equal(docs(dir).length, 1)
  const doc = fs.readFileSync(path.join(dir, docs(dir)[0]), 'utf8')
  assert.match(doc, /这一段是上一轮最后说的话。/)
  assert.match(doc, /650,000 \/ 1,048,576 = 62%/)
  assert.equal(calls.schedule.filter((c) => c.op === 'create' && c.req.target.kind === 'new_once').length, 0)
  assert.deepEqual(calls.archived, [])
})

test('62% + autoStart：起会话（带 agentPreset）、拷权限；归档等旧会话这一轮说完', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs2-'))
  const { handlers, calls } = await load({ dryRun: false, handoffDir: dir, settleMs: 5 }, { pressure: 650_000 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 4 })
  const birth = calls.schedule.find((c) => c.op === 'create' && c.req.target.kind === 'new_once')
  assert.ok(birth, '应该起了接班任务')
  assert.equal(birth.req.target.create.agentPreset, 'cordis')
  assert.equal(birth.req.target.create.cwd, '/workspace/demo')
  assert.match(birth.req.prompt, /handoff_wait\(\{sessionId:'session-old'\}\)/, '第一件事是等旧会话说完')
  assert.match(birth.req.prompt, /session_archive\(\{sessionId:'session-old'\}\)/)
  assert.deepEqual(calls.permissions, [['session-new', 'danger-full-access']])
  // 1.0.1：交接当场不许归档——这一轮还没说完。
  await new Promise((done) => setTimeout(done, 30))
  assert.deepEqual(calls.archived, [], '还在写这一轮时不该归档')
  // 这一轮说完了（agent 转 idle）→ 补上归档
  handlers['agent/status']({ agent: { id: 'session-old' }, status: 'idle' })
  await new Promise((done) => setTimeout(done, 40))
  assert.deepEqual(calls.archived, ['session-old'])
})

test('冷却只挡刚被拉起来的接班会话，不挡别人', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs4-'))
  const { handlers, calls } = await load(
    { dryRun: false, handoffDir: dir, cooldownSeconds: 60 },
    { pressure: 650_000 },
  )
  // 第一棒：session-a 交接 → 新会话 session-new
  await handlers['agent/turn-stopping']({ agent: fakeAgent('session-a'), turn: 1 })
  const afterFirst = calls.schedule.filter((c) => c.op === 'create' && c.req.target.kind === 'new_once').length
  assert.equal(afterFirst, 1)
  // 接班会话自己也在线上：应该被冷却挡住
  await handlers['agent/turn-stopping']({ agent: fakeAgent('session-new'), turn: 1 })
  assert.equal(calls.schedule.filter((c) => c.op === 'create' && c.req.target.kind === 'new_once').length, 1)
  // 不相干的会话不该被挡
  await handlers['agent/turn-stopping']({ agent: fakeAgent('session-unrelated'), turn: 1 })
  assert.equal(calls.schedule.filter((c) => c.op === 'create' && c.req.target.kind === 'new_once').length, 2)
})

test('插件必须 inject sessions——漏了会在起接班时抛 cannot get property "sessions" without inject', async () => {
  const mod = await import('../index.js?inject=1')
  assert.ok(Array.isArray(mod.inject), '要有 inject')
  assert.ok(mod.inject.includes('sessions'), 'inject 里要有 sessions')
  assert.ok(mod.inject.includes('schedule'), 'inject 里要有 schedule')
  // 1.5.4：webServer 不再是硬依赖——headless profile 也要能交接；
  // 面板靠 ctx.get + 退避挂载，挂不上只丢面板。
  assert.ok(!mod.inject.includes('webServer'), 'webServer 不该是硬依赖')
})

test('same session 62% 只交接一次（幂等）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs3-'))
  const { handlers, calls } = await load({ dryRun: false, handoffDir: dir }, { pressure: 650_000 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 5 })
  const first = calls.schedule.filter((c) => c.op === 'create').length
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 6 })
  assert.equal(calls.schedule.filter((c) => c.op === 'create').length, first)
  assert.equal(docs(dir).length, 1)
})

// ---------------------------------------------------------------- 0.1.7 并进来的两个会话工具
// 动机：有的环境没有同功能小插件，收尾时清不掉测试会话。
// 不是 rc.5 缺能力——dsh-torch 自己在 rc.5 上就归档成功过；只是「工具」原来住在别处。

test('session_archive 走 workspaceController（新宿主），拒绝归档自己', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397 })
  const def = calls.defs.find((d) => d.name === 'session_archive')
  // 归档自己要被拦：归档必须由接手的那一棒做
  await assert.rejects(() => def.execute({ sessionId: 'session-old' }, { agent: fakeAgent('session-old') }), /refusing/)
  assert.deepEqual(calls.archived, [])
  const out = await def.execute({ sessionId: 'session-gone' }, { agent: fakeAgent('session-x') })
  assert.deepEqual(out, { ok: true, archived: 'session-gone', via: 'workspaceController' })
  assert.deepEqual(calls.archivedVia, ['workspaceController'])
})

test('老宿主只有 workspaceRegistry 时，session_archive 也能归档', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397, noController: true })
  const def = calls.defs.find((d) => d.name === 'session_archive')
  const out = await def.execute({ sessionId: 'session-gone' }, { agent: fakeAgent('session-x') })
  assert.equal(out.via, 'workspaceRegistry')
  assert.deepEqual(calls.archived, ['session-gone'])
})

test('session_archive 对已归档的会话不报错（接班 prompt 里那一步是兜底）', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397 })
  const wsFile = path.join(process.env.DSH_HOME, 'storages', 'workspace.json')
  fs.mkdirSync(path.dirname(wsFile), { recursive: true })
  fs.writeFileSync(wsFile, JSON.stringify({ global: { archivedSessionIds: ['session-gone'] } }))
  const def = calls.defs.find((d) => d.name === 'session_archive')
  const out = await def.execute({ sessionId: 'session-gone' }, { agent: fakeAgent('session-x') })
  assert.deepEqual(out, { ok: true, archived: 'session-gone', via: 'already-archived' })
  assert.deepEqual(calls.archived, [], '已经归档了就不该再调宿主归档')
})

test('session_rename 改当前会话的标题', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397 })
  const def = calls.defs.find((d) => d.name === 'session_rename')
  const out = await def.execute({ title: 'demo-chain' }, { agent: fakeAgent('session-old') })
  assert.deepEqual(out, { ok: true, session: 'session-old', title: 'demo-chain' })
  assert.deepEqual(calls.renamed, [['session-old', 'demo-chain']])
  await assert.rejects(() => def.execute({ title: '  ' }, { agent: fakeAgent('session-old') }), /must not be empty/)
})

// ---------------------------------------------------------------- 0.1.7 注册闸门
// 同名工具在宿主里重复注册会直接报错。有的环境已有小插件提供这两个工具，
// 所以那边装 dsh-torch 时不能再注册一遍；没有的环境必须注册。
// 判据不是「名字一样就行」：我们真正要用的字段得在、类型对、要用的必填。
const sessionToolsShim = {
  session_archive: {
    name: 'session_archive',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, stopActivity: { type: 'boolean' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output: { schema: {}, render: () => [] },
  },
  session_rename: {
    name: 'session_rename',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    output: { schema: {}, render: () => [] },
  },
}

test('本机已有同名工具且接口耦合 → 本插件不注册，用对面那份', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397, existing: sessionToolsShim })
  assert.deepEqual(calls.registered, ['handoff_status', 'handoff_chains', 'chain_relink', 'handoff_now', 'handoff_wait'])
  const st = await calls.defs.find((d) => d.name === 'handoff_status').execute({ limit: 3 })
  assert.deepEqual(
    st.externalTools.map((r) => [r.tool, r.action]),
    [
      ['session_rename', 'skip-compatible'],
      ['session_archive', 'skip-compatible'],
    ],
    '两个工具都要判成「对面已经提供」',
  )
})

test('同名但接口对不上 → 也不注册（会撞），记 skip-conflict 并说清缺哪个字段', async () => {
  const { calls } = await load(
    { dryRun: true },
    {
      pressure: 141_397,
      existing: {
        session_archive: {
          name: 'session_archive',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        },
      },
    },
  )
  assert.deepEqual(
    calls.registered,
    ['handoff_status', 'session_rename', 'handoff_chains', 'chain_relink', 'handoff_now', 'handoff_wait'],
    '只有对不上的那个不注册',
  )
  const st = await calls.defs.find((d) => d.name === 'handoff_status').execute({})
  const row = st.externalTools.find((r) => r.tool === 'session_archive')
  assert.equal(row.action, 'skip-conflict')
  assert.match(row.detail, /sessionId/)
})

test('我们会传的可选字段对面没有 → 也算对不上（传了会被 additionalProperties 拒）', async () => {
  const { calls } = await load(
    { dryRun: true },
    {
      pressure: 141_397,
      existing: {
        session_archive: {
          name: 'session_archive',
          parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
        },
      },
    },
  )
  const st = await calls.defs.find((d) => d.name === 'handoff_status').execute({})
  const row = st.externalTools.find((r) => r.tool === 'session_archive')
  assert.equal(row.action, 'skip-conflict')
  assert.match(row.detail, /stopActivity/)
})

// ---------------------------------------------------------------- 0.1.8 与 dsh-peer 耦合
// 两套都做「到线换棒」，同开会各起一个接班（复盘第七节三种撞法）。
// 约定：handoff 在就由 handoff 管，peer 那边读 settings.json 的 handoff 字段。

test('本机有 peer：把它的交接关掉（settings.json handoff=off）', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397, existing: { peer_inbox: { name: 'peer_inbox' } } })
  const f = path.join(process.env.DSH_HOME, 'storages', 'dsh-peer', 'settings.json')
  assert.ok(fs.existsSync(f), '要写 peer 的设置文件')
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'off')
  const st = await calls.defs.find((d) => d.name === 'handoff_status').execute({})
  assert.equal(st.coupling.peerPresent, true)
  assert.equal(st.coupling.peerHandoff, 'off')
})

test('本机没 peer：不碰它的设置', async () => {
  const { calls } = await load({ dryRun: true }, { pressure: 141_397 })
  const f = path.join(process.env.DSH_HOME, 'storages', 'dsh-peer', 'settings.json')
  assert.equal(fs.existsSync(f), false, '没 peer 就不该出现 peer 的设置文件')
  const st = await calls.defs.find((d) => d.name === 'handoff_status').execute({})
  assert.equal(st.coupling.peerPresent, false)
})

test('卸载 handoff 时把 peer 的 handoff 放回 auto（别让关插件变成没人交接）', async () => {
  // 1.7.0：还原走宽限期——测试里调到 60ms 才不用等 5 秒
  const { cleanups } = await load({ dryRun: true, restoreGraceMs: 60 }, { pressure: 141_397, existing: { peer_inbox: { name: 'peer_inbox' } } })
  const f = path.join(process.env.DSH_HOME, 'storages', 'dsh-peer', 'settings.json')
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'off')
  for (const d of cleanups.reverse()) await d()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'auto')
})

test('1.7.0（CAPA-006）：profile 重载不还原 peer 的 handoff', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-reload-'))
  const opts = { pressure: 141_397, existing: { peer_inbox: { name: 'peer_inbox' } }, home }
  const a = await load({ dryRun: true, restoreGraceMs: 60 }, opts)
  const f = path.join(home, 'storages', 'dsh-peer', 'settings.json')
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'off')

  // 新实例起来＝重载：它会认领 coupling，把上一个实例的 pendingRestore 清掉
  await load({ dryRun: true, restoreGraceMs: 60 }, opts)

  // 旧实例的 cleanup 迟到（宿主重载时就是这样：cleanup 在途，新实例已挂上）
  for (const d of a.cleanups.reverse()) await d()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'off', '重载不是卸载，不许还原')

  const ev = fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'events.jsonl'), 'utf8')
  assert.match(ev, /reload-claimed/, '重载要留痕（谁认领了）')
  assert.doesNotMatch(ev, /peer-uncoupled/, '重载不该出现「已还原」事件')
})

test('加载时 peer 还没挂上：收尾时补检测一次（加载顺序坑）', async () => {
  const existing = {}
  const { handlers } = await load({ dryRun: true }, { pressure: 141_397, existing })
  const f = path.join(process.env.DSH_HOME, 'storages', 'dsh-peer', 'settings.json')
  assert.equal(fs.existsSync(f), false, '加载时看不到 peer，不该写')
  existing.peer_inbox = { name: 'peer_inbox' } // 此刻 peer 才挂上
  await handlers['agent/turn-stopping']({ agent: fakeAgent(), turn: 1 })
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).handoff, 'off', '收尾时要补一次耦合')
})

// ---------------------------------------------------------------- 链路（0.3.0）
function seededHome(sessions) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-chain-'))
  const dir = path.join(home, 'storages', 'dsh-torch')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessions }, null, 2))
  return home
}

function fakeWebServer() {
  const routes = []
  return {
    routes,
    register(spec) {
      routes.push(spec)
      return () => {}
    },
  }
}

const CHAIN_SESSIONS = {
  a: { title: 'demo-chain', lastPct: 71.2, handoff: { to: 'b', at: '2026-12-01T10:00:00.000Z', pct: 71.2 } },
  b: { title: 'demo-chain', lastPct: 12 },
  c: { title: 'maint-chain', lastPct: 70, handoff: { to: 'd', at: '2026-12-01T11:00:00.000Z', pct: 70 } },
  d: { title: 'maint-chain', lastPct: 40.9 },
}

test('每条链的接班预设：单独存、单独清，不碰阈值', async () => {
  const home = seededHome(CHAIN_SESSIONS)
  process.env.DSH_HOME = home
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000, webServer: ws }).ctx, { dryRun: true })
  const route = ws.routes[0]
  const mkRes = () => ({ code: null, body: '', writeHead(c) { this.code = c }, end(t) { this.body = t } })
  const fakeReq = (method, url, body) => ({
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body) yield JSON.stringify(body)
    },
  })
  const getChain = async (id) => {
    const res = mkRes()
    await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), res)
    return JSON.parse(res.body).chains.find((c) => c.id === id)
  }

  assert.equal((await getChain('a')).preset, '', '默认不钉')

  const save = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', preset: 'code' }), save)
  assert.equal(save.code, 200, save.body)
  const after = await getChain('a')
  assert.equal(after.preset, 'code')
  assert.deepEqual(
    after.thresholds,
    {
      warnPercent: 50,
      hardPercent: 55,
      custom: false,
      chainDefault: { warnPercent: 50, hardPercent: 55, source: 'config' },
    },
    '只改预设不该动阈值',
  )

  // 另一条链不受影响
  assert.equal((await getChain('c')).preset, '', '别的链不该被牵连')

  // 下拉的候选名单：必须有内容（1.3.0 的 bug 就是这里被同名变量遮住、永远是空的）
  const listing = mkRes()
  await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), listing)
  const payload = JSON.parse(listing.body)
  assert.ok(Array.isArray(payload.presets) && payload.presets.length >= 2, '要列出可选的预设')
  assert.ok(payload.presets.some((p) => p.id === 'code'), '名单里要有 code')

  const clear = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', preset: '' }), clear)
  assert.equal((await getChain('a')).preset, '', 'preset 空串 = 回到继承')
})

test('链路接口：GET /api/dsh-torch/chains 给出两条并行链 + 我没在哪条', async () => {
  process.env.DSH_HOME = seededHome(CHAIN_SESSIONS)
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000, webServer: ws }).ctx, { dryRun: true })

  assert.equal(ws.routes.length, 1, '应该挂一条链路接口')
  assert.equal(ws.routes[0].path, '/api/dsh-torch')
  const res = {
    code: null,
    body: '',
    writeHead(code) {
      this.code = code
    },
    end(t) {
      this.body = t
    },
  }
  await ws.routes[0].handler({ url: '/api/dsh-torch/chains?sessionId=b', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.chains.length, 2)
  assert.equal(body.current.name, 'demo-chain')
  assert.deepEqual([body.current.index, body.current.total], [2, 2])

  const unknown = { ...res, body: '', writeHead(c) { this.code = c }, end(t) { this.body = t } }
  await ws.routes[0].handler({ url: '/api/dsh-torch/nope', method: 'GET' }, unknown)
  assert.equal(unknown.code, 404)
})

test('handoff_chains 工具：不传 id 也能列出全部链', async () => {
  process.env.DSH_HOME = seededHome(CHAIN_SESSIONS)
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  const fake = fakeContext({ pressure: 1000 })
  mod.apply(fake.ctx, { dryRun: true })
  const def = fake.calls.defs.find((d) => d.name === 'handoff_chains')
  assert.ok(def, '要有 handoff_chains')
  const out = await def.execute({ sessionId: 'd' })
  assert.equal(out.ok, true)
  assert.equal(out.chains.length, 2)
  assert.equal(out.current.name, 'maint-chain')
  assert.equal(out.current.index, 2)
})

test('备注挂在链上：POST /note {chainId} 存盘，GET /chains 的链带回来；空文本等于删掉', async () => {
  process.env.DSH_HOME = seededHome(CHAIN_SESSIONS)
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000, webServer: ws }).ctx, { dryRun: true })
  const route = ws.routes[0]
  const mkRes = () => ({
    code: null,
    body: '',
    writeHead(c) {
      this.code = c
    },
    end(t) {
      this.body = t
    },
  })
  const fakeReq = (method, url, body) => ({
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body) yield JSON.stringify(body)
    },
  })

  const post = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/note', { chainId: 'a', text: '负责本地插件编写' }), post)
  assert.equal(post.code, 200, post.body)

  const list = mkRes()
  await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), list)
  const chain = JSON.parse(list.body).chains.find((c) => c.id === 'a')
  assert.equal(chain.note, '负责本地插件编写')
  assert.equal(chain.nodes[0].note, undefined, '单个会话身上不该再带备注')

  const clear = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/note', { chainId: 'a', text: '  ' }), clear)
  assert.equal(clear.code, 200)
  const again = mkRes()
  await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), again)
  const cleared = JSON.parse(again.body).chains.find((c) => c.id === 'a')
  assert.equal(cleared.note, '')

  // 1.5.1：请求体里的键先过 safeKey，__proto__ / 路径字符一律拒掉
  for (const bad of ['__proto__', 'a/../b', 'constructor', '']) {
    const badRes = mkRes()
    await route.handler(fakeReq('POST', '/api/dsh-torch/note', { chainId: bad, text: 'x' }), badRes)
    assert.equal(badRes.code, 400, `chainId=${JSON.stringify(bad)} 该被拒`)
  }
})

test('chain_relink 工具：把指错的一棒改回来，链立刻接上、并写盘', async () => {
  const seedState = {
    sessions: {
      'session-aaaa1111-1': {
        lastPct: 73.5,
        handedAt: '2026-12-03T16:31:52.347Z',
        handoff: { to: 'session-cccccccc-9', at: '2026-12-03T16:31:52.848Z', docPath: 'D:/handoff/a.md', pct: 73.5 },
      },
      'session-cccccccc-9': { lastPct: 73.5 },
      'session-bbbbbbbb-2': { title: 'demo-chain', preset: 'cordis', lastPct: 20.1 },
    },
  }
  const { calls, home } = await load({ dryRun: true }, { pressure: 1000, seedState })
  const def = calls.defs.find((d) => d.name === 'chain_relink')
  assert.ok(def, '要有 chain_relink')

  const out = await def.execute({ from: 'aaaa1111', to: 'bbbbbbbb', note: '重复接班作废' })
  assert.equal(out.ok, true)
  assert.equal(out.previous, 'session-cccccccc-9')
  assert.equal(out.current?.sessionId, 'session-aaaa1111-1')

  const chains = await calls.defs.find((d) => d.name === 'handoff_chains').execute({})
  const chain = chains.chains.find((c) => c.nodes.some((n) => n.sessionId === 'session-bbbbbbbb-2'))
  assert.ok(chain, '在役那棒回到链上了')
  assert.equal(chain.head, 'session-bbbbbbbb-2')
  assert.equal(chain.active, true)
  assert.equal(chain.nodes[0].status, 'handed')

  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(onDisk.sessions['session-aaaa1111-1'].handoff.to, 'session-bbbbbbbb-2', '改了要落盘')
  assert.equal(onDisk.sessions['session-aaaa1111-1'].handoff.docPath, 'D:/handoff/a.md', '文档路径别丢')
})

test('handoff_now：文档 / 下一棒 / 记边一次做完，归档等这一轮说完', async () => {
  const { calls, handlers, home } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 }) // 窗口 1M → 57.2%
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  assert.ok(def, '要有 handoff_now')

  const out = await def.execute(
    { reason: '到 66%，顺手交', summary: '- 把 torch 主动交接做完' },
    { agent: fakeAgent('session-old') },
  )
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.to, 'session-new')
  assert.ok(out.docPath, '要写交接文档')

  const doc = fs.readFileSync(out.docPath, 'utf8')
  assert.match(doc, /57\.2%/)
  assert.match(doc, /把 torch 主动交接做完/)
  assert.ok(calls.schedule.some((c) => c.op === 'create' && c.req?.target?.kind === 'new_once'))

  const st = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(st.sessions['session-old'].handoff.to, 'session-new', '边要记进 state')
  assert.ok(st.sessions['session-old'].handedAt, '要标已交接，别再被硬线起第二棒')
  assert.equal(st.lastHandoffTo, 'session-new')
  assert.equal(st.pendingArchives['session-old'].to, 'session-new', '先记一笔待归档')

  // 这一轮还没说完：不许归档（否则模型正在写的回话会被掐断）
  await new Promise((done) => setTimeout(done, 30))
  assert.deepEqual(calls.archived, [], '还在写这一轮时不该归档')

  handlers['agent/status']({ agent: { id: 'session-old' }, status: 'idle' })
  await new Promise((done) => setTimeout(done, 40))
  assert.deepEqual(calls.archived, ['session-old'], '这一轮说完之后补归档')
  const after = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(after.pendingArchives['session-old'], undefined, '归档完就把这笔账销掉')
})

test('handoff_wait：旧会话还在跑就一直等，等它这一轮结束才返回', async () => {
  const { calls, handlers } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const now = calls.defs.find((d) => d.name === 'handoff_now')
  const wait = calls.defs.find((d) => d.name === 'handoff_wait')
  assert.ok(wait, '要有 handoff_wait')

  // 新会话先接手（不传 sessionId：从 state 的交接边认出旧会话）
  const out = await now.execute({ force: true }, { agent: fakeAgent('session-old') })
  assert.equal(out.to, 'session-new')

  const started = Date.now()
  const pending = wait.execute({ timeoutSeconds: 30 }, { agent: fakeAgent('session-new') })
  await new Promise((done) => setTimeout(done, 150))
  handlers['agent/status']({ agent: { id: 'session-old' }, status: 'idle' })
  const res = await pending
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.sessionId, 'session-old', '默认等的是把这个会话交给我的那一棒')
  assert.ok(res.waitedMs >= 100, '确实等了，不是立刻放行')
  assert.ok(Date.now() - started >= 100)
  assert.match(res.doc, /# 接力交接/, '等到了顺手把交接文档带回来')
})

test('handoff_now：没到 50% 拒绝（force 才放行）', async () => {
  const { calls } = await load({ dryRun: false }, { pressure: 100_000 }) // 9.5%
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await assert.rejects(() => def.execute({}, { agent: fakeAgent('s-low') }), /50%/)
  const forced = await def.execute({ force: true }, { agent: fakeAgent('s-low') })
  assert.equal(forced.ok, true)
  assert.equal(forced.to, 'session-new')
})

test('handoff_now：单次 dryRun 只写文档，不起人也不归档', async () => {
  const { calls, home } = await load({ dryRun: false }, { pressure: 600_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ dryRun: true }, { agent: fakeAgent('session-old') })
  assert.equal(out.ok, true)
  assert.equal(out.dryRun, true)
  assert.ok(out.docPath)
  assert.ok(fs.existsSync(out.docPath), '文档要真的写出来')
  assert.equal(calls.archived.length, 0, '不许归档')
  assert.equal(calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once').length, 0)
  const st = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(st.sessions['session-old'].handedAt, undefined, 'dryRun 不能标成交接过')
  assert.ok(st.sessions['session-old'].dryRunAt)
})

test('每条链的阈值：接口存盘 / 读回 / 校验 / 恢复默认；顺带标出 DSH 压缩线', async () => {
  const home = seededHome(CHAIN_SESSIONS)
  // 给链尾 b 一份 projcache：DSH 压缩线按 1M 窗口算，应为 727,040（69.3%）
  const pc = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pc, { recursive: true })
  fs.writeFileSync(
    path.join(pc, 'session-b.json'),
    JSON.stringify({ record: { rows: { contextPressure: { val: { contextWindow: 1048576 } } } } }),
  )
  process.env.DSH_HOME = home
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000, webServer: ws }).ctx, { dryRun: true })
  const route = ws.routes[0]
  const mkRes = () => ({
    code: null,
    body: '',
    writeHead(c) {
      this.code = c
    },
    end(t) {
      this.body = t
    },
  })
  const fakeReq = (method, url, body) => ({
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body) yield JSON.stringify(body)
    },
  })
  const getChains = async () => {
    const res = mkRes()
    await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), res)
    return JSON.parse(res.body)
  }

  let data = await getChains()
  let chain = data.chains.find((c) => c.id === 'a')
  assert.deepEqual(
    chain.thresholds,
    {
      warnPercent: 50,
      hardPercent: 55,
      custom: false,
      chainDefault: { warnPercent: 50, hardPercent: 55, source: 'config' },
    },
    '默认吃全局 50/55',
  )
  assert.equal(chain.compact.tokens, 727040)
  assert.equal(chain.compact.ratio, 69.3)
  assert.equal(data.defaults.budget, 500000)
  assert.equal(data.autoStart, false, '这个用例直接 apply，没写 autoStart，回包该是 false')

  const save = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', warnPercent: 50, hardPercent: 60 }), save)
  assert.equal(save.code, 200, save.body)
  data = await getChains()
  chain = data.chains.find((c) => c.id === 'a')
  assert.deepEqual(chain.thresholds, {
    warnPercent: 50,
    hardPercent: 60,
    custom: true,
    chainDefault: { warnPercent: 50, hardPercent: 55, source: 'config' },
  })
  const st = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'state.json'), 'utf8'))
  assert.equal(st.chainSettings.a.warnPercent, 50, '要落盘')

  const bad = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', warnPercent: 70, hardPercent: 60 }), bad)
  assert.equal(bad.code, 400)
  assert.match(JSON.parse(bad.body).error, /硬线要大于动笔线/)

  const badKey = mkRes()
  await route.handler(
    fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: '__proto__', warnPercent: 40, hardPercent: 45 }),
    badKey,
  )
  assert.equal(badKey.code, 400, '__proto__ 这类键不该进 state')

  const reset = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', reset: true }), reset)
  assert.equal(reset.code, 200)
  data = await getChains()
  assert.deepEqual(data.chains.find((c) => c.id === 'a').thresholds, {
    warnPercent: 50,
    hardPercent: 55,
    custom: false,
    chainDefault: { warnPercent: 50, hardPercent: 55, source: 'config' },
  })

  // 1.4.1：每条链自己的复位点——设为默认存下来并立刻生效，别的链不受影响
  const saveAgain = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', warnPercent: 45, hardPercent: 50 }), saveAgain)
  assert.equal(saveAgain.code, 200, saveAgain.body)
  const setDef = mkRes()
  await route.handler(
    fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', setDefault: true, warnPercent: 42, hardPercent: 48 }),
    setDef,
  )
  assert.equal(setDef.code, 200, setDef.body)
  data = await getChains()
  assert.deepEqual(
    data.chains.find((c) => c.id === 'a').thresholds,
    {
      warnPercent: 42,
      hardPercent: 48,
      custom: false,
      chainDefault: { warnPercent: 42, hardPercent: 48, source: 'chain' },
    },
    '设为默认：当前值跟着复位点走',
  )
  assert.deepEqual(
    data.chains.find((c) => c.id === 'c').thresholds,
    {
      warnPercent: 50,
      hardPercent: 55,
      custom: false,
      chainDefault: { warnPercent: 50, hardPercent: 55, source: 'config' },
    },
    '别的链不受影响',
  )

  // 临时改一下，再「回归默认」→ 回到这条链的复位点
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', warnPercent: 40, hardPercent: 46 }), mkRes())
  data = await getChains()
  assert.equal(data.chains.find((c) => c.id === 'a').thresholds.custom, true)
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', resetToDefault: true }), mkRes())
  data = await getChains()
  assert.deepEqual(data.chains.find((c) => c.id === 'a').thresholds.warnPercent, 42, '回归默认回到链自己的复位点')
  assert.equal(data.chains.find((c) => c.id === 'a').thresholds.custom, false)

  // 显示方式：每条链各记各的
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { chainId: 'a', viewMode: 'all' }), mkRes())
  data = await getChains()
  assert.equal(data.chains.find((c) => c.id === 'a').viewMode, 'all')
  assert.equal(data.chains.find((c) => c.id === 'c').viewMode, 'recent3', '默认近三轮')

  // 恢复全局默认：所有链回 50/55（复位点一起清），备注 / 预设 / 显示方式不动
  const all = mkRes()
  await route.handler(fakeReq('POST', '/api/dsh-torch/thresholds', { scope: 'all' }), all)
  assert.equal(all.code, 200, all.body)
  data = await getChains()
  assert.equal(data.chains.find((c) => c.id === 'a').thresholds.warnPercent, 50)
  assert.equal(data.chains.find((c) => c.id === 'a').thresholds.chainDefault.source, 'config')
  assert.equal(data.chains.find((c) => c.id === 'a').viewMode, 'all', '显示方式不该被清')

  // 1.4.0：会话改名 → 节点带上曾用名（面板显示「（旧名→新名）」）
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pcDir, { recursive: true })
  fs.writeFileSync(
    path.join(pcDir, 'session-b.json'),
    JSON.stringify({ record: { rows: { title: { val: 'renamed-b' } } } }),
  )
  data = await getChains()
  let nodeB = data.chains.find((c) => c.id === 'a').nodes.find((n) => n.sessionId === 'b')
  assert.equal(nodeB.title, 'renamed-b')
  assert.equal(nodeB.titleFrom, 'demo-chain', '改名后要记住曾用名')
  data = await getChains()
  nodeB = data.chains.find((c) => c.id === 'a').nodes.find((n) => n.sessionId === 'b')
  assert.equal(nodeB.titleFrom, 'demo-chain', '第二次刷新不该把曾用名清掉')
})

test('接班那一棒的落名不算「改名」（1.6.0）', async () => {
  const home = seededHome({
    a: { title: 'demo-chain', lastPct: 70, handoff: { to: 'b', at: '2026-12-01T10:00:00.000Z', pct: 70 } },
    b: { title: 'demo-chain', lastPct: 10 },
  })
  // 把 b 标成「torch 起的接班，还没落名」
  const statePath = path.join(home, 'storages', 'dsh-torch', 'state.json')
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  st.spawned = { b: { at: new Date().toISOString(), t: Date.now(), renamed: false } }
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2))

  process.env.DSH_HOME = home
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000, webServer: ws }).ctx, { dryRun: true })
  const route = ws.routes[0]
  const mkRes = () => ({ code: null, body: '', writeHead(c) { this.code = c }, end(t) { this.body = t } })
  const fakeReq = (method, url) => ({ method, url, async *[Symbol.asyncIterator]() {} })
  const getChains = async () => {
    const res = mkRes()
    await route.handler(fakeReq('GET', '/api/dsh-torch/chains'), res)
    return JSON.parse(res.body)
  }

  await getChains() // 第一次读到旧名字，记进 titles
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pcDir, { recursive: true })
  fs.writeFileSync(
    path.join(pcDir, 'session-b.json'),
    JSON.stringify({ record: { rows: { title: { val: '创造模式阿饱' } } } }),
  )
  const data = await getChains()
  const nodeB = data.chains.find((c) => c.id === 'a').nodes.find((n) => n.sessionId === 'b')
  assert.equal(nodeB.title, '创造模式阿饱')
  assert.equal(nodeB.titleFrom || '', '', '接班落名不该被记成曾用名')
})

test('链路卡的窗口：按这条链自己的窗口算（1.6.0）', async () => {
  const home = seededHome({
    a: { title: 'demo-chain', lastPct: 50, handoff: { to: 'b', at: '2026-12-01T10:00:00.000Z', pct: 50 } },
    b: { title: 'demo-chain', lastPct: 10 },
  })
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pcDir, { recursive: true })
  // 这条链的会话在 512k 窗口里
  fs.writeFileSync(
    path.join(pcDir, 'session-a.json'),
    JSON.stringify({ record: { rows: { contextPressure: { val: { contextWindow: 524288 } } } } }),
  )

  process.env.DSH_HOME = home
  const ws = fakeWebServer()
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1_000_000, webServer: ws }).ctx, { dryRun: true })
  const route = ws.routes[0]
  const res = { code: null, body: '', writeHead(c) { this.code = c }, end(t) { this.body = t } }
  await route.handler({ method: 'GET', url: '/api/dsh-torch/chains', async *[Symbol.asyncIterator]() {} }, res)
  const chain = JSON.parse(res.body).chains.find((c) => c.id === 'a')
  assert.equal(chain.compact?.window, 524288, '链路卡要带自己的窗口，别用看的人那格的')
})

test('每条链的阈值：收尾判定用这条链自己的线，不用全局的', async () => {
  const home = seededHome(CHAIN_SESSIONS)
  const statePath = path.join(home, 'storages', 'dsh-torch', 'state.json')
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  st.chainSettings = { a: { warnPercent: 50, hardPercent: 60 } }
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2))

  process.env.DSH_HOME = home
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  // 57.2% / 窗口 1M：全局 55 也会响，所以这条链设成 60/70，用「链上 60」和「全局 55」的差来验
  const fake = fakeContext({ pressure: 600_000 })
  mod.apply(fake.ctx, { dryRun: true })
  await fake.handlers['agent/turn-stopping']({ agent: fakeAgent('b') })
  const nudged = fake.calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.sessionId === 'b')
  assert.equal(nudged.length, 1, '到 57.2% 本该按这条链的 60% 判 ok；这里设 50/60 才是提醒')
  assert.match(nudged[0].req.prompt, /动笔线 50%/)
  assert.match(nudged[0].req.prompt, /硬线 60%/)

  // 全局 55/60 下同一档（57.2%）本来就会响，所以对照组要抬到 58（比全局 55 高、比链上 60 低）
  const home2 = seededHome(CHAIN_SESSIONS)
  process.env.DSH_HOME = home2
  seq += 1
  const mod2 = await import('../index.js?smoke=' + seq)
  const fake2 = fakeContext({ pressure: 600_000 })
  mod2.apply(fake2.ctx, { dryRun: true, warnPercent: 60, hardPercent: 65 })
  await fake2.handlers['agent/turn-stopping']({ agent: fakeAgent('b') })
  assert.equal(fake2.calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.sessionId === 'b').length, 0)
})

test('第三方默认：没配 readHint / registryPath 也能起下一棒，prompt 不假设任何本地文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs5-'))
  const { handlers, calls } = await load({ dryRun: false, handoffDir: dir }, { pressure: 650_000 })
  await handlers['agent/turn-stopping']({ agent: fakeAgent('session-third'), turn: 1 })
  const birth = calls.schedule.find((c) => c.op === 'create' && c.req.target.kind === 'new_once')
  assert.ok(birth, '默认配置也该起接班')
  assert.doesNotMatch(birth.req.prompt, /BOOT\.md/, '不该提到本地启动文件')
  assert.doesNotMatch(birth.req.prompt, /归档\.md/, '不该提到本地登记表')
  assert.match(birth.req.prompt, /上一轮最后一段输出/)
  assert.match(birth.req.prompt, /session_archive\(\{sessionId:'session-third'\}\)/)

  // 配了钩子，才出现项目自己的说法
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-docs6-'))
  const second = await load(
    { dryRun: false, handoffDir: dir2, readHint: '读 docs/START.md', registryPath: 'docs/sessions.md' },
    { pressure: 650_000 },
  )
  await second.handlers['agent/turn-stopping']({ agent: fakeAgent('session-x'), turn: 1 })
  const birth2 = second.calls.schedule.find((c) => c.op === 'create' && c.req.target.kind === 'new_once')
  assert.ok(birth2)
  assert.match(birth2.req.prompt, /读 docs\/START\.md/)
  assert.match(birth2.req.prompt, /docs\/sessions\.md/)
})

// ---------------------------------------------------------------- 1.1.0 房间分桶
test('屋外会话：文档落自己的 .dsh/handoff，prompt 不带房主协议', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stranger-room-'))
  const houseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-docs-'))
  const { calls } = await load(
    {
      dryRun: false,
      handoffDir: houseDir,
      roomRoot: '/nonexistent-house',
      readHint: '读 BOOT.md 的冷醒三样',
      registryPath: '项目/归档.md',
      handoffHint: 'python 交接.py',
      settleMs: 5,
    },
    { pressure: 650_000 },
  )
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-stranger', cwd) })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(docs(houseDir).length, 0, '不许往房主目录写')
  const own = path.join(cwd, '.dsh', 'handoff')
  assert.equal(docs(own).length, 1, '文档要落在会话自己的工作区里')
  const doc = fs.readFileSync(path.join(own, docs(own)[0]), 'utf8')
  assert.match(doc, /路人/)
  assert.match(doc, /没有房主协议|未套用房主协议/)

  const birth = calls.schedule.find((c) => c.op === 'create' && c.req.target.kind === 'new_once')
  assert.doesNotMatch(birth.req.prompt, /BOOT\.md/, '屋里那套冷醒三样不该塞给别人')
  assert.doesNotMatch(birth.req.prompt, /归档\.md/, '不碰房主的登记表')
  assert.match(birth.req.prompt, /没有房主协议/)
})

test('预设：projcache（实时）优先于 header（建会话时的旧值）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-docs-'))
  const { calls, home } = await load({ dryRun: false, handoffDir: dir, settleMs: 5 }, { pressure: 600_000 })
  const pc = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pc, { recursive: true })
  fs.writeFileSync(
    path.join(pc, 'session-old.json'),
    JSON.stringify({ record: { rows: { agentPreset: { val: 'standard' } } } }),
  )
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  // fakeAgent 的 header 说 cordis，projcache 说 standard：要以实时的 standard 为准
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-old') })
  assert.equal(out.ok, true, JSON.stringify(out))
  const birth = calls.schedule.find((c) => c.op === 'create' && c.req.target.kind === 'new_once')
  assert.equal(birth.req.target.create.agentPreset, 'standard')

  const doc = fs.readFileSync(out.docPath, 'utf8')
  assert.match(doc, /预设：standard/)
  assert.match(doc, /projcache=`standard`/)
  assert.match(doc, /header=`cordis`/)
  assert.match(doc, /## 三、起棒核对/)
  assert.match(doc, /不一致/, '假会话的 header 还是 cordis，要如实标出来')

  const ev = fs.readFileSync(path.join(home, 'storages', 'dsh-torch', 'events.jsonl'), 'utf8')
  assert.match(ev, /"kind":"preset-check"/)
  // 1.7.0（CAPA-006）：交接事件不许再拿 hard 兜底。
  // 这一条是**手动 handoff_now**（不是到线自动起的），所以 level 必须是 unknown —— 账上不许假装是硬线。
  const handoffEv = ev.split('\n').filter((l) => l.includes('"kind":"handoff"')).pop() || ''
  if (handoffEv) {
    assert.match(handoffEv, /"level":"unknown"/, '手动交接的事件 level 要写 unknown，不许兜底成 hard')
  }
})

test('撞棒闸：刚往手工交接目录写过东西的会话，handoff_now 要 force 才肯再起一棒', async () => {
  const manualDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-handoff-'))
  const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collision-docs-'))
  const { calls, handlers } = await load(
    { dryRun: false, handoffDir: docDir, manualHandoffDirs: [manualDir], settleMs: 5 },
    { pressure: 600_000 },
  )
  handlers['session/event']({ id: 'session-old' }, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: path.join(manualDir, '2026-12-05.md') }) },
  })

  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await assert.rejects(() => def.execute({}, { agent: fakeAgent('session-old') }), /人工交接/)

  const forced = await def.execute({ force: true }, { agent: fakeAgent('session-old') })
  assert.equal(forced.ok, true, JSON.stringify(forced))
  const doc = fs.readFileSync(forced.docPath, 'utf8')
  assert.match(doc, /## 撞棒提示/)
})

test('撞棒闸：硬线命中手工交接就暂停自动接班；只读命令不算写过', async () => {
  const manualDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-hard-'))
  const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collision-hard-'))
  const fake = await load(
    { dryRun: false, autoStart: true, handoffDir: docDir, manualHandoffDirs: [manualDir], settleMs: 5 },
    { pressure: 650_000 },
  )
  // 只读命令（ls 交接目录）不该被当成「刚写过」
  fake.handlers['session/event']({ id: 'session-readonly' }, {
    type: 'tool/call',
    data: { name: 'bash', arguments: JSON.stringify({ command: `ls ${manualDir}` }) },
  })
  const def = fake.calls.defs.find((d) => d.name === 'handoff_now')
  const ok = await def.execute({}, { agent: fakeAgent('session-readonly') })
  assert.equal(ok.ok, true, '只读不该触发撞棒闸')

  // 真写了：硬线自动路径要停手
  fake.handlers['session/event']({ id: 'session-old' }, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: path.join(manualDir, 'hand.md') }) },
  })
  const before = fake.calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once').length
  await fake.handlers['agent/turn-stopping']({ agent: fakeAgent('session-old') })
  const after = fake.calls.schedule.filter((c) => c.op === 'create' && c.req?.target?.kind === 'new_once').length
  assert.equal(after, before, '撞棒时不该再起一棒')
})

test('state 裁剪：maxChains 只留最近 N 条已归档链', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-prune-'))
  const store = path.join(home, 'storages', 'dsh-torch')
  fs.mkdirSync(store, { recursive: true })
  const sessions = {
    a: { handoff: { to: 'b', at: '2026-01-01T00:00:00.000Z' } },
    b: { lastPct: 10 },
    c: { handoff: { to: 'd', at: '2026-02-01T00:00:00.000Z' } },
    d: { lastPct: 10 },
    e: { handoff: { to: 'f', at: '2026-03-01T00:00:00.000Z' } },
    f: { lastPct: 10 },
  }
  fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify({ sessions }, null, 2), 'utf8')
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({ global: { archivedSessionIds: ['a', 'b', 'c', 'd', 'e', 'f'] } }),
    'utf8',
  )
  process.env.DSH_HOME = home
  seq += 1
  const mod = await import('../index.js?smoke=' + seq)
  mod.apply(fakeContext({ pressure: 1000 }).ctx, { dryRun: true, maxChains: 1 })
  const st = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'))
  assert.deepEqual(Object.keys(st.sessions).sort(), ['e', 'f'], '只留最近一条链')
})

test('交接模型：起棒前钉到配置值，起完还原全局默认', async () => {
  const { calls } = await load(
    { dryRun: false, settleMs: 5, model: 'deepseek-flash', modelProvider: 'deepseek-account', reasoningEffort: 'low' },
    { pressure: 600_000 },
  )
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const out = await def.execute({ force: true }, { agent: fakeAgent('session-old') })
  assert.equal(out.to, 'session-new')
  assert.equal(calls.modelSaves.length, 2, '钉一次、还原一次')
  assert.equal(calls.modelSaves[0].model, 'deepseek-flash')
  assert.equal(calls.modelSaves[0].reasoningEffort, 'low')
  assert.equal(calls.modelSaves[1].reasoningEffort, 'high', '还原成起棒前的值')

  const doc = fs.readFileSync(out.docPath, 'utf8')
  assert.match(doc, /模型：`deepseek-account\/deepseek-flash · low`/)
  assert.ok(calls.defs.some((d) => d.name === 'handoff_now'))
})

test('交接模型：没配、源会话也读不到模型，就不碰全局默认', async () => {
  const { calls } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await def.execute({ force: true }, { agent: fakeAgent('session-old') })
  assert.deepEqual(calls.modelSaves, [])
})

test('交接模型：没钉配置时继承源会话此刻的模型（1.6.1）', async () => {
  const { calls } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const src = fakeAgent('session-old', '/workspace/demo', {
    provider: 'strata-qwen4',
    model: 'qwen4-35b-a3b-ud-iq3_xxs',
  })
  const out = await def.execute({ force: true }, { agent: src })
  assert.equal(out.to, 'session-new')
  assert.equal(calls.modelSaves.length, 2, '换成源会话模型一次、还原一次')
  assert.deepEqual(calls.modelSaves[0], { provider: 'strata-qwen4', model: 'qwen4-35b-a3b-ud-iq3_xxs' })
  assert.deepEqual(
    calls.modelSaves[1],
    { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    '还原成起棒前的全局默认',
  )
  const doc = fs.readFileSync(out.docPath, 'utf8')
  assert.match(doc, /沿用源会话/)
  assert.match(doc, /strata-qwen4\/qwen4-35b-a3b-ud-iq3_xxs/)
})

test('交接模型：源会话模型和全局默认相同就不写配置（1.6.1）', async () => {
  const { calls } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const src = fakeAgent('session-old', '/workspace/demo', {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  await def.execute({ force: true }, { agent: src })
  assert.deepEqual(calls.modelSaves, [], '同一个模型不白写一次 profile')
})

test('交接模型：固定钉优先于继承（1.6.1）', async () => {
  const { calls } = await load(
    { dryRun: false, settleMs: 5, model: 'deepseek-flash', modelProvider: 'deepseek-account', reasoningEffort: 'low' },
    { pressure: 600_000 },
  )
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  const src = fakeAgent('session-old', '/workspace/demo', {
    provider: 'strata-qwen4',
    model: 'qwen4-35b-a3b-ud-iq3_xxs',
  })
  await def.execute({ force: true }, { agent: src })
  assert.equal(calls.modelSaves.length, 2)
  assert.equal(calls.modelSaves[0].model, 'deepseek-flash', '固定钉不该被继承覆盖')
})

test('交接模型：起棒期间默认被改过，还原时不覆盖（1.6.2）', async () => {
  const fake = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def = fake.calls.defs.find((d) => d.name === 'handoff_now')
  const dm = fake.ctx.get('agentDefaultModel')
  const origCreate = fake.ctx.schedule.create
  fake.ctx.schedule.create = async (req) => {
    if (req?.target?.kind === 'new_once') {
      // 模拟起棒窗口里有人在顶栏换成了别的模型
      await dm.saveSelection({ provider: 'deepseek-account', model: 'deepseek-pro' })
    }
    return origCreate(req)
  }
  const src = fakeAgent('session-old', '/workspace/demo', {
    provider: 'strata-qwen4',
    model: 'qwen4-35b-a3b-ud-iq3_xxs',
  })
  await def.execute({ force: true }, { agent: src })
  assert.equal(fake.calls.modelSaves.length, 2, '钉一次、手动切一次')
  assert.equal(fake.calls.modelSaves[1].model, 'deepseek-pro', '手动的值不被还原盖回去')
  const events = fs.readFileSync(path.join(fake.home, 'storages', 'dsh-torch', 'events.jsonl'), 'utf8')
  assert.match(events, /model-restore-skip/)
})

test('路人房间：forcePermission 不越界，继承源会话的权限', async () => {
  const { calls } = await load(
    { dryRun: false, settleMs: 5, roomRoot: '/workspace/demo', forcePermission: 'danger-full-access' },
    { pressure: 600_000, permission: 'workspace-write' },
  )
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await def.execute({ force: true }, { agent: fakeAgent('session-out', '/elsewhere/proj') })
  assert.equal(calls.permissions.length, 1)
  assert.equal(calls.permissions[0][1], 'workspace-write', '路人不该被拉成 danger-full-access')
})

test('接班预设：配置里钉了就用它，不钉就沿用源会话', async () => {
  const picked = await load({ dryRun: false, settleMs: 5, preset: 'code' }, { pressure: 600_000 })
  const defA = picked.calls.defs.find((d) => d.name === 'handoff_now')
  await defA.execute({ force: true }, { agent: fakeAgent('session-old') })
  const createA = picked.calls.schedule.find((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(createA.req.target.create.agentPreset, 'code', '钉了 code 就该用它')

  const inherited = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const defB = inherited.calls.defs.find((d) => d.name === 'handoff_now')
  await defB.execute({ force: true }, { agent: fakeAgent('session-old') })
  const createB = inherited.calls.schedule.find((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(createB.req.target.create.agentPreset, 'cordis', '不钉就沿用源会话的预设')
})

test('接班预设：本次调用的 preset 只影响这一棒', async () => {
  // 插件配置留空（全机器默认），这一棒显式指定 code —— 别的链不该被牵连。
  const { calls } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await def.execute({ force: true, preset: 'code' }, { agent: fakeAgent('session-old') })
  const create = calls.schedule.find((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(create.req.target.create.agentPreset, 'code', '这一棒用调用方给的预设')

  // 不带 preset 的下一棒：回到源会话
  const second = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000 })
  const def2 = second.calls.defs.find((d) => d.name === 'handoff_now')
  await def2.execute({ force: true }, { agent: fakeAgent('session-old') })
  const create2 = second.calls.schedule.find((c) => c.op === 'create' && c.req?.target?.kind === 'new_once')
  assert.equal(create2.req.target.create.agentPreset, 'cordis')
})

test('交接改指：跳过一年以外的一次性任务，周期任务与近任务照搬（CAPA-008 / 1.8.0）', async () => {
  const far = new Date(Date.now() + 500 * 24 * 60 * 60 * 1000).toISOString()
  const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const items = [
    { id: 't-far', kind: 'at', scheduledAt: far, status: 'active', target: { kind: 'session', sessionId: 'session-old' } },
    { id: 't-rrule', kind: 'rrule', status: 'active', target: { kind: 'session', sessionId: 'session-old' } },
    { id: 't-soon', kind: 'at', scheduledAt: soon, status: 'active', target: { kind: 'session', sessionId: 'session-old' } },
    { id: 't-other', kind: 'at', scheduledAt: soon, status: 'active', target: { kind: 'session', sessionId: 'session-other' } },
    { id: 't-ended', kind: 'at', scheduledAt: soon, status: 'ended', target: { kind: 'session', sessionId: 'session-old' } },
  ]
  const { calls } = await load({ dryRun: false, settleMs: 5 }, { pressure: 600_000, scheduleItems: items })
  const def = calls.defs.find((d) => d.name === 'handoff_now')
  await def.execute({ force: true }, { agent: fakeAgent('session-old') })
  const moved = calls.schedule
    .filter((c) => c.op === 'edit' && c.req?.action === 'update' && c.req?.patch?.target?.sessionId === 'session-new')
    .map((c) => c.req.id)
    .sort()
  assert.deepEqual(moved, ['t-rrule', 't-soon'], '只搬会响的：rrule 与一年以内的 at；2200 年占位与别人的任务不动')
})

test('归档焦点接口：没有归档事件时返回空数组（1.8.0）', async () => {
  const ws = fakeWebServer()
  const { mod } = await load({}, { pressure: 1000, webServer: ws })
  const route = ws.routes[0]
  const res = { code: null, body: '', writeHead(c) { this.code = c }, end(t) { this.body = t } }
  await route.handler({ method: 'GET', url: '/api/dsh-torch/focus', async *[Symbol.asyncIterator]() {} }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.deepEqual(body.items, [])
  assert.ok(mod)
})
