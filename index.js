// dsh-torch —— 到线就交接：50% 提醒收尾，55% 写文档、起下一棒、拷权限、归档旧会话
// （百分比按物理窗口算，可在面板按链覆盖；1.5.0 起第三方默认不开自动起棒）。
//
// 为什么是插件：会话开头的规则文件看不见上下文压力；而且旧会话不能归档自己。
// 分工：插件管「什么时候、带什么参数」，启动流程管「起来的是不是那个角色」。
//
// 接线：
//   * 监听 agent/turn-stopping（每轮收尾）读 tokenMeter 的 contextPressure；
//   * 50% → 往本会话投一条提醒（同一个会话只投一次）；
//   * 55% → 写交接文档 → schedule 起 new_once（显式带 agentPreset）→ 等新会话现身
//            → permissionPresets.set(新, current(旧)) → 归档旧会话 → 记 events.jsonl；
//   * 对外一个工具 handoff_status，能看配置、最近事件、每个会话的档位。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import {
  DEFAULTS,
  judgePressure,
  buildHandoffDoc,
  buildSuccessorPrompt,
  planSteps,
  renderSubagentNotice,
} from './lib/decide.js'
import { inspectExistingTool } from './lib/tool-gate.js'
import { buildChains, positionInChain, relinkHandoff } from './lib/chains.js'
import { bucketFor, docDirFor } from './lib/rooms.js'
// 1.12.0：链接留存 + 工具使用统计——都是交接那一刻从消息历史里脚本采集，源会话零额外 token。
import { extractLinks, countToolCalls } from './lib/links.js'
// 1.7.0（CAPA-006）：coupling 生命周期判定——重载不是卸载
import { COUPLE_DEFAULTS, decideRestore, lineLabel, newInstanceId, normalizeLevel } from './lib/couple.js'
import { StateStore } from './lib/state.js'
import { classifyScheduleRunResult, isScheduleOnlyRefusal, isSubagentRefusal } from './lib/host-contract.js'
import { successorWorkspacePlacement } from './lib/workspace-compat.js'
// 1.15.3（CAPA-016）：工具返回值先洗成宿主「无损 JSON」校验认的纯 JSON 值。
import { toJsonSafe } from './lib/json-safe.js'

// 状态栏那个「handoff xx%」：把一个投影（wire.view）送到浏览器，客户端直接读，不自己折事件。
// 口径：只认 provider 在 assistant/message 里报的 usage.inputTokens（= 上一次请求的 prompt 大小），
// 和 turn-stopping 时 tokenMeter 量的是同一来源，差别只在两次请求之间的新增内容。
async function registerPressureProjection(ctx, cfg, log, read) {
  // 1.9.0 / H-11：read(sessionId) 只返回**这个会话自己**的校准值。
  // 以前三个全局缓存会拿「机器上最后跑过的会话」的窗口/阈值来算别人的角标。
  const now = (sessionId) => {
    try {
      const got = typeof read === 'function' ? read(String(sessionId || '')) : null
      return got && typeof got === 'object' ? got : {}
    } catch {
      return {}
    }
  }
  let svc = null
  try {
    svc = ctx.get?.('sessionProjections') ?? null
  } catch {
    svc = null
  }
  if (!svc || typeof svc.register !== 'function') {
    log('没有 sessionProjections 服务，状态栏百分比跳过')
    return null
  }
  const { z } = await import('zod')
  const stateSchema = z.object({
    tokens: z.number().int().nonnegative(),
    sessionId: z.string().optional(),
    window: z.number().positive().optional(),
  })
  const viewSchema = z.object({
    tokens: z.number(),
    pct: z.number(),
    level: z.enum(['ok', 'warn', 'hard']),
    sessionId: z.string(),
  })
  const handle = await svc.register({
    key: 'handoff',
    // v1 只有 tokens、没有会话身份：不拿它给任何会话推断分母。版本升到 2 让宿主重折。
    stateVersion: 2,
    stateSchema,
    init: (header) => ({
      tokens: 0,
      sessionId: String(header?.id || header?.sessionId || header?.session?.id || ''),
    }),
    apply: (state, event) => {
      const data = event?.data || {}
      // 若宿主事件里带了本会话的窗口，就只记在这个会话自己的 state 上。
      const seenWindow = Number(
        data?.contextWindow ?? data?.contextPressure?.contextWindow ?? data?.usage?.contextWindow ?? 0,
      )
      let next = state
      if (Number.isFinite(seenWindow) && seenWindow > 0 && seenWindow !== state.window) {
        next = { ...next, window: seenWindow }
      }
      if (event?.type !== 'assistant/message') return next
      // DeepSeek 把命中缓存的那段记在 cacheReadTokens 里，inputTokens 只剩没命中的几个百；
      // 只读 inputTokens 会永远是 0%（2026-12-01 实测：input 207 / cacheRead 420,608）。
      const usage = data?.usage || {}
      const tokens =
        Number(usage.inputTokens || 0) +
        Number(usage.cacheReadTokens || 0) +
        Number(usage.cacheWriteTokens || 0)
      if (!(tokens > 0) || tokens === next.tokens) return next
      return { ...next, tokens }
    },
    wire: {
      summary: false,
      viewSchema,
      view: (state) => {
        const sid = String(state.sessionId || '')
        const cur = now(sid)
        const denom = Number(state.window) || Number(cur.window) || cfg.budget
        const raw = (state.tokens / denom) * 100
        const pct = Math.round((state.tokens / denom) * 1000) / 10
        const hard = Number(cur.hard) || cfg.hardPercent
        const warn = Number(cur.warn) || cfg.warnPercent
        // 与 L-05 同口径：档位吃未舍入比例，pct 只展示。
        const level = raw >= hard ? 'hard' : raw >= warn ? 'warn' : 'ok'
        return { tokens: state.tokens, pct, level, sessionId: sid }
      },
    },
  })
  log(`状态栏投影 handoff 已注册（v2 按会话；缺该校准时分母回退 ${cfg.budget}）`)
  return handle
}

export const name = 'dsh-handoff-torch'
// sessions 必须声明：起完接班要用 ctx.sessions.list() 做前后对比抓新会话 id。
// 漏了它 → `cannot get property "sessions" without inject`（真机实测）。
// webServer 也要声明：链路面板那条 HTTP 接口挂在它上面。0.3.0 第一次装上来时，
// 只在 apply 里 `ctx.get('webServer')` 拿了一次，拿到的是 undefined，
// 于是 /api/dsh-torch/chains 一路 404（真机复现）。
// 放进 inject 后，cordis 会等服务就位再激活本插件；没有 web 的 profile 里本插件保持不激活。
// 1.5.4：webServer 不再是硬依赖。没有 web 的 profile（如 headless）也能交接，
// 只是没有链路面板；面板挂载本来就是「等它出现再挂」的退避逻辑。
export const inject = ['tools', 'schedule', 'sessions']

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STORE_DIR = path.join(DSH_HOME, 'storages', 'dsh-torch')
const STATE_FILE = path.join(STORE_DIR, 'state.json')
const EVENTS_FILE = path.join(STORE_DIR, 'events.jsonl')
// 归档名单在 workspace 库的 global.archivedSessionIds 里，GUI 也是读它。
const WORKSPACE_FILE = path.join(DSH_HOME, 'storages', 'workspace.json')
// 每条链一句备注（说明这条链用来干什么）：插件自己的小账，不进 state。
const NOTES_FILE = path.join(STORE_DIR, 'notes.json')

// 0.4.0 改名（dsh-handoff → dsh-torch）：老目录里的 state / events / notes 搬一次，别把链路历史丢了。
const LEGACY_STORE_DIR = path.join(DSH_HOME, 'storages', 'dsh-handoff')
function migrateLegacyStore() {
  try {
    if (!fs.existsSync(LEGACY_STORE_DIR)) return 0
    fs.mkdirSync(STORE_DIR, { recursive: true })
    let moved = 0
    for (const file of ['state.json', 'events.jsonl', 'notes.json']) {
      const src = path.join(LEGACY_STORE_DIR, file)
      const dst = path.join(STORE_DIR, file)
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue
      fs.copyFileSync(src, dst)
      moved += 1
    }
    return moved
  } catch {
    return 0
  }
}
const MIGRATED_FILES = migrateLegacyStore()

const FAR_FUTURE = '2200-01-01T00:00:00.000Z'

function iso() {
  return new Date().toISOString()
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  return ''
}

export function apply(ctx, config = {}) {
  const cfg = {
    enabled: config.enabled !== false,
    budget: Number(config.budget) > 0 ? Number(config.budget) : DEFAULTS.budget,
    warnPercent: Number(config.warnPercent) > 0 ? Number(config.warnPercent) : DEFAULTS.warnPercent,
    hardPercent: Number(config.hardPercent) > 0 ? Number(config.hardPercent) : DEFAULTS.hardPercent,
    dryRun: config.dryRun === true,
    cooldownSeconds: Number(config.cooldownSeconds) >= 0 ? Number(config.cooldownSeconds) : 300,
    // 1.7.0（CAPA-006）：还原 peer 的 handoff 之前等多久再判「重载还是卸载」。
    // 默认 5000——NAS 实测「旧 cleanup → 新实例写 marker」的最坏间隔 2.6s，2000 会抢跑。
    restoreGraceMs: Number(config.restoreGraceMs) > 0 ? Number(config.restoreGraceMs) : COUPLE_DEFAULTS.restoreGraceMs,
    handoffDir: String(config.handoffDir || '').trim(),
    // 强制权限：接班会话一律用这个 preset（空 = 跟旧会话走）。
    // 为什么需要：新会话由 schedule 拉起，第一轮可能在我们拷权限之前就跑起来了，
    // 加上 profile 默认可能是 workspace-write + ask，没人盯着会卡在审批上。
    forcePermission: String(config.forcePermission || '').trim(),
    // 1.5.0：默认不自动起棒。自动接班会花钱、会新建会话，
    // 第三方装完不该在没同意的情况下发生；要用就在 profile 里显式写 autoStart: true。
    autoStart: config.autoStart === true,
    // 1.2.1：接班棒用哪个预设（空 = 沿用源会话）。
    // 为什么要能强制：源会话跑的是 cordis，接力后还是 cordis；想让它从某一棒起换成精简预设，
    // 只能在这里钉。
    preset: String(config.preset || '').trim(),
    // 1.12.0：链接留存与工具使用统计。都默认开——采集是纯脚本、零模型 token；
    // 嫌文档长可以 collectLinks:false / toolUsage:false 关掉。
    collectLinks: config.collectLinks !== false,
    linksMax: Number(config.linksMax) > 0 ? Number(config.linksMax) : 20,
    toolUsage: config.toolUsage !== false,
    // 1.2.0：交接棒要起在哪个模型上（固定钉；空 = 不钉）。
    // 为什么需要：模型选择是**全局默认**，谁在顶栏切过一次，之后起的会话都跟着走——
    // 「DSH 维护」那条链就因为这样两次起在了千问上。schedule 的 create 只认 cwd/agentPreset，
    // 没有模型字段，所以只能借「全局默认」这一道闸：起棒前改成目标值，起完立刻还原。
    model: String(config.model || '').trim(),
    modelProvider: String(config.modelProvider || '').trim(),
    reasoningEffort: String(config.reasoningEffort || '').trim(),
    // 1.6.1：没固定钉的时候，默认**继承源会话此刻的模型**。
    // 为什么：固定钉是全机器的，一条链钉 qwen4，另一条链（deepseek-flash）交接时也会被换成 qwen4。
    // 继承读的是源会话自己的 modelSelection（pending → 最近请求 → 建会话 options），
    // 每条链照自己的模型换代，不用为每条链改配置。inheritModel:false 才退回「跟当时的全局默认」。
    inheritModel: config.inheritModel !== false,
    // 1.9.0 / H-12：只借全局默认时，最多为等一个明确的后继 id 按着模型闸多久；到点必须还原。
    modelPinMaxMs: Number(config.modelPinMaxMs) > 0 ? Number(config.modelPinMaxMs) : 30_000,
    // model-pin.json 里 owner 的租约；活进程可在周期巡检里续，过期才允许别的实例接管恢复。
    modelPinLeaseMs: Number(config.modelPinLeaseMs) > 0 ? Number(config.modelPinLeaseMs) : 60_000,
    // 会话登记表是可选的：不配就不在 prompt 里提这一句。
    registryPath: String(config.registryPath || ''),
    // 接班时「先读什么」由每个项目自己说（空 = 通用说法）。
    readHint: String(config.readHint || ''),
    // 到提醒线时给模型的那句“怎么写交接”，也由配置给（空 = 只说写交接）。
    handoffHint: String(config.handoffHint || ''),
    // 1.0.1：旧会话不再在交接那一刻被归档。先记一笔「待归档」，等它这一轮说完、
    // 状态转 idle 再动手——否则模型还在写着收尾的话，就被 stopActivity 掐断。
    settleMs: Number(config.settleMs) >= 0 ? Number(config.settleMs) : 1500,
    // 答应当这一轮结束后归档，但这轮迟迟不结束（崩了 / 卡住）时的兜底期限。
    pendingTtlMs: Number(config.pendingTtlMs) > 0 ? Number(config.pendingTtlMs) : 10 * 60 * 1000,
    // 房间归属（1.1.0）：房主协议只对住在这间屋子里的会话生效。
    // 别的房间的会话走「路人方案」——文档落它自己的 .dsh/handoff，不带房主的 readHint / 登记表。
    roomRoot: String(config.roomRoot || '').trim(),
    // 更细的多房间覆盖：{ match, handoffDir?, readHint?, registryPath?, handoffHint? }，最长前缀优先。
    workspaceRules: Array.isArray(config.workspaceRules) ? config.workspaceRules : [],
    // 撞棒闸（1.1.0）：手工交接目录（相对 roomRoot 或绝对路径）。模型刚往这些目录写过东西，
    // 就说明这台机器上已经有人在做交接了——`handoff_now` 要 `force: true` 才肯再来一棒。
    manualHandoffDirs: Array.isArray(config.manualHandoffDirs) ? config.manualHandoffDirs : [],
    collisionWindowMinutes: Number(config.collisionWindowMinutes) > 0 ? Number(config.collisionWindowMinutes) : 15,
    // 1.5.2：数据生命周期。events 只留最近 N 行（默认 2000）；
    // 交接文档保留天数默认 0 = 不清（只清默认 handoffs 目录，自定义目录不动）。
    eventsMaxLines: Number(config.eventsMaxLines) > 0 ? Number(config.eventsMaxLines) : 2000,
    handoffRetentionDays: Number(config.handoffRetentionDays) > 0 ? Number(config.handoffRetentionDays) : 0,
    // 1.5.6：state 只留最近 N 条链（在役链永远保留）；0 = 不裁。
    maxChains: Number(config.maxChains) >= 0 ? Number(config.maxChains) : 200,
    // 1.5.7：子代理 / 侧会话默认不参与交接——给跑到硬线的 delegated child 起接班、
    // 再把 child 归档，等于把委派掐在半路。确实要管就显式打开。
    handoffSubagents: config.handoffSubagents === true,
  }

  // 1.5.4：enabled:false 就是「整个插件不在」——不注册工具、不挂面板、不碰 dsh-peer。
  // 以前只在 turn-stopping 里判一下，结果「关掉的插件」还开着 HTTP 面和模型工具，
  // 还顺手把 peer 的交接关了，机器上反而没人接棒。
  if (!cfg.enabled) {
    try {
      console.log('[dsh-torch] 配置 enabled:false：不注册工具 / 面板 / peer 联动')
    } catch {
      /* ignore */
    }
    return
  }

  const log = (...a) => {
    try {
      ;(ctx.logger?.info ?? console.log)('[dsh-torch]', ...a)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
  const warn = (...a) => {
    try {
      ;(ctx.logger?.warn ?? console.warn)('[dsh-torch]', ...a)
    } catch {
      /* ignore */
    }
  }

  if (MIGRATED_FILES) log(`改名搬家：从 storages/dsh-handoff 搬了 ${MIGRATED_FILES} 个文件过来`)

  // 1.9.0 / H-01：状态只有一个写口。所有写都走 StateStore.update(mutator)：
  // 先拿租约锁，锁内重读盘、改新鲜 draft、rev+1、已验证原子写。state 只是最近一次提交的只读缓存，
  // 任何地方都不许直接改 state/row 后指望它落盘。
  const STATE_INSTANCE_ID = newInstanceId()
  const stateStore = new StateStore({
    file: STATE_FILE,
    instanceId: STATE_INSTANCE_ID,
    onWarn: (message) => warn(message),
  })
  // H-12：模型钉的独立 WAL/租约锁（不塞进 state 的大事务里，避免跨 await 持状态锁）。
  // StateStore 只用来给它提供同一套「锁内重读→CAS→原子写」；文件里多出的 sessions/rev 是事务壳字段。
  const modelJournal = new StateStore({
    file: path.join(STORE_DIR, 'model-pin.json'),
    instanceId: STATE_INSTANCE_ID,
    onWarn: (message) => warn(message),
  })
  try {
    modelJournal.load()
  } catch (err) {
    warn('读 model-pin.json 失败，模型闸按无日志启动：' + err.message)
  }
  let state = stateStore.load()
  // 旧配置的集合字段只在内存里补齐，下一次事务会在新鲜 draft 上再确保（不为了填空题多写一次盘）。
  if (!state.sessions) state.sessions = {}
  if (!state.chainSettings) state.chainSettings = {}
  if (!state.pendingArchives) state.pendingArchives = {}
  if (!state.spawned) state.spawned = {}
  if (!state.handoffOps) state.handoffOps = {}

  function commit(mutator, { strict = false } = {}) {
    const result = stateStore.update(mutator, { strict })
    // flush 可能已提交了前面的补丁但总体返回 false；committed 以 store 为准，不只看 result.ok。
    state = stateStore.getSnapshot()
    return result
  }
  function flushState() {
    const result = stateStore.flush()
    state = stateStore.getSnapshot()
    return result
  }
  function stateHealth() {
    return stateStore.health()
  }
  // 1.9.0 / H-11：窗口与阈值校准按会话自己存。
  // 旧版三个「机器上最后一次看到的值」会让 A 会话的 1M 窗口算到 B 会话的 128k 头上。
  const sessionCal = new Map()
  function rememberSessionCal(sessionId, windowTokens, warnPercent, hardPercent, chainId) {
    const id = String(sessionId || '')
    if (!id) return
    const prev = sessionCal.get(id) || {}
    if (sessionCal.has(id)) sessionCal.delete(id)
    sessionCal.set(id, {
      window: Number(windowTokens) > 0 ? Number(windowTokens) : Number(prev.window) || 0,
      warnPercent: Number.isFinite(Number(warnPercent)) ? Number(warnPercent) : Number(prev.warnPercent),
      hardPercent: Number.isFinite(Number(hardPercent)) ? Number(hardPercent) : Number(prev.hardPercent),
      chainId: String(chainId || prev.chainId || id),
      at: Date.now(),
    })
    while (sessionCal.size > 200) sessionCal.delete(sessionCal.keys().next().value)
  }
  function calibrationFor(sessionId) {
    const id = String(sessionId || '')
    const c = sessionCal.get(id)
    const d = defaultsNow()
    return {
      sessionId: id,
      window: Number(c?.window) || windowOf(id) || cfg.budget,
      warn: Number.isFinite(Number(c?.warnPercent)) ? Number(c.warnPercent) : d.warnPercent,
      hard: Number.isFinite(Number(c?.hardPercent)) ? Number(c.hardPercent) : d.hardPercent,
      chainId: c?.chainId || '',
    }
  }
  const recent = []
  // 1.9.0 / F-01：单调序号给客户端当游标；/focus-trace 只放内存，仅验收排错，不落盘、不是常态接口。
  let focusSeq = 0
  const focusTrace = []
  // 最近一次看到的 agent 状态（agent/status 事件喂）：idle / running。
  // 拿它判断「旧会话这一轮说完了没有」；没记录过时再看它还在不在活列表里。
  const agentStatus = new Map()

  /**
   * 1.9.0 / H-03 的底层：同目录随机临时名、wx 独占创建、fsync、rename、回读校验。
   * 不再用可预测的 `<file>.tmp-<pid>`；mode 0o600 在 POSIX 生效，Windows 不以它冒充 ACL。
   */
  function writeTextAtomic(file, text, { syncDir = true } = {}) {
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(12).toString('hex')}`
    const buf = Buffer.from(String(text), 'utf8')
    let fd
    let renamed = false
    try {
      fd = fs.openSync(tmp, 'wx', 0o600)
      let offset = 0
      while (offset < buf.length) offset += fs.writeSync(fd, buf, offset, buf.length - offset)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(tmp, file)
      renamed = true
      if (syncDir && process.platform !== 'win32') {
        try {
          const dfd = fs.openSync(path.dirname(file), 'r')
          try {
            fs.fsyncSync(dfd)
          } finally {
            fs.closeSync(dfd)
          }
        } catch {
          /* 目录 fsync 尽力 */
        }
      }
      const back = fs.readFileSync(file)
      if (!back.equals(buf)) throw new Error(`回读校验失败：${file} 写入内容与磁盘不一致`)
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      if (!renamed) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          /* ignore */
        }
      }
    }
  }

  function writeJsonAtomic(file, value) {
    writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n')
  }

  // ---------------------------------------------------------------- H-12 模型闸 WAL
  function sameSelection(a, b) {
    if (!a || !b) return false
    return (
      String(a.provider || '') === String(b.provider || '') &&
      String(a.model || '') === String(b.model || '') &&
      String(a.reasoningEffort || '') === String(b.reasoningEffort || '')
    )
  }

  function modelGateStatus() {
    try {
      modelJournal.load()
      const g = modelJournal.getSnapshot()?.gate
      if (!g) return null
      // 1.15.3（CAPA-016）：from/to 的每个字段都兜底成 null——gate 是旧版/别处写的时，
      // prev/next 可能缺字段（undefined），直接交出去会被宿主的无损 JSON 校验整笔拒收。
      const ownerPid = Number(g.owner?.pid)
      const expiresAt = Number(g.owner?.expiresAt)
      return {
        phase: String(g.phase || ''),
        sessionId: String(g.sessionId || ''),
        ownerPid: Number.isFinite(ownerPid) ? ownerPid : 0,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
        from: g.prev ? { provider: g.prev.provider ?? null, model: g.prev.model ?? null } : null,
        to: g.next ? { provider: g.next.provider ?? null, model: g.next.model ?? null } : null,
        orphanedAt: g.orphanedAt ?? null,
        error: g.error ?? null,
      }
    } catch {
      return null
    }
  }

  function clearModelGate(token) {
    try {
      modelJournal.update((d) => {
        if (d.gate?.token === token) delete d.gate
      }, { strict: true })
      return true
    } catch {
      return false
    }
  }

  async function acquireModelPin(sessionId, modelWanted) {
    if (!modelWanted) return { ok: true, pin: null }
    if (!modelJournal.getSnapshot().gate) {
      // 每次拿闸前重读盘，别让别的进程刚写的 gate 被本地缓存遮住。
      try {
        modelJournal.load()
      } catch (err) {
        warn('读 model-pin.json 失败：' + err.message)
      }
    }
    const dm = ctx.get?.('agentDefaultModel')
    if (!dm || typeof dm.currentSelection !== 'function' || typeof dm.saveSelection !== 'function') {
      warn('配了交接模型，但拿不到 agentDefaultModel —— 这一棒按当时的默认值起')
      return { ok: true, pin: null }
    }
    let prev
    try {
      prev = dm.currentSelection()
    } catch (err) {
      warn('读全局默认模型失败，这一棒不钉：' + err.message)
      return { ok: true, pin: null }
    }
    let next
    if (modelWanted.mode === 'inherit') {
      next = { provider: modelWanted.provider, model: modelWanted.model }
      if (modelWanted.reasoningEffort) next.reasoningEffort = modelWanted.reasoningEffort
    } else {
      next = { ...prev }
      if (modelWanted.model) next.model = modelWanted.model
      if (modelWanted.provider) next.provider = modelWanted.provider
      if (modelWanted.reasoningEffort) next.reasoningEffort = modelWanted.reasoningEffort
    }
    if (sameSelection(prev, next)) {
      event({ kind: 'model-skip', sessionId, mode: modelWanted.mode, selection: { ...prev } })
      return { ok: true, pin: null }
    }
    const token = randomBytes(16).toString('hex')
    const now = Date.now()
    let blockedBy = ''
    const claimed = modelJournal.update((d) => {
      const cur = d.gate
      if (cur?.phase === 'orphaned') {
        blockedBy = 'orphaned'
        throw new Error('MODEL_PIN_ORPHANED')
      }
      if (cur?.owner && Number(cur.owner.expiresAt) > now) {
        blockedBy = 'busy'
        throw new Error('MODEL_PIN_BUSY')
      }
      // 先落意图，再碰全局默认；这一刻起就算进程被杀，下个实例也能从日志恢复。
      // 1.15.3（CAPA-016）：落 state 的 prev/next 也先洗一遍——saveSelection 读回来的对象里若带
      // undefined 属性（例如省掉的 reasoningEffort），写盘时 JSON.stringify 会悄悄丢掉，但内存里
      // 的 gate 带着它，handoff_status 一交出去就炸；这里从源头不赋 undefined。
      const safePrev = toJsonSafe(prev) ?? null
      const safeNext = toJsonSafe(next) ?? null
      d.gate = {
        token,
        owner: { pid: process.pid, host: os.hostname(), instanceId: STATE_INSTANCE_ID, acquiredAt: now, expiresAt: now + cfg.modelPinLeaseMs },
        phase: 'intent',
        prev: safePrev,
        next: safeNext,
        sessionId,
        at: iso(),
        updatedAt: iso(),
        error: null,
      }
    }, { strict: true })
    if (!claimed.ok) {
      const code = blockedBy === 'orphaned' ? 'model-pin-orphaned' : blockedBy === 'busy' ? 'model-pin-busy' : 'model-pin-journal-failed'
      event({ kind: code, sessionId })
      return { ok: false, code, error: claimed.error || code }
    }
    try {
      await dm.saveSelection(next)
    } catch (err) {
      clearModelGate(token)
      event({ kind: 'error', where: 'model-pin', sessionId, message: String(err.message || err) })
      warn('钉交接模型失败（这一棒按默认值起）：' + err.message)
      return { ok: true, pin: null }
    }
    modelJournal.update((d) => {
      if (d.gate?.token !== token) return
      d.gate.phase = 'pinned'
      d.gate.updatedAt = iso()
      d.gate.owner.expiresAt = Date.now() + cfg.modelPinLeaseMs
    }, { strict: true })
    event({ kind: 'model-pin', sessionId, from: prev, to: next, mode: modelWanted.mode })
    return { ok: true, pin: { token, prev, next, dm } }
  }

  async function restoreModelPinOnce(pin, attempt = 1) {
    const { token, prev, next, dm } = pin
    let current
    try {
      current = dm.currentSelection()
    } catch (err) {
      current = null
    }
    if (!sameSelection(current, next)) {
      event({ kind: 'model-restore-skip', sessionId: pin.sessionId, pinned: next, current })
      warn('起棒期间全局默认被改过，不覆盖：默认留在 ' + JSON.stringify(current))
      clearModelGate(token)
      return { ok: true, skipped: true }
    }
    try {
      await dm.saveSelection(prev)
      const back = dm.currentSelection?.()
      if (back && !sameSelection(back, prev)) throw new Error('回读的默认值与要还原的 prev 不一致')
      event({ kind: attempt > 1 ? 'model-restore-recovered' : 'model-restore', sessionId: pin.sessionId, to: prev, ...(attempt > 1 ? { recovered: true } : {}) })
      clearModelGate(token)
      return { ok: true }
    } catch (err) {
      try {
        modelJournal.update((d) => {
          if (d.gate?.token !== token) return
          d.gate.phase = 'restore-pending'
          d.gate.error = String(err.message || err)
          d.gate.updatedAt = iso()
          d.gate.owner.expiresAt = Date.now() + cfg.modelPinLeaseMs
        }, { strict: true })
      } catch {
        /* gate 留在日志里，下个恢复周期还会看见 */
      }
      event({ kind: 'error', where: 'model-restore', sessionId: pin.sessionId, attempt, message: String(err.message || err) })
      warn(`还原默认模型失败（第 ${attempt} 次），留 restore-pending：` + err.message)
      return { ok: false, error: String(err.message || err) }
    }
  }

  async function releaseModelPin(pin) {
    if (!pin) return { ok: true, skipped: true }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const got = await restoreModelPinOnce(pin, attempt)
      if (got.ok) return got
      if (attempt < 3) await sleep(100 * attempt)
    }
    return { ok: false }
  }

  /** 启动/周期恢复：只有租约过期（或 owner 已死）才接管，绝不抢一个活着的锁。 */
  async function recoverModelGate() {
    let disk
    try {
      disk = modelJournal.load()
    } catch (err) {
      warn('读 model-pin.json 恢复失败：' + err.message)
      return { ok: false }
    }
    const g = disk?.gate
    if (!g?.token) return { ok: true, idle: true }
    const now = Date.now()
    if (Number(g.owner?.expiresAt) > now && g.phase !== 'orphaned') {
      // 活 owner 的 pinned/restore-pending 由它自己负责；恢复周期不抢。
      return { ok: true, ownerAlive: true }
    }
    if (g.phase === 'orphaned') return { ok: true, orphaned: true }
    const dm = ctx.get?.('agentDefaultModel')
    if (!dm || typeof dm.currentSelection !== 'function' || typeof dm.saveSelection !== 'function') {
      warn('模型闸恢复：拿不到 agentDefaultModel，保留日志等有服务的实例')
      return { ok: false, code: 'no-model-service' }
    }
    const recToken = randomBytes(16).toString('hex')
    let won = false
    const claimed = modelJournal.update((d) => {
      const cur = d.gate
      if (!cur || cur.token !== g.token) throw new Error('GATE_CHANGED')
      if (Number(cur.owner?.expiresAt) > now) throw new Error('GATE_ALIVE')
      d.gate.token = recToken
      d.gate.owner = { pid: process.pid, host: os.hostname(), instanceId: STATE_INSTANCE_ID, acquiredAt: now, expiresAt: now + cfg.modelPinLeaseMs }
      d.gate.phase = 'recovering'
      d.gate.updatedAt = iso()
      won = true
    }, { strict: true })
    if (!claimed.ok || !won) return { ok: false, code: claimed.code || 'NOT_CLAIMED' }
    let current
    try {
      current = dm.currentSelection()
    } catch (err) {
      current = null
    }
    if (sameSelection(current, g.next)) {
      void restoreModelPinOnce({ token: recToken, prev: g.prev, next: g.next, dm, sessionId: g.sessionId }, 2)
      return { ok: true, action: 'restoring' }
    }
    if (sameSelection(current, g.prev)) {
      clearModelGate(recToken)
      event({ kind: 'model-restore-abandoned', sessionId: g.sessionId, reason: '当前已是 prev，钉住未生效或已还原' })
      return { ok: true, action: 'abandoned' }
    }
    modelJournal.update((d) => {
      if (d.gate?.token !== recToken) return
      d.gate.phase = 'orphaned'
      d.gate.orphanedAt = iso()
      d.gate.current = toJsonSafe(current) ?? null
      d.gate.error = '当前默认是第三方值，恢复不覆盖'
    }, { strict: true })
    event({ kind: 'model-restore-orphaned', sessionId: g.sessionId, current })
    warn(`模型闸恢复：当前默认既不是钉值也不是原值，保留用户值并标 orphaned`)
    return { ok: true, action: 'orphaned' }
  }

  // 面板接口的键来自请求体：别让 "__proto__" / "constructor" 这类键钻进 state 或 notes。
  const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
  function safeKey(raw) {
    const s = String(raw || '').trim()
    if (!s || s.length > 64 || UNSAFE_KEYS.has(s)) return ''
    return /^[A-Za-z0-9_-]+$/.test(s) ? s : ''
  }

  // 1.4.0：全局默认阈值可以「设为默认」写进 state —— 不重启、不改 profile 就能调。
  // cfg 里的值只是出厂底线；面板写过的以 state 为准（改坏了删掉 globalDefaults 就回来）。
  function defaultsNow() {
    const g = state.globalDefaults
    const w = Number(g?.warnPercent)
    const h = Number(g?.hardPercent)
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h <= 99 && h > w) {
      return { warnPercent: w, hardPercent: h }
    }
    return { warnPercent: cfg.warnPercent, hardPercent: cfg.hardPercent }
  }

  function event(row) {
    focusSeq += 1
    const rec = { at: iso(), ...row, seq: focusSeq }
    recent.push(rec)
    while (recent.length > 20) recent.shift()
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      fs.appendFileSync(EVENTS_FILE, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 })
      // 1.5.4：轮转不能只在启动时做——常驻几周的进程里 append 会把上限撑穿。
      try {
        if (fs.statSync(EVENTS_FILE).size > 2 * 1024 * 1024) rotateEvents()
      } catch {
        /* 统计失败不影响写事件 */
      }
    } catch (err) {
      warn('事件写不进去：' + err.message)
    }
    return rec
  }

  /** 1.5.2：events.jsonl 只留最近 N 行；超过 2MB 才动手，平时不碰。 */
  function rotateEvents() {
    try {
      if (!fs.existsSync(EVENTS_FILE)) return
      if (fs.statSync(EVENTS_FILE).size < 2 * 1024 * 1024) return
      const lines = fs.readFileSync(EVENTS_FILE, 'utf8').split('\n').filter(Boolean)
      if (lines.length <= cfg.eventsMaxLines) return
      writeTextAtomic(EVENTS_FILE, lines.slice(-cfg.eventsMaxLines).join('\n') + '\n')
    } catch (err) {
      warn('events 轮转失败：' + err.message)
    }
  }

  /** 1.5.2：可选清理默认 handoffs 目录里的旧文档（默认关闭）。 */
  function pruneHandoffs() {
    if (!(cfg.handoffRetentionDays > 0)) return
    const dir = path.join(STORE_DIR, 'handoffs')
    try {
      const cutoff = Date.now() - cfg.handoffRetentionDays * 86400_000
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.md')) continue
        const p = path.join(dir, name)
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p)
      }
    } catch {
      /* 目录不存在 / 没权限：清不了就算了 */
    }
  }

  /**
   * 1.5.4：handoff_wait 读文档前先确认它在「我们自己会写的位置」。
   * `docPath` 来自 state.json，拷来的/改过的 state 不该能让模型工具读任意本地文件。
   */
  function docRoots() {
    const roots = [path.join(STORE_DIR, 'handoffs')]
    if (cfg.handoffDir) roots.push(cfg.handoffDir)
    for (const rule of cfg.workspaceRules || []) if (rule?.handoffDir) roots.push(rule.handoffDir)
    return roots.filter(Boolean).map((p) => path.resolve(String(p)))
  }

  function safeDocPath(raw) {
    const abs = path.resolve(String(raw || ''))
    if (!abs.endsWith('.md')) return ''
    const inside = docRoots().some((root) => abs === root || abs.startsWith(root + path.sep))
    if (inside) return abs
    // 路人房间的文档落 `<cwd>/.dsh/handoff/`：形状对之外，还要看头几百字节是不是我们写的格式，
    // 免得被改过的 state 借这个口子读任意 .md。
    const shape = /[\\/]\.dsh[\\/]handoff[\\/]/.test(abs)
    if (!shape) return ''
    try {
      const fd = fs.openSync(abs, 'r')
      try {
        const buf = Buffer.alloc(400)
        const n = fs.readSync(fd, buf, 0, 400, 0)
        return /接力交接|交接文档/.test(buf.subarray(0, n).toString('utf8')) ? abs : ''
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return ''
    }
  }

  // 1.5.2：启动时做一次数据收缩（events 只留最近 N 行；文档清理默认关闭）。
  rotateEvents()
  pruneHandoffs()

  /**
   * 1.5.6：state 无界增长。只保留最近 maxChains 条链（在役链必留），
   * 更老的已归档链从 state 里移除——交接文档还在盘上，链路史以 state 为准
   * （删了就是删了，所以默认上限给得比较宽：200 条）。
   */
  function pruneState() {
    const cap = cfg.maxChains
    if (!(cap > 0)) return
    let built
    try {
      built = buildChains(state.sessions || {}, metaOfSession, { archived: archivedSessionIds() })
    } catch {
      return
    }
    const active = built.chains.filter((c) => !c.archivedAll)
    const archived = built.chains.filter((c) => c.archivedAll)
    const keepChains = [...active, ...archived.slice(0, Math.max(0, cap - active.length))]
    const keep = new Set()
    for (const c of keepChains) for (const n of c.nodes) keep.add(n.sessionId)
    // 兜底：没归档的会话、任何交接目标、欠着归档的会话都不删——
    // 链视图只认「有边」的会话，但 relink / 待归档 / 还没收尾的接班可能暂时没有边。
    const archivedSet = archivedSessionIds()
    for (const [id, row] of Object.entries(state.sessions || {})) {
      if (!archivedSet.has(id)) keep.add(id)
      if (state.pendingArchives?.[id]) keep.add(id)
    }
    // 保留链上还有出边的会话所指的那一棒（避免留下半条边）。
    for (const id of [...keep]) {
      const to = state.sessions?.[id]?.handoff?.to
      if (to) keep.add(String(to))
    }
    const removedIds = Object.keys(state.sessions).filter((id) => !keep.has(id))
    const removedTitles = Object.keys(state.titles || {}).filter((id) => !keep.has(id))
    const removedSettings = Object.keys(state.chainSettings || {}).filter((id) => !keep.has(id))
    const removedToolUsage = Object.keys(state.chainToolUsage || {}).filter((id) => !keep.has(id))
    if (removedIds.length || removedTitles.length || removedSettings.length || removedToolUsage.length) {
      const saved = commit((d) => {
        if (!d.sessions) d.sessions = {}
        for (const id of removedIds) {
          delete d.sessions[id]
          if (d.pendingArchives) delete d.pendingArchives[id]
        }
        for (const id of removedTitles) if (d.titles) delete d.titles[id]
        for (const id of removedSettings) if (d.chainSettings) delete d.chainSettings[id]
        for (const id of removedToolUsage) if (d.chainToolUsage) delete d.chainToolUsage[id]
      })
      if (removedIds.length && saved.ok) {
        log(`state 裁剪：移除 ${removedIds.length} 个旧会话（保留最近 ${cap} 条链）：${removedIds.join(', ')}`)
      } else if (removedIds.length) {
        warn(`state 裁剪暂未落盘（${saved.code}），已进补丁队列：将移除 ${removedIds.length} 个旧会话`)
      }
    }
  }

  // ---------------------------------------------------------------- 与 dsh-peer 的耦合
  // peer 自己也有一整套「到线换棒 + 改钉」，两套同开会各起一个接班、各写一份文档
  // （三种撞法见 `项目\会话交接\复盘-20261129.md` 第七节）。
  // 约定：**handoff 在就由 handoff 管**；peer 那边读 settings.json 的 `handoff` 字段决定干不干活。
  // 所以装进来时把它改成 `off`，卸载时再放回 `auto`——别让「关掉插件」变成「没人交接」。
  const PEER_SETTINGS = path.join(DSH_HOME, 'storages', 'dsh-peer', 'settings.json')
  const coupling = { peerPresent: false, peerHandoff: null, file: PEER_SETTINGS, error: null }
  let couplingTouched = false
  // 1.7.0（CAPA-006）：本实例 id 与宽限期。判据必须是 id——重载窗口只有几十毫秒，时间戳会撞。
  // 1.9.0 / H-09：与状态事务共用实例 id；peer 的原值落进 coupling.peer，不再只活在内存里。
  const COUPLE_INSTANCE_ID = STATE_INSTANCE_ID
  const restoreGraceMs = Number(cfg.restoreGraceMs) > 0
    ? Number(cfg.restoreGraceMs)
    : COUPLE_DEFAULTS.restoreGraceMs

  function peerToolPresent() {
    try {
      return Boolean(ctx.tools?.get?.('peer_inbox') || ctx.tools?.get?.('peer_send'))
    } catch {
      return false
    }
  }

  function readPeerSettings() {
    // 解析失败就别动它：这份文件里有 peer 的 peers 列表和 token，
    // 以前当成空对象覆盖会把他们整份抹掉。
    let read
    try {
      read = { ok: true, value: JSON.parse(fs.readFileSync(PEER_SETTINGS, 'utf8')) }
    } catch (err) {
      if (err?.code === 'ENOENT') read = { ok: true, value: {} }
      else read = { ok: false, value: null, error: err }
    }
    if (!read.ok) {
      coupling.error = 'dsh-peer/settings.json 解析失败，没敢改它'
      warn(coupling.error + '：' + (read.error?.message || read.error))
      return { ok: false, error: coupling.error }
    }
    let cur = read.value || {}
    if (typeof cur !== 'object' || Array.isArray(cur)) cur = {}
    return { ok: true, value: cur }
  }

  function writePeerSettingsRaw(value) {
    fs.mkdirSync(path.dirname(PEER_SETTINGS), { recursive: true })
    // peer 的 settings.json 里有它的 token：按 600 写，别让同机别人读到。
    writeJsonAtomic(PEER_SETTINGS, value)
  }

  /** 按落盘的 ownership 精确恢复：原来是什么写什么；原来没有这个键就删掉；绝不猜 auto。 */
  function restorePeerHandoff(ownership) {
    if (!ownership || ownership.wroteOff !== true) return { ok: false, skipped: true }
    const read = readPeerSettings()
    if (!read.ok) return { ok: false, error: read.error }
    const cur = read.value
    if (cur.handoff !== 'off') return { ok: true, changed: false, skipped: true, reason: '当前值已不是我们写的 off' }
    if (ownership.hadKey === false) delete cur.handoff
    else cur.handoff = ownership.original
    writePeerSettingsRaw(cur)
    return { ok: true, changed: true, restoredTo: ownership.hadKey === false ? null : ownership.original }
  }

  /**
   * 1.9.0 / H-09：把 peer 关到 off 之前先持久化「原来是什么」。
   * - 原本就是 off 且没有我们的 ownership → 不写、不认领、卸载不动；
   * - 有 ownership 且 peer 仍是 off（典型是 1.7.0 的重载）→ 承认旧所有权，不改原值；
   * - 否则先 strict 事务写 coupling.peer，再改 peer 文件；写失败不冒充成功。
   */
  function writePeerHandoff(value) {
    if (value !== 'off') return restorePeerHandoff(value)
    const read = readPeerSettings()
    if (!read.ok) return { ok: false, changed: false, error: read.error }
    const cur = read.value
    const existing = state.coupling?.peer
    if (cur.handoff === 'off' && existing?.wroteOff === true) {
      coupling.peerHandoff = 'off'
      return { ok: true, changed: false, owned: true, adopted: true, ownership: existing }
    }
    if (cur.handoff === 'off') {
      coupling.peerHandoff = 'off'
      return { ok: true, changed: false, owned: false }
    }
    const hadKey = Object.prototype.hasOwnProperty.call(cur, 'handoff')
    const ownership = {
      file: PEER_SETTINGS,
      key: 'handoff',
      hadKey,
      original: hadKey ? cur.handoff : null,
      wroteOff: true,
      ownerInstanceId: COUPLE_INSTANCE_ID,
      at: Date.now(),
    }
    const saved = commit((d) => {
      if (!d.coupling) d.coupling = {}
      d.coupling.peer = ownership
    }, { strict: true })
    if (!saved.ok) {
      coupling.error = '没记住 peer 的原值，不动它的设置：' + (saved.error || saved.code)
      return { ok: false, changed: false, error: coupling.error }
    }
    try {
      cur.handoff = 'off'
      writePeerSettingsRaw(cur)
      coupling.peerHandoff = 'off'
      return { ok: true, changed: true, owned: true, ownership }
    } catch (err) {
      // peer 文件没改成：把刚才的认领撤掉，别让卸载去还原一个从没改过的文件。
      commit((d) => {
        if (d.coupling?.peer?.ownerInstanceId === COUPLE_INSTANCE_ID) delete d.coupling.peer
      })
      coupling.error = String(err.message || err)
      return { ok: false, changed: false, error: coupling.error }
    }
  }

  function coupleWithPeer() {
    coupling.peerPresent = peerToolPresent()
    if (!coupling.peerPresent) {
      coupling.peerHandoff = null
      return false
    }
    try {
      const got = writePeerHandoff('off')
      if (!got.ok) {
        couplingTouched = false
        coupling.error = got.error || '关 peer 的交接失败'
        warn('关 peer 的交接失败：' + coupling.error)
        return true
      }
      coupling.peerHandoff = 'off'
      couplingTouched = got.owned === true
      if (got.changed) {
        event({ kind: 'peer-coupled', peerHandoff: 'off', file: PEER_SETTINGS, hadKey: got.ownership.hadKey })
        log('检测到 dsh-peer：已把它自己的交接关掉（settings.json 的 handoff = off）')
      }
    } catch (err) {
      couplingTouched = false
      coupling.error = String(err.message || err)
      warn('关 peer 的交接失败：' + coupling.error)
    }
    return true
  }

  /**
   * 1.7.0（CAPA-006）：启动即认领。
   * 上一个实例要是被「重载」拆掉的，它会留一笔 pendingRestore；这里立刻清掉并把本实例 id 写进 state。
   * 宽限期只是兜底——常见竞态在这一步就关掉了（问鲸 2026-12-13 复核第 3 条）。
   */
  function claimCoupling() {
    let pending = null
    const saved = commit((d) => {
      if (!d.coupling) d.coupling = {}
      pending = d.coupling.pendingRestore || null
      d.coupling.instanceId = COUPLE_INSTANCE_ID
      d.coupling.startedAt = Date.now()
      delete d.coupling.pendingRestore
    })
    if (saved.ok && pending) {
      event({
        kind: 'reload-claimed',
        phase: 'startup',
        instanceId: COUPLE_INSTANCE_ID,
        prevInstanceId: String(pending.instanceId || ''),
      })
    }
    return Boolean(pending)
  }

  /**
   * 1.7.0（CAPA-006）：cleanup 之后的还原决策。
   * 不当场还原：先记一笔 pendingRestore，过 restoreGraceMs 再看 state 里的实例还是不是自己。
   *   有更新的实例 → 重载，什么都不做（留 `reload-claimed`）；
   *   还是自己   → 真卸载，还原 peer 的 handoff 并留 `peer-uncoupled`。
   */
  function scheduleRestore() {
    const ownership = state.coupling?.peer
    if (!ownership || ownership.wroteOff !== true) return
    // H-09：只按持久记录的原值恢复。pendingRestore 仅是给下一实例看的宽限标记。
    const saved = commit((d) => {
      if (!d.coupling) d.coupling = {}
      d.coupling.pendingRestore = {
        instanceId: COUPLE_INSTANCE_ID,
        at: Date.now(),
        restoreTo: ownership.hadKey === false ? null : ownership.original,
        hadKey: ownership.hadKey,
      }
    }, { strict: true })
    if (!saved.ok) warn('记「待还原」失败：' + (saved.error || saved.code))
    setTimeout(() => {
      const disk = stateStore.load()
      state = stateStore.state
      const stateInstanceId = String(disk?.coupling?.instanceId || '')
      const { action, reason } = decideRestore({
        myInstanceId: COUPLE_INSTANCE_ID,
        stateInstanceId,
        // 走到这里就说明「刚才确实有一笔要还原的事」——不靠磁盘上的 marker 来确认。
        // marker 只是留给「下一个实例认领」看的；它写失败（只读盘/锁住）不该让还原整个跳过。
        hasPending: true,
      })
      if (action === 'claim') {
        event({ kind: 'reload-claimed', phase: 'grace', instanceId: stateInstanceId, prevInstanceId: COUPLE_INSTANCE_ID })
        return
      }
      if (action !== 'restore') {
        event({ kind: 'reload-claimed', phase: 'no-pending', instanceId: stateInstanceId })
        return
      }
      // 真卸载：从盘上的 ownership 取原值；只有当前仍是我们写的 off 才恢复。
      const owned = disk?.coupling?.peer
      try {
        const restored = restorePeerHandoff(owned)
        if (restored.ok && restored.changed) {
          coupling.peerHandoff = restored.restoredTo
          event({ kind: 'peer-uncoupled', restoredTo: restored.restoredTo, hadKey: owned.hadKey, reason })
        } else if (!restored.ok) {
          warn('还原 peer 的 handoff 失败：' + (restored.error || 'ownership 缺失'))
        }
      } catch (err) {
        warn('还原 peer 的 handoff 失败：' + err.message)
      }
      commit((d) => {
        if (!d.coupling) return
        delete d.coupling.pendingRestore
        if (d.coupling.peer?.wroteOff === true && d.coupling.peer?.ownerInstanceId === COUPLE_INSTANCE_ID) delete d.coupling.peer
      })
    }, restoreGraceMs)
  }

  // 加载顺序会骗人：peer 插件可能比本插件晚挂上，
  // 于是加载那一刻 `peer_inbox` 还不存在，检测落空（2026-11-29 实测）。
  // 所以隔一会儿再问几次，并且在每次收尾时顺带问一次——一次便宜且幂等。
  const coupleTimers = []
  function retryCouple() {
    for (const ms of [1000, 4000, 12000]) {
      const t = setTimeout(() => {
        try {
          coupleWithPeer()
        } catch (err) {
          warn('重试耦合失败：' + err.message)
        }
      }, ms)
      if (typeof t?.unref === 'function') t.unref()
      coupleTimers.push(t)
    }
  }
  function clearCoupleTimers() {
    for (const t of coupleTimers.splice(0)) {
      try {
        clearTimeout(t)
      } catch {
        /* ignore */
      }
    }
  }

  const meter = () => ctx.get?.('tokenMeter')
  const agents = () => ctx.get?.('agents')
  const presets = () => ctx.get?.('agentPresets')
  const permissions = () => ctx.get?.('permissionPresets')
  const sessions = () => ctx.sessions

  /**
   * 归档一个会话：两套服务名都试。
   *
   * 为什么两个：宿主里是 `workspaceRegistry.archiveSession(sessionId, { stopActivity })`
   * （底层实体方法），而 `workspaceController.archiveSession({ sessionId, stopActivity })`
   * 是包在它外面的 remote 门面（本机 0.2.3-alpha.2 两个都在，rc.5 的 asar 里两个符号也都有）。
   * 换版本时只要有一个在就能干活，不靠猜。
   */
  async function archiveSessionVia(sessionId, stopActivity = true) {
    const ctl = ctx.get?.('workspaceController')
    if (ctl?.archiveSession) {
      await ctl.archiveSession({ sessionId, stopActivity: stopActivity !== false })
      return 'workspaceController'
    }
    const reg = ctx.get?.('workspaceRegistry')
    if (reg?.archiveSession) {
      await reg.archiveSession(sessionId, { stopActivity: stopActivity !== false })
      return 'workspaceRegistry'
    }
    throw new Error('这个宿主既没有 workspaceController.archiveSession，也没有 workspaceRegistry.archiveSession')
  }

  function pressureOf(agent) {
    try {
      const p = meter()?.contextPressure?.(agent?.session)
      if (p && Number.isFinite(Number(p.pressureTokens))) return p
    } catch (err) {
      warn('读压力失败：' + err.message)
    }
    return null
  }

  /**
   * 会话的「名字」和「预设」以 GUI 自己那份为准：<DSH_HOME>/storages/session_projcache/
   * sessions/session-<id>.json 的 record.rows.{title,agentPreset}.val。
   * 为什么不用 agent.session.title：拿不到（0.1.9 就是这么丢掉标题的，接班会话被起名成兜底那个词）。
   * 2026-11-30 实测点出来的：接班会话必须跟着源会话的名字与预设走。
   */
  function projRows(sessionId) {
    const id = String(sessionId || '')
    if (!id) return {}
    const dir = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')
    // 文件名有两种：`session-<uuid>.json`（带前缀的 id 自己就是文件名）和 `<uuid>.json`。
    // 以前只拼 `session-<id>`，于是带前缀的 id 变成 `session-session-…`，一直读不到——
    // 2026-12-01 链路面板实测暴露：交接文档里「会话名」永远是 (未命名)。
    const names = id.startsWith('session-') ? [`${id}.json`, `session-${id}.json`] : [`session-${id}.json`, `${id}.json`]
    for (const name of names) {
      try {
        const rows = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))?.record?.rows
        if (rows && typeof rows === 'object') return rows
      } catch {
        /* 换下一个候选 */
      }
    }
    return {}
  }

  /** 链路上要显示的标题/预设：projcache 是实时那份，state 行里留的只是兜底。 */
  function metaOfSession(sessionId) {
    const rows = projRows(String(sessionId || ''))
    return {
      title: String(rows?.title?.val || '').trim(),
      preset: String(rows?.agentPreset?.val || '').trim(),
    }
  }

  // 「这条链是不是全归档了」要看 GUI 的归档名单：只靠交接边判断，尾巴会永远显示在役
  // （2026-12-02 复现的就是那条旧链）。
  // 读 workspace.json 是热路径（面板 15 秒问一次），按文件 mtime 缓存，顺手兜住读失败。
  // 1.5.6：以前按 1.5 秒窗口缓存，启动时剪枝读过一次，紧接着 tests/工具改文件会读到旧名单。
  let archivedCache = { mtime: -1, ids: new Set() }
  function archivedSessionIds() {
    try {
      const mtime = fs.statSync(WORKSPACE_FILE).mtimeMs
      if (mtime === archivedCache.mtime) return archivedCache.ids
      const j = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8'))
      const list = Array.isArray(j?.global?.archivedSessionIds) ? j.global.archivedSessionIds : []
      archivedCache = { mtime, ids: new Set(list.map(String)) }
    } catch {
      archivedCache = { mtime: -1, ids: archivedCache.ids }
    }
    return archivedCache.ids
  }

  // ---------------------------------------------------------------- 等这一轮结束（1.0.1）
  // 为什么不能当场归档：`handoff_now` 与硬线交接都发生在旧会话自己的 turn 里，
  // 那一刻模型还在写收尾的话。带 stopActivity 归档 = 把它掐在半句上，
  // 界面上只剩一句「tool call aborted」，收尾内容也没了。
  // 现在的顺序：写文档 → 起下一棒 → 拷权限 → **记一笔待归档** →
  // 等旧会话 agent/status 转 idle（或下一次 turn-stopping）→ 再归档（不带 stopActivity）。
  const pendingTimers = new Map()
  const pendingArchiveFlights = new Map()
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

  function pendingOf(sessionId) {
    const id = String(sessionId || '')
    return (id && state.pendingArchives?.[id]) || null
  }

  function invalidateArchivedCache() {
    archivedCache = { mtime: -1, ids: archivedCache.ids }
  }

  // Issue #4: never let the deadline path silently stop a still-running
  // subagent tree. The host subagents service is optional; when it is not
  // available the archive refusal below is the second safety net.
  const SUBAGENT_NOTICE_MARKER = '<!-- dsh-torch:inflight-subagents -->'

  function normalizeRunningSubagents(rows) {
    if (!Array.isArray(rows)) return []
    return rows
      .filter((row) => row && row.kind === 'child' && row.activity === 'running')
      .map((row) => ({
        id: String(row.id || ''),
        name: String(row.path || row.name || row.label || row.id || ''),
        path: String(row.path || ''),
        label: String(row.label || ''),
        mode: String(row.mode || ''),
        depth: Number(row.depth) > 0 ? Number(row.depth) : 0,
        hasChildren: row.hasChildren === true,
      }))
      .filter((row) => row.id)
  }

  /** Read-only inspection; never page/load Agents or change the subagent tree. */
  async function inspectRunningSubagents(sessionId) {
    const id = String(sessionId || '')
    if (!id) return { available: false, active: [], reason: 'missing-session' }
    let svc = null
    try {
      svc = ctx.get?.('subagents')
    } catch {
      svc = null
    }
    if (!svc || typeof svc.listDescendants !== 'function') {
      return { available: false, active: [], reason: 'subagents-service-unavailable' }
    }
    let timer = null
    try {
      let signal
      if (typeof AbortController === 'function') {
        const ac = new AbortController()
        signal = ac.signal
        timer = setTimeout(() => ac.abort(), 1500)
        if (typeof timer?.unref === 'function') timer.unref()
      }
      const rows = await svc.listDescendants(id, signal)
      if (!Array.isArray(rows)) return { available: false, active: [], reason: 'invalid-descendant-list' }
      return { available: true, active: normalizeRunningSubagents(rows) }
    } catch (err) {
      return { available: false, active: [], reason: String(err?.message || err) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function appendSubagentNotice(docPath, active, deadlineAt) {
    if (!docPath) return false
    let current
    try {
      current = fs.readFileSync(docPath, 'utf8')
    } catch {
      return false
    }
    if (current.includes(SUBAGENT_NOTICE_MARKER)) return false
    try {
      const notice = renderSubagentNotice(active, { deadlineAt }).trimEnd()
      writeTextAtomic(docPath, current.replace(/\s*$/, '') + '\n\n' + notice + '\n')
      return true
    } catch (err) {
      warn('failed to append the deferred-archive subagent notice: ' + err.message)
      return false
    }
  }

  function deferArchiveForSubagents(id, pending, active, opts = {}) {
    const list = Array.isArray(active) ? active : []
    const count = list.length
    const why = String(opts.why || 'deadline')
    const stamp = iso()
    const nextDeadline = Date.now() + cfg.pendingTtlMs
    const lastError = count
      ? `deadline reached; ${count} subagent(s) still running; archive deferred (not killed)`
      : 'deadline reached; archive refused because a subagent is active; deferred (not killed)'
    commit((d) => {
      const cur = d.pendingArchives?.[id]
      if (!cur) return
      cur.blockedBy = 'subagent'
      cur.subagentCount = count || null
      cur.subagents = list
      cur.archiveDeferredAt = stamp
      cur.deadline = nextDeadline
      cur.retryAt = 0
      cur.lastError = lastError
      cur.lastTriedAt = Date.now()
    })
    event({
      kind: 'archive-deferred',
      sessionId: id,
      to: pending?.to || null,
      why,
      blockedBy: 'subagent',
      subagentCount: count || null,
      subagents: list,
      deadlineExtendedTo: new Date(nextDeadline).toISOString(),
    })
    appendSubagentNotice(pending?.docPath, list, stamp)
    log(`archive for ${id} deferred at ${why}: ${count ? `${count} running subagent(s)` : 'subagent activity reported'}`)
    return false
  }

  // 放在 archivedSessionIds 的缓存声明之后：剪枝要读归档名单，早调会踩 TDZ。
  pruneState()

  /** 这个会话还在跑吗：有 agent/status 记录就信它，没记录就再看它还在不在活列表里。 */
  function isSessionRunning(sessionId) {
    const id = String(sessionId || '')
    if (!id) return false
    const known = agentStatus.get(id)
    if (known === 'running') return true
    if (known === 'idle') return false
    try {
      return Boolean(agents()?.get?.(id))
    } catch {
      return false
    }
  }

  /**
   * 交接完了没有：归档了 / 已不在活列表里 / 状态转 idle。
   * `handoff_wait` 等的是这个，不是「文档写好了」——文档在起下一棒之前就写完了。
   */
  function sessionSettled(sessionId) {
    const id = String(sessionId || '')
    if (!id) return true
    if (archivedSessionIds().has(id)) return true
    if (pendingOf(id)) return false
    return !isSessionRunning(id)
  }

  function clearPendingTimer(sessionId) {
    const id = String(sessionId || '')
    const t = pendingTimers.get(id)
    if (!t) return
    try {
      clearTimeout(t)
    } catch {
      /* ignore */
    }
    pendingTimers.delete(id)
  }

  /** 延后一拍再归档：让这一次 turn-stopping 收干净，别在收尾函数里把回话撕掉。 */
  function schedulePendingArchive(sessionId, delay = cfg.settleMs) {
    const id = String(sessionId || '')
    if (!pendingOf(id) || pendingTimers.has(id)) return
    const t = setTimeout(() => {
      pendingTimers.delete(id)
      void archivePending(id).catch((err) => warn('延后归档失败：' + err.message))
    }, Math.max(0, Number(delay) || 0))
    if (typeof t?.unref === 'function') t.unref()
    pendingTimers.set(id, t)
  }

  /**
   * 归档一笔待归档。没跑完就不动（等下一次事件）；
   * `force: true` 是兜底：这一轮迟迟不结束，别让旧会话永远挂在侧边栏。
   */
  async function archivePending(sessionId, opts = {}) {
    const id = String(sessionId || '')
    const flight = pendingArchiveFlights.get(id)
    if (flight) return flight
    const work = archivePendingOnce(id, opts)
    pendingArchiveFlights.set(id, work)
    try {
      return await work
    } finally {
      if (pendingArchiveFlights.get(id) === work) pendingArchiveFlights.delete(id)
    }
  }

  async function archivePendingOnce(id, opts = {}) {
    const p = pendingOf(id)
    if (!p) return false
    const force = opts.force === true
    const why = String(opts.why || 'turn-finished')
    if (archivedSessionIds().has(id)) {
      commit((d) => {
        if (d.pendingArchives) delete d.pendingArchives[id]
        if (d.handoffOps?.[id] && ['handed', 'retarget-failed'].includes(d.handoffOps[id].phase)) {
          d.handoffOps[id].phase = 'archived'
          d.handoffOps[id].archivedAt = d.handoffOps[id].archivedAt || iso()
          delete d.handoffOps[id].lastError
        }
      })
      return true
    }
    if (!force && isSessionRunning(id)) return false
    // 1.9.0 / H-07：普通归档第一次只许非强制，RPC 抖动不得顺手硬停。
    // 1.10.0：唯一例外是下面结构化、仅 schedule、且旧会话已闲时的受控升级；
    // 其他失败保留 pending、退避后仍用 false，显式 force / deadline 才可停活动。
    const now = Date.now()
    if (!force && Number(p.retryAt) > now) return false
    let stoppedForSchedule = false
    let escalated = ''
    let forcedActivity = false

    if (force) {
      // Issue #4: the old deadline path called archiveSessionVia(true) directly
      // and silently stopped an in-flight subagent tree (losing its work and
      // completion report). Check first, then still probe with stopActivity:false
      // so an old host or a race cannot be talked into killing a child either.
      const scan = await inspectRunningSubagents(id)
      if (scan.available && scan.active.length) {
        return deferArchiveForSubagents(id, p, scan.active, { why })
      }
      try {
        await archiveSessionVia(id, false)
      } catch (err) {
        if (isSubagentRefusal(err, id)) {
          return deferArchiveForSubagents(id, p, scan.active, { why })
        }
        if (isScheduleOnlyRefusal(err, id) && !isSessionRunning(id)) {
          stoppedForSchedule = true
          escalated = 'schedule-only-idle'
          try {
            await archiveSessionVia(id, true)
          } catch (err2) {
            warn(`deadline archive failed after schedule-only escalation (${id}): ` + err2.message)
            event({
              kind: 'archive-failed', sessionId: id, to: p.to || null, why,
              stopActivity: true, error: String(err2.message || err2), escalated,
            })
            return false
          }
        } else {
          forcedActivity = true
          try {
            await archiveSessionVia(id, true)
          } catch (err2) {
            warn(`force archive still failed (${id}): ` + err2.message)
            event({ kind: 'archive-failed', sessionId: id, to: p.to || null, why, stopActivity: true, error: String(err2.message || err2) })
            return false
          }
        }
      }
    } else {
      try {
        await archiveSessionVia(id, false)
      } catch (err) {
        let finalErr = err
        // 1.10.0 / CAPA-010: only a structured schedule-only refusal while idle
        // may escalate once. A subagent refusal never does.
        if (isScheduleOnlyRefusal(err, id) && !isSessionRunning(id)) {
          stoppedForSchedule = true
          try {
            await archiveSessionVia(id, true)
            escalated = 'schedule-only-idle'
          } catch (err2) {
            finalErr = err2
          }
        }
        if (!escalated) {
          const attempts = Number(p.attempts || 0) + 1
          const retryAt = now + Math.min(60_000, 1000 * 2 ** Math.min(6, attempts - 1))
          const lastError = String(finalErr?.message || finalErr)
          const blockedBySubagent = isSubagentRefusal(finalErr, id)
          commit((d) => {
            if (!d.pendingArchives) d.pendingArchives = {}
            const cur = d.pendingArchives[id]
            if (!cur) return
            cur.attempts = attempts
            cur.retryAt = retryAt
            cur.lastError = lastError
            cur.lastTriedAt = now
            if (blockedBySubagent) cur.blockedBy = 'subagent'
            else if (cur.blockedBy === 'subagent') delete cur.blockedBy
          })
          warn(`归档旧会话失败（${id}），保留待归档，第 ${attempts} 次重试排在 ${new Date(retryAt).toISOString()}：` + lastError)
          event({
            kind: 'archive-failed', sessionId: id, to: p.to || null, why,
            stopActivity: stoppedForSchedule, attempts, retryAt, error: lastError,
            ...(blockedBySubagent ? { blockedBy: 'subagent' } : {}),
            ...(stoppedForSchedule ? { escalated: 'schedule-only-idle' } : {}),
          })
          schedulePendingArchive(id, Math.max(0, retryAt - Date.now()))
          return false
        }
      }
    }
    commit((d) => {
      if (d.pendingArchives) delete d.pendingArchives[id]
      const op = d.handoffOps?.[id]
      if (op) {
        if (op.phase === 'handed') {
          op.phase = 'archived'
          op.archivedAt = iso()
          op.updatedAt = iso()
          delete op.lastError
        } else if (op.phase === 'archived') {
          delete op.lastError
        }
      }
    })
    invalidateArchivedCache()
    event({
      kind: 'archived', sessionId: id, to: p.to || null, why, afterTurn: !forcedActivity,
      ...(forcedActivity ? { forced: true } : {}),
      ...(escalated ? { escalated } : {}),
    })
    log(`旧会话这一轮说完了，已归档 ${id}${p.to ? ` → ${p.to}` : ''}（${why}）`)
    return true
  }

  /** 兜底巡一遍：到期的强收；已经安静了的补归档；还在跑的留给事件。 */
  function sweepPendingArchives() {
    const now = Date.now()
    for (const [id, p] of Object.entries(state.pendingArchives || {})) {
      if (!p) continue
      if (Number(p.deadline) > 0 && now > Number(p.deadline)) {
        void archivePending(id, { force: true, why: 'deadline' }).catch((err) => warn('兜底归档失败：' + err.message))
        continue
      }
      if (isSessionRunning(id)) continue
      // 退避未到：只排到 retryAt；普通重试始终不带 stopActivity。
      const wait = Math.max(0, Number(p.retryAt || 0) - now)
      schedulePendingArchive(id, wait > 0 ? Math.min(wait, 60_000) : Math.min(cfg.settleMs, 500))
    }
  }

  /** 谁把这一棒交给我的：state 里那条指向我的交接边。 */
  function handoffSourceOf(sessionId) {
    const me = String(sessionId || '')
    if (!me) return null
    let best = null
    for (const [id, row] of Object.entries(state.sessions || {})) {
      if (String(row?.handoff?.to || '') !== me) continue
      const at = String(row?.handoff?.at || '')
      if (!best || at > best.at) best = { sessionId: id, at, docPath: String(row.handoff.docPath || '') }
    }
    return best
  }

  // ---------------------------------------------------------------- 撞棒闸（1.1.0）
  // 2026-12-05 真事：源会话先按手工流程写了人版交接单（还打算让房东手开一个新会话），
  // 同一分钟又看到 torch 的提醒去调了 `handoff_now` —— 同一会话两套交接同时跑。
  // torch 看不见「人的意图」，但看得见**它自己刚往哪个目录写过东西**：
  // 会话里出现往 `manualHandoffDirs` 写的工具调用，就把这个会话标记成「可能已在人工交接」。
  const manualWrites = new Map()

  function manualDirsNow() {
    const roots = []
    for (const raw of cfg.manualHandoffDirs) {
      const s = String(raw || '').trim()
      if (!s) continue
      const isAbs = /^[a-zA-Z]:[\\/]/.test(s) || /^\//.test(s)
      roots.push(isAbs ? s : cfg.roomRoot ? path.join(cfg.roomRoot, s) : s)
    }
    return roots
  }

  /** tool 参数是 JSON 字符串（反斜杠被转义），平掉再比路径。 */
  function flattenArgs(args) {
    return String(args || '')
      .replace(/\\\\/g, '\\')
      .replace(/\\/g, '/')
      .toLowerCase()
  }

  // 只管「写文件」的三件工具；bash/pwsh 里 `ls 交接目录` 这种读操作也会命中字符串，
  // 以前会把正常交接误拦成「有人在做手工交接」。
  const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

  function writeTargetOf(name, raw) {
    let args = null
    try {
      args = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch {
      return ''
    }
    if (!args || typeof args !== 'object') return ''
    if (name === 'write' || name === 'edit') return String(args.file_path || args.path || '').trim()
    if (name === 'apply_patch') {
      const m = String(args.input || args.patch || '').match(/\*\*\* (?:Update|Add|Delete) File:\s*(.+)/)
      return m ? m[1].trim() : ''
    }
    return ''
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'tool/call') return
      const name = String(event.data?.name || '')
      if (!WRITE_TOOLS.has(name)) return
      const target = writeTargetOf(name, event.data?.arguments)
      if (!target) return
      const flatTarget = flattenArgs(target)
      if (!flatTarget) return
      const hit = manualDirsNow().find((dir) => {
        const norm = String(dir).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
        return norm && (flatTarget === norm || flatTarget.startsWith(norm + '/'))
      })
      if (!hit) return
      manualWrites.set(String(session?.id || ''), { at: Date.now(), dir: hit, tool: name })
    } catch {
      /* 记不上就算了，别让闸门把交接拖死 */
    }
  })

  function collisionOf(sessionId) {
    const rec = manualWrites.get(String(sessionId || ''))
    if (!rec) return null
    if (Date.now() - rec.at > cfg.collisionWindowMinutes * 60_000) return null
    return rec
  }

  // 每个会话的备注。文件不在就当空；解析失败也当空，别把面板带崩。
  let notesCache = null
  function readNotes() {
    if (notesCache && typeof notesCache === 'object') return notesCache
    // 1.5.5：备注文件坏了也别静默清零，先留一份 .corrupt。
    const raw = readJson(NOTES_FILE, {})
    notesCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    return notesCache
  }

  function saveNotes() {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      // 备注是外部输入：只留最近的 500 条，别让它无限长。
      const notes = notesCache || {}
      const keys = Object.keys(notes)
      if (keys.length > 500) {
        keys.sort((a, b) => String(notes[a]?.updatedAt || '').localeCompare(String(notes[b]?.updatedAt || '')))
        for (const k of keys.slice(0, keys.length - 500)) delete notes[k]
      }
      writeJsonAtomic(NOTES_FILE, notes)
    } catch (err) {
      warn('备注写盘失败：' + err.message)
    }
  }

  function noteOf(chainId) {
    const rec = readNotes()[String(chainId || '')]
    if (!rec) return ''
    if (typeof rec === 'string') return rec
    return String(rec.text || '')
  }

  /**
   * 把 state 里的交接边拼成链路快照；给了 sessionId 就顺带标出它在这一条链的第几棒。
   * 只读交接边；唯一会写的是 1.4.0 的标题变更登记（state.titles）。
   * 备注挂在「链」上不是「会话」上：一条链用来干什么，说一次就够。
   */
  function chainsNow(sessionId = '') {
    const built = buildChains(state.sessions || {}, metaOfSession, { archived: archivedSessionIds() })
    trackTitles(built.chains)
    for (const c of built.chains) {
      c.note = noteOf(c.id)
      c.thresholds = chainThresholds(c.id)
      c.preset = chainPreset(c.id)
      c.viewMode = chainViewMode(c.id)
      c.compact = compactLineFor(windowOf(c.head) || windowOf(c.nodes[0]?.sessionId))
    }
    const pos = positionInChain(built, String(sessionId || ''))
    return {
      at: iso(),
      current: pos
        ? {
            sessionId: String(sessionId),
            chainId: pos.chainId,
            name: pos.name,
            index: pos.index,
            total: pos.total,
            status: pos.node?.status || '',
          }
        : null,
      chains: built.chains,
      defaults: {
        warnPercent: defaultsNow().warnPercent,
        hardPercent: defaultsNow().hardPercent,
        budget: cfg.budget,
        denominator: 'window',
        window: Number(firstWindow(built.chains)) || 1048576,
      },
      autoStart: cfg.autoStart,
      compact: compactLineFor(windowOf(String(sessionId || '')) || firstWindow(built.chains)),
    }
  }

  /**
   * 1.4.0：记住每个会话上一次看到的标题。面板每次刷新比对一次，
   * 名字变了就在那一行后面标「（“曾用名”→“现用名”）」。
   * 占位名（新会话 / New chat）不算曾用名，免得每条链都顶一串噪音。
   */
  const TITLE_PLACEHOLDERS = /^(新会话|新对话|未命名|untitled|new chat|new session)$/i

  const SPAWNED_SETTLE_MS = 30 * 60_000 // 接班后半小时内改名，算交接自带的
  const SPAWNED_TTL_MS = 3 * 86_400_000

  /** 记下「这一棒是 torch 起的」：它接手时的第一次改名由系统自动触发，不算用户改名。 */
  function markSpawned(sessionId) {
    const id = String(sessionId || '')
    if (!id) return
    const t = Date.now()
    const saved = commit((d) => {
      if (!d.spawned) d.spawned = {}
      d.spawned[id] = { at: iso(), t, renamed: false }
      for (const [k, v] of Object.entries(d.spawned)) {
        if (!v || t - Number(v.t || 0) > SPAWNED_TTL_MS) delete d.spawned[k]
      }
    })
    if (!saved.ok) warn(`记接班会话标记暂未落盘（${saved.code}）`)
  }

  /** 这一棒是不是「刚被 torch 起出来的、名字还没落定的那个」——是就吃掉这次改名。 */
  function consumeSpawnRename(sessionId) {
    const id = String(sessionId || '')
    const rec = state.spawned?.[id]
    if (!rec || rec.renamed) return false
    if (Date.now() - Number(rec.t || 0) > SPAWNED_SETTLE_MS) return false
    const saved = commit((d) => {
      const cur = d.spawned?.[id]
      if (!cur || cur.renamed) return
      if (Date.now() - Number(cur.t || 0) > SPAWNED_SETTLE_MS) return
      cur.renamed = true
    })
    return saved.ok || saved.queued === true
  }

  function trackTitles(chains = []) {
    let needs = false
    for (const c of chains) {
      for (const n of c.nodes || []) {
        const id = String(n.sessionId || '')
        const title = String(n.title || '').trim()
        if (!id || !title) continue
        const seen = state.titles?.[id]
        if (!seen || typeof seen !== 'object' || !String(seen.current || '').trim() || String(seen.current).trim() !== title) {
          needs = true
          break
        }
      }
      if (needs) break
    }
    if (!needs) {
      for (const c of chains) {
        for (const n of c.nodes || []) {
          const id = String(n.sessionId || '')
          const title = String(n.title || '').trim()
          const from = String(state.titles?.[id]?.previous || '').trim()
          n.titleFrom = from && from !== title && !TITLE_PLACEHOLDERS.test(from) ? from : ''
        }
      }
      return
    }
    let dirty = false
    const saved = commit((d) => {
      if (!d.titles || typeof d.titles !== 'object' || Array.isArray(d.titles)) d.titles = {}
      dirty = false
      for (const c of chains) {
        for (const n of c.nodes || []) {
          const id = String(n.sessionId || '')
          const title = String(n.title || '').trim()
          if (!id || !title) continue
          const rec = d.titles[id]
          if (!rec || typeof rec !== 'object') {
            d.titles[id] = { current: title }
            dirty = true
            continue
          }
          const prev = String(rec.current || '').trim()
          if (prev && prev !== title) {
            // 1.6.0：接班那一棒落名（新会话 → 源会话的标题）是交接自带的，不记「曾用名」。
            const spawn = d.spawned?.[id]
            const eatSpawn =
              spawn && !spawn.renamed && Date.now() - Number(spawn.t || 0) <= SPAWNED_SETTLE_MS
            if (eatSpawn) {
              spawn.renamed = true
              rec.current = title
              rec.previous = ''
              rec.changedAt = iso()
            } else {
              rec.previous = prev
              rec.current = title
              rec.changedAt = iso()
            }
            dirty = true
          } else if (!prev) {
            rec.current = title
            dirty = true
          }
        }
      }
    })
    if (!saved.ok && !saved.queued) warn(`标题账暂未落盘（${saved.code}）`)
    for (const c of chains) {
      for (const n of c.nodes || []) {
        const id = String(n.sessionId || '')
        const title = String(n.title || '').trim()
        const from = String(state.titles?.[id]?.previous || '').trim()
        n.titleFrom = from && from !== title && !TITLE_PLACEHOLDERS.test(from) ? from : ''
      }
    }
  }

  // ---------------------------------------------------------------- 阈值（0.4.3）
  // 每条链能自己设交接阈值（默认 50 / 55），
  // 顺便把 DSH 自己的压缩线标出来——它是**真不可逆**的那条，比交接线更狠。
  const COMPACT = { ratio: 0.8, headroom: 65536, reserveOutput: 256000, retain: 0.16 }

  function firstWindow(chains = []) {
    for (const c of chains) {
      const w = windowOf(c.head) || windowOf(c.nodes?.[0]?.sessionId)
      if (w) return w
    }
    return 0
  }

  function windowOf(sessionId) {
    const id = String(sessionId || '')
    if (!id) return 0
    try {
      const p = projRows(id)?.contextPressure?.val
      return Number(p?.contextWindow) || 0
    } catch {
      return 0
    }
  }

  /**
   * 交接百分比的分母：**物理窗口**（统一口径）。
   * 1.9.0 / H-11：pressure → 同一个会话的校准 → 该会话 projcache → cfg.budget。
   * 永远不借「机器上最后跑过的另一个会话」的窗口。
   */
  function windowNow(pressure, sessionId = '') {
    const w = Number(pressure?.contextWindow) || 0
    if (w > 0) return w
    const own = Number(sessionCal.get(String(sessionId || ''))?.window) || 0
    if (own > 0) return own
    const fromProjection = windowOf(sessionId)
    return fromProjection || cfg.budget
  }

  /**
   * 1.7.0（CAPA-006）：把分母写成给人看的口径。十进制（与 dsh-peer 0.8.0 一致）——
   * 按 1024 分会把 500000 写成 488k，读的人当 48.8 万。
   */
  function basisOf(pressure, sessionId = '') {
    const w = Number(windowNow(pressure, sessionId)) || 0
    return w > 0 ? `窗口 ${Math.round(w / 1000)}k` : ''
  }

  /**
   * DSH 自动压缩线 = min(窗口 × 0.8, (窗口 − 预留输出) − headroom)。
   * 默认路由（deepseek-flash）：min(838,860, 792,576 − 65,536) = 727,040（69.3%）。
   * 这些数是 dsh-compaction-basic 的默认值；profile 没改过它，所以按默认算并标明口径。
   */
  function compactLineFor(windowTokens) {
    const window = Number(windowTokens) || 0
    if (!window) return null
    const budget = window - COMPACT.reserveOutput
    const pressureLine = budget - COMPACT.headroom
    const ratioLine = window * COMPACT.ratio
    const tokens = Math.round(Math.max(1, Math.min(pressureLine, ratioLine)))
    return {
      tokens,
      ratio: Math.round((tokens / window) * 1000) / 10,
      window,
      basis: 'dsh-compaction-basic 默认（min(0.8×窗口, 窗口−256k−64k)）',
    }
  }

  function chainThresholds(chainId) {
    const s = state.chainSettings?.[String(chainId || '')]
    const warnPercent = Number(s?.warnPercent)
    const hardPercent = Number(s?.hardPercent)
    if (Number.isFinite(warnPercent) && Number.isFinite(hardPercent)) {
      return {
        warnPercent,
        hardPercent,
        custom: true,
        chainDefault: chainDefaultOf(s) || { ...defaultsNow(), source: 'config' },
      }
    }
    const d = defaultsNow()
    const own = chainDefaultOf(s)
    if (own) return { warnPercent: own.warnPercent, hardPercent: own.hardPercent, custom: false, chainDefault: own }
    return { warnPercent: d.warnPercent, hardPercent: d.hardPercent, custom: false, chainDefault: { ...d, source: 'config' } }
  }

  /** 这条链自己的复位点（「设为默认」存的）；没有就返回空，回落全局。 */
  function chainDefaultOf(s) {
    const w = Number(s?.defaults?.warnPercent)
    const h = Number(s?.defaults?.hardPercent)
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h > w && h <= 99) {
      return { warnPercent: w, hardPercent: h, source: 'chain' }
    }
    return null
  }

  const VIEW_MODES = new Set(['current', 'recent3', 'all'])
  function chainViewMode(chainId) {
    const mode = String(state.chainSettings?.[String(chainId || '')]?.viewMode || '')
    return VIEW_MODES.has(mode) ? mode : 'recent3'
  }

  /** 这条链交接时要把下一棒钉在哪个预设（空 = 沿用源会话）。 */
  function chainPreset(chainId) {
    const s = state.chainSettings?.[String(chainId || '')]
    return String(s?.preset || '').trim()
  }

  /** 这个会话属于哪条链；不在链上就返回空（用全局阈值）。 */
  function chainIdFor(sessionId) {
    try {
      return chainsNow(String(sessionId || '')).current?.chainId || ''
    } catch {
      return ''
    }
  }

  function titleOf(agent) {
    try {
      const s = agent?.session
      const live = String(s?.title || s?.header?.title || '').trim()
      if (live) return live
      return String(projRows(String(s?.id || ''))?.title?.val || '').trim()
    } catch {
      return ''
    }
  }

  /**
   * 预设的三个来源。1.1.0 起**实时值（projcache）优先**：
   * `header.agentPreset` 是建会话那一刻的值，用户后来在 GUI 里换模式只写
   * `agent-preset/selected` 事件与 projcache，header 不会跟着改——
   * 2026-12-05 管家那条 issue 就是被这个旧值带成「创造模式」的。
   */
  function presetSourcesOf(agent) {
    const out = { header: '', projcache: '', composed: '' }
    try {
      const s = agent?.session
      out.header = String(s?.header?.agentPreset || '').trim()
      out.projcache = String(projRows(String(s?.id || ''))?.agentPreset?.val || '').trim()
    } catch {
      /* 读不到就当空 */
    }
    try {
      // 最后才退回组合预设：它老给 standard，不能放前面。
      out.composed = String(presets()?.composedPreset?.(agent?.ctx) || '').trim()
    } catch {
      /* 服务不在就当空 */
    }
    return out
  }

  function presetOf(agent) {
    const s = presetSourcesOf(agent)
    return s.projcache || s.header || s.composed || ''
  }

  function permissionOf(agent) {
    try {
      return String(permissions()?.current?.(agent?.session) || '').trim()
    } catch {
      return ''
    }
  }

  function lastOutputOf(agent) {
    try {
      const list = agent?.session?.deriveMessages?.() || []
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i]
        if (m?.role !== 'assistant') continue
        const t = textOf(m.content).trim()
        if (t) return t
      }
    } catch (err) {
      warn('读上一轮输出失败：' + err.message)
    }
    return ''
  }

  /**
   * 1.12.0 修正（issue #3）：提醒是插件投进去的一条 user 消息；旧会话回应它的那段「我先收尾…」
   * 会被 lastOutputOf 当成「上一轮最后一段输出」，把提醒之前的实质回复挤掉。
   * 所以投提醒之前先把当时的最后一条 assistant 文本快照进 state；交接时若发现
   * 当前最新 assistant 文本已经不是那份快照（＝提醒之后新冒出来的收尾话），就用快照。
   * 提醒之后确实又做了实质工作 → `handoff_now({ lastOutput })` 显式覆盖。
   */
  function pickLastOutput(sessionId, agent, explicit) {
    const explicitText = String(explicit || '').trim()
    if (explicitText) return explicitText
    const live = lastOutputOf(agent)
    const snap = String(state.sessions?.[sessionId]?.preNudgeOutput || '').trim()
    if (snap && live && live !== snap) return snap
    return live || snap
  }

  /** 1.12.0：消息历史（链接 / 工具统计都用它）；读不到就当空，不炸交接。 */
  function historyOf(agent) {
    try {
      return agent?.session?.deriveMessages?.() || []
    } catch {
      return []
    }
  }

  /** 1.12.0：handoff_now 带来的「旧会话标注的真用过的链接」——数组或换行串都行，去重限量。 */
  function normalizeAnnotatedLinks(raw) {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\n;；]+/)
    const seen = new Set()
    const out = []
    for (const item of arr) {
      const s = String(item || '').trim()
      if (!s) continue
      const key = s.replace(/\\/g, '/').replace(/\s+/g, '').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(s)
      if (out.length >= 30) break
    }
    return out
  }

  function cwdOf(agent) {
    try {
      return String(agent?.session?.header?.cwd || ctx.workingDirectory?.get?.(agent?.session) || '').trim()
    } catch {
      return ''
    }
  }

  /** 这个会话住哪间屋、该用哪套交接配置（1.1.0 房间分桶）。 */
  function roomOf(agent) {
    try {
      return bucketFor(cwdOf(agent), cfg)
    } catch {
      return bucketFor('', cfg)
    }
  }

  /** 回读某个会话现在的预设：header 与 projcache 各一份（起棒核对用）。 */
  function readPresetOfSession(sessionId) {
    const id = String(sessionId || '')
    return {
      header: String(agents()?.get?.(id)?.session?.header?.agentPreset || '').trim(),
      projcache: String(projRows(id)?.agentPreset?.val || '').trim(),
    }
  }

  async function deliver(text, sessionId) {
    const task = await ctx.schedule.create({
      title: 'dsh-torch 投递',
      prompt: text,
      timing: { kind: 'at', at: FAR_FUTURE },
      target: { kind: 'session', sessionId },
    })
    try {
      for (let i = 0; i < 20; i += 1) {
        const r = await ctx.schedule.run({ id: task.id })
        if (r && r.code === 'schedule_execution_pending') {
          await new Promise((done) => setTimeout(done, 400))
          continue
        }
        // 1.5.4：不是 pending 也不一定是成功（如 target-archived）；记一笔，别当没事。
        if (r && r.code && r.code !== 'ok') {
          event({ kind: 'deliver-failed', sessionId, code: String(r.code) })
        }
        break
      }
    } finally {
      try {
        await ctx.schedule.edit({ id: task.id, action: 'delete' })
      } catch {
        /* 到 2200 年才会响，删不掉不致命 */
      }
    }
  }

  function nudgeText(level, pct, th = {}, windowTokens = 0, hintText = cfg.handoffHint) {
    const warnPercent = Number.isFinite(Number(th.warnPercent)) ? Number(th.warnPercent) : cfg.warnPercent
    const hardPercent = Number.isFinite(Number(th.hardPercent)) ? Number(th.hardPercent) : cfg.hardPercent
    const compact = compactLineFor(windowTokens)
    const compactNote = compact && compact.ratio ? `DSH 自己那条压缩线在 ${compact.ratio}%，撞上会整段摘要、不可逆。` : ''
    if (level === 'warn') {
      // 1.1.0：怎么写交接由「这个会话所属房间」决定；路人方案给空，不把房主的流程塞给别人。
      const hint = String(hintText || '').trim()
      return (
        `（dsh-torch：这个会话已到 **${pct}%**，动笔线 ${warnPercent}%，硬线 ${hardPercent}%。）\n\n` +
        '现在收尾：**完成手上这一轮**' + (hint ? ` → ${hint}` : '') + ' → **调 `handoff_now`**。\n' +
        '调 `handoff_now` 时，把本轮真正用过的链接写进 `links` 参数（可选；插件也会自动采集兜底）。\n' +
        '它会写文档、起下一棒、记链路边；归档会**等你这一轮说完**再做，不会把你掐在半句上。' +
        `**别手搓 \`schedule_create\`**——插件不认那条路，边记不上，硬线还会再起一棒。到 ${hardPercent}% 还没交，插件会自己来。` +
        (compactNote ? `\n${compactNote}` : '')
      )
    }
    return (
      `（dsh-torch：已到 **${pct}%**，过硬线 ${hardPercent}%。）\n\n` +
      '交接由插件接管：文档、下一棒、权限继承都会自动做；旧会话等这一轮结束后才归档。这个会话**不要再接新活**。'
    )
  }

  /**
   * 旧会话被归档后，挂在上面的定时任务（peer 收件箱、提醒）要跟着搬到新会话。
   * 不搬的话：任务目标指向已归档会话，投递会被拒（schedule/target-archived），
   * 而且没有任何人会收到 —— 这就是「归档后任务悬空」的坑。
   */
  // 1.5.6：以前只看第一页（200 个），多出来的任务留在已归档会话上。
  async function allScheduleItems() {
    const out = []
    const seen = new Set()
    for (let offset = 0; offset < 2000; offset += 200) {
      const page = await ctx.schedule.list({ limit: 200, offset })
      const items = Array.isArray(page) ? page : page?.items || []
      let fresh = 0
      for (const t of items) {
        if (!t?.id || seen.has(t.id)) continue
        seen.add(t.id)
        out.push(t)
        fresh += 1
      }
      // 不翻页的老实现会重复返回同一页：没有新东西就停。
      if (items.length < 200 || fresh === 0) break
    }
    return out
  }

  async function retargetSchedules(fromId, toId) {
    // 1.9.0 / H-06：结构化返回；任何 list / 单项 edit 失败都不能被上层当成「搬完了」。
    const moved = []
    const failed = []
    let listError = ''
    try {
      const items = await allScheduleItems()
      for (const t of items) {
        const tgt = t?.target
        if (!tgt || tgt.kind !== 'session' || String(tgt.sessionId) !== String(fromId)) continue
        if (t.status === 'ended') continue
        // 1.8.0（CAPA-008）：定在很久以后的一次性任务（peer 的 2200 年占位）改指了也不会响，
        // 但每条 edit 都会给新会话投一条 [SCHEDULE CHANGE]。不搬它，通知风暴就没了。
        if (isInertSchedule(t)) continue
        try {
          await ctx.schedule.edit({
            id: t.id,
            action: 'update',
            patch: { target: { kind: 'session', sessionId: toId } },
          })
          moved.push(t.id)
        } catch (err) {
          const reason = String(err?.message || err)
          failed.push({ id: t.id, reason })
          warn(`[dsh-torch] 任务 ${t.id} 改指失败：${reason}`)
        }
      }
    } catch (err) {
      listError = String(err?.message || err)
      warn('[dsh-torch] 列任务失败：' + listError)
    }
    if (moved.length && !listError && !failed.length) event({ kind: 'retarget', from: fromId, to: toId, moved: moved.length })
    return { ok: !listError && failed.length === 0, moved: moved.length, movedIds: moved, failed, listError }
  }

  /** 「有生之年不会响」的一次性任务：kind=at 且还在一年以外。rrule 照搬（周期任务真的会悬空）。 */
  function isInertSchedule(t) {
    if (!t || t.kind !== 'at') return false
    const at = Date.parse(String(t.scheduledAt || t.timing?.at || ''))
    return Number.isFinite(at) && at - Date.now() > 365 * 24 * 60 * 60 * 1000
  }

  // 1.6.1：交接模型决议。固定钉（cfg.model）优先；否则继承源会话此刻实际用的模型
  // （agent.model.current()：待切换的 pending → 最近一次请求 → 建会话时的 options）。
  // 读不到就不碰全局默认（退回「跟当时的默认」）——老宿主、纯假 agent 都走这条。
  function resolveHandoffModel(agent) {
    if (cfg.model) {
      return {
        mode: 'pin',
        provider: cfg.modelProvider,
        model: cfg.model,
        reasoningEffort: cfg.reasoningEffort || '',
        label: `${cfg.modelProvider ? cfg.modelProvider + '/' : ''}${cfg.model}${cfg.reasoningEffort ? ' · ' + cfg.reasoningEffort : ''}`,
      }
    }
    if (!cfg.inheritModel) return null
    let sel = null
    try {
      const current = agent?.model?.current?.()
      if (current && current.provider && current.model) sel = current
    } catch {
      /* 老宿主 / 假 agent 可能没有 model */
    }
    if (!sel) {
      // 兜底：最近一次请求头。活会话一定有；只有它才读得到「上一轮到底用的哪个模型」。
      try {
        const header = agent?.session?.requestHeader?.()
        const config = header?.config
        if (config && config.provider && config.model) sel = config
      } catch {
        /* ignore */
      }
    }
    if (!sel) return null
    const effort = sel.reasoningEffort ? String(sel.reasoningEffort) : ''
    return {
      mode: 'inherit',
      provider: String(sel.provider),
      model: String(sel.model),
      reasoningEffort: effort,
      label: `${sel.provider}/${sel.model}${effort ? ' · ' + effort : ''}（沿用源会话）`,
    }
  }

  // 1.6.2：全局默认的「钉 → 起棒 → 还原」必须串行。两条链在同几秒过线时，
  // B 可能起在 A 钉的模型下，或 B 晚还原把默认留在 A 的值上。用进程内 Promise 链排队；
  // 还原前再比对一次（CAS），窗口里有人手动切了默认就不覆盖。
  let modelGate = Promise.resolve()
  function withModelGate(task) {
    const run = modelGate.then(task)
    modelGate = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const OP_PHASES_OPEN = new Set(['prepared', 'spawning', 'spawned', 'unknown', 'retarget-failed'])
  const finalizingOps = new Map()
  function handoffOpOf(sessionId) {
    const id = String(sessionId || '')
    return (id && state.handoffOps?.[id]) || null
  }
  function explicitSessionId(value) {
    const id = String(value?.target?.sessionId || value?.sessionId || value?.data?.sessionId || '')
    return id.startsWith('session-') && id.length > 'session-'.length ? id : ''
  }
  function successorExists(to) {
    const id = String(to || '')
    if (!id) return false
    try {
      if ((sessions()?.list?.() || []).some((s) => String(s?.id) === id)) return true
    } catch {
      /* fall through */
    }
    try {
      return Boolean(agents()?.get?.(id)?.session)
    } catch {
      return false
    }
  }
  async function waitForSuccessor(to, timeoutMs) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    for (;;) {
      if (successorExists(to)) return true
      if (Date.now() >= deadline) return false
      await sleep(Math.min(250, Math.max(1, deadline - Date.now())))
    }
  }
  async function finalizeConfirmedHandoff(sourceId, to, opId) {
    const source = String(sourceId || '')
    const target = String(to || '')
    if (!source || !target || !opId) return { ok: false, stage: 'finalize', code: 'bad-op' }
    const running = finalizingOps.get(source)
    if (running) {
      let first = null
      try {
        first = await running
      } catch {
        /* the owner reports its own failure */
      }
      const cur = handoffOpOf(source)
      if (cur && cur.id === opId && (cur.phase === 'handed' || cur.phase === 'archived')) {
        if (String(cur.to || '') !== target) return { ok: false, stage: 'finalize', code: 'target-mismatch' }
        return { ok: true, already: true, to: String(cur.to), docPath: cur.docPath, presetCheck: cur.presetCheck || null }
      }
      if (cur && cur.id === opId && first && first.ok && String(cur.to || '') === target) return first
      return { ok: false, stage: 'finalize', code: cur && cur.id !== opId ? 'op-missing' : 'in-flight' }
    }
    const work = finalizeConfirmedHandoffOnce(source, target, opId)
    finalizingOps.set(source, work)
    try {
      return await work
    } finally {
      if (finalizingOps.get(source) === work) finalizingOps.delete(source)
    }
  }

  async function finalizeConfirmedHandoffOnce(source, target, opId) {
      let op = handoffOpOf(source)
      if (!op || op.id !== opId) return { ok: false, stage: 'finalize', code: 'op-missing' }
      if (op.phase === 'handed' || op.phase === 'archived') {
        return { ok: true, already: true, to: target, docPath: op.docPath, presetCheck: op.presetCheck || null }
      }
      const started = commit((d) => {
        const cur = d.handoffOps?.[source]
        if (!cur || cur.id !== opId) return
        cur.phase = 'spawned'
        cur.to = target
        cur.updatedAt = iso()
        if (!d.spawned) d.spawned = {}
        if (!d.spawned[target]) d.spawned[target] = { at: iso(), t: Date.now(), renamed: false }
      }, { strict: true })
      if (!started.ok) return { ok: false, stage: 'finalize', code: started.code, error: started.error }

      op = handoffOpOf(source) || op
      const wantedPermission = String(op.permission || '')
      if (wantedPermission) {
        try {
          const next = agents()?.get?.(target)
          if (next?.session) {
            permissions()?.set?.(next.session, wantedPermission)
            event({ kind: 'permission', from: source, to: target, preset: wantedPermission })
          }
        } catch (err) {
          warn('权限继承失败：' + err.message)
          event({ kind: 'error', where: 'permission', to: target, message: String(err.message || err) })
        }
      }

      let presetCheck = null
      try {
        const got = readPresetOfSession(target)
        const observed = got.projcache || got.header
        const wantPreset = String(op.preset || '')
        presetCheck = { want: wantPreset, header: got.header, projcache: got.projcache, ok: !wantPreset || observed === wantPreset }
        event({ kind: 'preset-check', sessionId: target, ...presetCheck })
        if (!presetCheck.ok) warn(`起棒核对：想要预设 ${wantPreset || '?'}，新会话实际 ${observed || '?'}`)
        // 起棒后的核对是补充物料：用已验证原子重写追加，失败只告警，永不回滚已确认的接班人。
        try {
          const current = fs.readFileSync(op.docPath, 'utf8')
          if (!current.includes('## 三、起棒核对')) {
            const extra = [
              '',
              '## 三、起棒核对',
              '',
              '| 项 | 值 |',
              '| --- | --- |',
              `| 想要预设 | \`${wantPreset || '?'}\` |`,
              `| 新会话 header | \`${got.header || '?'}\` |`,
              `| 新会话 projcache | \`${got.projcache || '（还没写过；第一轮收尾后才有）'}\` |`,
              `| 核验 | ${presetCheck.ok ? '一致' : '**不一致——接班先按实际值判断自己的身份**'} |`,
              ...(op.modelWant
                ? [`| 模型 | \`${op.modelWant}\` |`, '| 模型闸 | 起棒前改全局默认、起完已还原；模型没有「按会话」的写口 |']
                : []),
              '',
            ].join('\n')
            writeTextAtomic(op.docPath, current + extra)
          }
        } catch (err) {
          warn('起棒核对写文档失败：' + err.message)
          event({ kind: 'doc-postwrite-failed', sessionId: source, to: target, message: String(err.message || err) })
        }
      } catch (err) {
        warn('起棒核对失败：' + err.message)
        event({ kind: 'doc-postwrite-failed', sessionId: source, to: target, message: String(err.message || err) })
      }

      // 确认了后继才删那个 2200 年的接力任务；unknown 时绝不动它。
      if (op.taskId) {
        try {
          await ctx.schedule.edit({ id: op.taskId, action: 'delete' })
        } catch {
          /* 2200 年才响，删不掉不致命 */
        }
      }
      const retarget = await retargetSchedules(source, target)
      const archiveWanted = config.archiveOld !== false
      const stamp = iso()
      const now = Date.now()
      const saved = commit((d) => {
        if (!d.handoffOps) d.handoffOps = {}
        const o = d.handoffOps[source]
        if (!o || o.id !== opId) return
        o.confirmedAt = o.confirmedAt || stamp
        o.updatedAt = stamp
        o.to = target
        o.presetCheck = presetCheck
        o.retarget = retarget
        if (!d.sessions) d.sessions = {}
        const row = d.sessions[source] || (d.sessions[source] = {})
        row.handedAt = row.handedAt || stamp
        row.lastPct = o.pct ?? row.lastPct ?? null
        row.updatedAt = stamp
        row.handoff = { at: row.handoff?.at || stamp, docPath: o.docPath, to: target, pct: o.pct ?? null, tokens: o.tokens || 0, dryRun: false }
        d.lastHandoffAt = now
        d.lastHandoffTo = target
        if (retarget.ok) {
          o.phase = archiveWanted ? 'handed' : 'archived'
          delete o.lastError
          if (archiveWanted) {
            if (!d.pendingArchives) d.pendingArchives = {}
            d.pendingArchives[source] = { to: target, at: stamp, docPath: o.docPath, deadline: now + cfg.pendingTtlMs }
          } else {
            o.archivedAt = stamp
          }
        } else {
          o.phase = 'retarget-failed'
          o.failedAt = stamp
        }
      }, { strict: true })
      if (!saved.ok) {
        warn(`交接收尾暂未落盘（${saved.code}）：source=${source}, to=${target}`)
        event({ kind: 'handoff-finalize-failed', sessionId: source, to: target, code: saved.code })
        return { ok: false, stage: 'finalize', code: saved.code, error: saved.error, to: target, docPath: op.docPath, presetCheck }
      }
      if (retarget.ok && archiveWanted) {
        event({ kind: 'pending-archive', sessionId: source, to: target, why: '等这一轮结束后归档' })
        schedulePendingArchive(source)
      } else if (!retarget.ok) {
        event({ kind: 'retarget-failed', sessionId: source, to: target, failed: retarget.failed, listError: retarget.listError })
        warn(`改指未完成：source=${source}，未完成 ${retarget.failed.length} 项${retarget.listError ? '，列任务失败：' + retarget.listError : ''}；已停住，不归档旧会话`)
      }
      return { ok: true, to: target, docPath: op.docPath, presetCheck, retarget }
  }

  async function reconcileHandoffOps() {
    let touched = false
    for (const [source, snapshot] of Object.entries(state.handoffOps || {})) {
      if (!snapshot || typeof snapshot !== 'object') continue
      if (finalizingOps.has(source)) continue
      // 1.10.0 / CAPA-009：旧版可能把确认误报的 lastError 留在终态上；只清
      // handed/archived 的伪失败，未决态仍保留真实错误供排障。
      if ((snapshot.phase === 'handed' || snapshot.phase === 'archived')
        && Object.prototype.hasOwnProperty.call(snapshot, 'lastError')) {
        commit((d) => {
          const cur = d.handoffOps?.[source]
          if (cur && (cur.phase === 'handed' || cur.phase === 'archived')) delete cur.lastError
        })
        touched = true
      }
      if (OP_PHASES_OPEN.has(snapshot.phase)) {
        touched = true
        if (snapshot.phase === 'prepared') continue
        if (snapshot.phase === 'retarget-failed' && snapshot.to) {
          await finalizeConfirmedHandoff(source, snapshot.to, snapshot.id)
          continue
        }
        if (!snapshot.runRequestedAt) continue
        // op 是交班记录：op.sessionId 是源会话，不是接班人；只认它持久化的 to。
        let to = String(snapshot.to || '')
        if (!to && snapshot.taskId) {
          try {
            const task = (await allScheduleItems()).find((t) => String(t?.id) === String(snapshot.taskId))
            to = explicitSessionId(task)
            if (to) {
              commit((d) => {
                const cur = d.handoffOps?.[source]
                if (cur && cur.id === snapshot.id && !cur.to) cur.to = to
              }, { strict: true })
            }
          } catch {
            /* 列表暂时读不到：保持 pending，下轮再看 */
          }
        }
        if (to && successorExists(to)) {
          await finalizeConfirmedHandoff(source, to, snapshot.id)
          continue
        }
        if (snapshot.phase !== 'unknown' || !snapshot.notifiedAt) {
          const stamp = iso()
          let announce = false
          commit((d) => {
            const cur = d.handoffOps?.[source]
            if (!cur || cur.id !== snapshot.id) return
            if (cur.phase !== 'unknown') cur.phase = 'unknown'
            if (!cur.notifiedAt) {
              cur.notifiedAt = stamp
              announce = true
            }
            cur.updatedAt = stamp
            cur.to = cur.to || to || null
            cur.lastError = cur.lastError || 'schedule.run 结果未知/无明确后继 id；不重试，等待精确 id 对账'
          }, { strict: true })
          if (announce) event({ kind: 'handoff-stuck', sessionId: source, opId: snapshot.id, phase: 'unknown', to: to || null, taskId: snapshot.taskId || null })
        }
      }
    }
    if (touched) flushState()
  }

  async function runHandoff(agent, pressure, pct, reason, summary = '', opts = {}) {
    // 1.5.4：配置只能加严，不能被调用方放松。
    const dryRun = cfg.dryRun || opts.dryRun === true
    const sessionId = String(agent?.session?.id || '')
    const title = titleOf(agent)
    const preset = presetOf(agent)
    const presetSources = presetSourcesOf(agent)
    const permission = permissionOf(agent)
    const modelWanted = resolveHandoffModel(agent)
    const modelWant = modelWanted?.label || ''
    const presetForChild = String(opts.preset || '').trim() || chainPreset(chainIdFor(sessionId)) || cfg.preset || preset
    const cwd = cwdOf(agent)
    const room = roomOf(agent)
    const at = iso()
    // 1.9.0 / L-01：配了 roomRoot 却不知道 cwd → 任何文档/事件/起棒前就拒绝，连 STORE_DIR 兜底也不写。
    if (room.unknownCwd || (room.scope === 'stranger' && !room.fallbackDir)) {
      const error = '读不到这个会话的 cwd，房间归属不明；按失败关闭，不写任何交接文档'
      event({ kind: 'handoff-failed', where: 'room', sessionId, code: 'unknown-cwd' })
      warn(error)
      return { ok: false, stage: 'room', code: 'unknown-cwd', error }
    }
    const prior = handoffOpOf(sessionId)
    if (prior && OP_PHASES_OPEN.has(prior.phase) && (prior.phase !== 'prepared' || prior.runRequestedAt)) {
      return { ok: false, stage: 'op', code: 'handoff-pending', pending: true, to: prior.to || null, docPath: prior.docPath }
    }
    const dir = docDirFor(room) || path.join(STORE_DIR, 'handoffs')
    const docPath = path.join(dir, `交接-${sessionId.slice(0, 12)}-${at.replace(/[:.]/g, '-')}.md`)
    const pos = chainsNow(sessionId).current
    const chainName = pos?.name || title
    const chainIndex = pos?.index || 1
    const chainTotal = (pos?.total || 1) + 1
    // 1.12.0：链接留存 + 工具使用统计。采集发生在交接这一刻、纯脚本，源会话不加 token。
    const history = cfg.collectLinks !== false || cfg.toolUsage !== false ? historyOf(agent) : []
    const links = cfg.collectLinks !== false ? extractLinks(history, { max: cfg.linksMax }) : []
    const toolUsage = cfg.toolUsage !== false ? countToolCalls(history) : []
    const annotatedLinks = normalizeAnnotatedLinks(opts.links)
    const lastOutput = pickLastOutput(sessionId, agent, opts.lastOutput)
    const subagentScan = await inspectRunningSubagents(sessionId)
    let doc = buildHandoffDoc({
      at, reason, summary, sessionId, title, pct,
      tokens: Number(pressure?.pressureTokens || 0),
      budget: windowNow(pressure, sessionId),
      preset, presetSources, permission,
      lastOutput, readHint: room.readHint,
      chainName, chainIndex, chainTotal, scope: room.scope, cwd, model: modelWant,
      links, annotatedLinks, subagents: subagentScan.active,
    })
    const clash = collisionOf(sessionId)
    if (clash) {
      doc += [
        '', '## 撞棒提示', '',
        `这个会话在 ${new Date(clash.at).toISOString()} 往手工交接目录写过东西（${clash.tool}）：\`${clash.dir}\`。`,
        '可能已经有人在做交接——接手后先确认那一棒，别两边都当真。', '',
      ].join('\n')
    }
    try {
      fs.mkdirSync(dir, { recursive: true })
      // H-03：初始文档与已知撞棒提示一次写全；随机临时名 wx/fsync/rename/回读任何一步失败都 fail-closed。
      writeTextAtomic(docPath, doc)
    } catch (err) {
      warn('交接文档写不出来（不建接班、不改指、不归档）：' + err.message)
      event({ kind: 'handoff-failed', where: 'doc', sessionId, code: 'doc-write-failed', error: String(err.message || err) })
      return { ok: false, stage: 'doc', code: 'doc-write-failed', error: String(err.message || err), docPath }
    }
    if (clash) event({ kind: 'collision-note', sessionId, tool: clash.tool, dir: clash.dir })
    // 1.12.0：工具使用统计按链累计进 state——「这条链最常用哪些工具」的数据依据，
    // 瘦预设去留看它。累不上不致命（文档里那一份才是给接班者看的正主）。
    // 键：在链上用链根 id；还没边的头一棒，这个会话自己就是将来的链根，用它当键。
    // dryRun 是演练，不累计，免得真交接时双份。
    if (toolUsage.length && !dryRun) {
      const cid = chainIdFor(sessionId) || sessionId
      if (cid) {
        commit((d) => {
          if (!d.chainToolUsage) d.chainToolUsage = {}
          const row = d.chainToolUsage[cid] || (d.chainToolUsage[cid] = { tools: {}, rounds: 0, lastAt: '' })
          for (const u of toolUsage) {
            const name = String(u.name || '')
            if (!name) continue
            row.tools[name] = (Number(row.tools[name]) || 0) + Number(u.count || 0)
          }
          row.rounds += 1
          row.lastAt = at
        })
      }
    }

    const level = normalizeLevel(opts.level)
    event({
      kind: 'handoff', level,
      basis: String(opts.basis || ''), sessionId, title, pct,
      tokens: Number(pressure?.pressureTokens || 0),
      preset, permission, docPath, cwd, scope: room.scope,
      steps: planSteps(level === 'hard' ? 'hard' : 'warn', { autoStart: cfg.autoStart, dryRun }),
      dryRun,
      ...(subagentScan.active.length ? { inflightSubagents: subagentScan.active.length } : {}),
    })
    if (dryRun) {
      log(`dryRun：到 ${pct}%，文档写到 ${docPath}，不建会话、不归档`)
      return { ok: true, dryRun: true, docPath }
    }
    if (opts.autoStart === false) {
      try {
        await deliver(
          `（dsh-torch：已到 **${pct}%** 硬线。自动接班已关（autoStart:false），交接文档已写到 \`${docPath}\`；` +
            '要接班就打开 autoStart，或直接调 `handoff_now`。）', sessionId,
        )
      } catch (err) {
        warn('提醒投不进去：' + err.message)
      }
      return { ok: true, autoStart: false, docPath }
    }

    const prompt = buildSuccessorPrompt({
      docPath, sessionId, title, pct, level,
      basis: opts.basis || '',
      warnPercent: Number(opts.thresholds?.warnPercent) || cfg.warnPercent,
      hardPercent: Number(opts.thresholds?.hardPercent) || cfg.hardPercent,
      readHint: room.readHint, archiveOld: config.archiveOld !== false,
      registryPath: room.registryPath, chainName, chainIndex, chainTotal, scope: room.scope, model: modelWant,
    })
    const forcedPermission = room.scope === 'stranger' && config.forcePermissionAllRooms !== true ? '' : cfg.forcePermission
    const permissionWanted = forcedPermission || permission

    // H-12：进程内串行＋跨进程租约锁；拿不到锁本轮连 create 都不做，H-05 的派发闸还没启动。
    return withModelGate(async () => {
      const pinResult = await acquireModelPin(sessionId, modelWanted)
      if (!pinResult.ok) {
        const error = pinResult.error || pinResult.code
        warn(`模型闸不可用（${pinResult.code}）：本轮不建接班，留待下轮：` + error)
        return { ok: false, stage: 'model', code: pinResult.code, busy: true, error, docPath }
      }
      const pin = pinResult.pin
      try {
        const opId = `op-${Date.now()}-${randomBytes(4).toString('hex')}`
        const op = {
          id: opId, phase: 'prepared', at, updatedAt: at, docPath, sessionId, title,
          pct: pct == null ? null : pct, tokens: Number(pressure?.pressureTokens || 0),
          preset: presetForChild, permission: permissionWanted, modelWant,
        }
        const savedOp = commit((d) => {
          if (!d.handoffOps) d.handoffOps = {}
          d.handoffOps[sessionId] = op
        }, { strict: true })
        if (!savedOp.ok) {
          event({ kind: 'handoff-failed', level, sessionId, pct, where: 'state', code: savedOp.code })
          return { ok: false, stage: 'state', code: savedOp.code, error: savedOp.error, docPath }
        }
        let task
        try {
          const create = successorWorkspacePlacement(ctx.get?.('workspaceRegistry'), sessionId, cwd)
          if (presetForChild) create.agentPreset = presetForChild
          task = await ctx.schedule.create({
            title: 'dsh-torch 接班', prompt, timing: { kind: 'at', at: FAR_FUTURE },
            target: { kind: 'new_once', create },
          })
        } catch (err) {
          commit((d) => {
            const cur = d.handoffOps?.[sessionId]
            if (cur && cur.id === opId && !cur.runRequestedAt) delete d.handoffOps[sessionId]
          })
          warn('起接班失败（未派发）：' + err.message)
          event({ kind: 'error', where: 'create-successor', sessionId, message: String(err.message || err) })
          return { ok: false, stage: 'create', code: 'create-failed', error: String(err.message || err), docPath }
        }
        const taskId = String(task?.id || '')
        const reserved = explicitSessionId(task)
        if (!taskId) {
          commit((d) => {
            if (d.handoffOps?.[sessionId]?.id === opId) delete d.handoffOps[sessionId]
          })
          event({ kind: 'error', where: 'create-successor', sessionId, message: 'schedule.create 没有返回任务 id' })
          return { ok: false, stage: 'create', code: 'no-task-id', docPath }
        }
        const recorded = commit((d) => {
          const cur = d.handoffOps?.[sessionId]
          if (!cur || cur.id !== opId) return
          cur.taskId = taskId
          if (reserved) cur.to = reserved
          cur.phase = 'spawning'
          cur.updatedAt = iso()
        }, { strict: true })
        if (!recorded.ok) {
          let deleted = false
          try {
            await ctx.schedule.edit({ id: taskId, action: 'delete' })
            deleted = true
          } catch {
            /* orphan dormant task */
          }
          if (deleted) commit((d) => { if (d.handoffOps?.[sessionId]?.id === opId && !d.handoffOps[sessionId].runRequestedAt) delete d.handoffOps[sessionId] })
          else event({ kind: 'orphan-task', sessionId, taskId, note: '任务未派发、删除失败，是 2200 年惰性孤儿' })
          event({ kind: 'handoff-failed', level, sessionId, pct, where: 'state', code: recorded.code })
          return { ok: false, stage: 'state', code: recorded.code, error: recorded.error, docPath }
        }
        // H-05/H-08：把「我要调用 run 了」先写盘。写下这个字段之后，永远不再二次派发。
        const armed = commit((d) => {
          const cur = d.handoffOps?.[sessionId]
          if (!cur || cur.id !== opId || cur.runRequestedAt) return
          cur.runRequestedAt = iso()
          cur.updatedAt = iso()
        }, { strict: true })
        if (!armed.ok) {
          let deleted = false
          try {
            await ctx.schedule.edit({ id: taskId, action: 'delete' })
            deleted = true
          } catch {
            /* orphan dormant task */
          }
          if (deleted) commit((d) => { if (d.handoffOps?.[sessionId]?.id === opId && !d.handoffOps[sessionId].runRequestedAt) delete d.handoffOps[sessionId] })
          else event({ kind: 'orphan-task', sessionId, taskId, note: '未派发、删除失败；只有一个惰性孤儿，不会再起后代' })
          event({ kind: 'handoff-failed', level, sessionId, pct, where: 'state', code: armed.code })
          return { ok: false, stage: 'state', code: armed.code, error: armed.error, docPath }
        }

        // 唯一一次 run。结果不明不重试；超时只是不再等，不等于没执行。
        let runResult = null
        let runError = ''
        try {
          runResult = await ctx.schedule.run({ id: taskId })
        } catch (err) {
          runError = String(err?.message || err)
        }
        const code = String(runResult?.code || '')
        const runKind = classifyScheduleRunResult(runResult, taskId)
        const fromRun = explicitSessionId(runResult)
        const to = fromRun || reserved || String(op.to || '') || ''
        if (to) {
          commit((d) => {
            const cur = d.handoffOps?.[sessionId]
            if (cur && cur.id === opId && !cur.to) cur.to = to
          })
        }
        let exists = false
        if (!runError && to && (runKind === 'admitted' || runKind === 'pending')) {
          exists = await waitForSuccessor(to, cfg.modelPinMaxMs)
        }
        if (exists) {
          const done = await finalizeConfirmedHandoff(sessionId, to, opId)
          if (done.ok) return { ok: true, docPath, to, presetCheck: done.presetCheck || null }
          return { ok: false, stage: 'finalize', code: done.code || 'finalize-failed', to, docPath }
        }
        const why = runError || `schedule.run 结果 ${code || '(无 code)'}，无已确认的后继`
        const marked = commit((d) => {
          const cur = d.handoffOps?.[sessionId]
          if (!cur || cur.id !== opId) return
          if (cur.phase === 'handed' || cur.phase === 'archived') return
          cur.phase = 'unknown'
          cur.to = cur.to || to || null
          cur.updatedAt = iso()
          cur.lastError = why
          cur.notifiedAt = cur.notifiedAt || iso()
        }, { strict: true })
        event({ kind: 'handoff-stuck', level, sessionId, opId, phase: 'unknown', to: to || null, taskId, error: why })
        warn(`起棒结果未知（${why}）；不重试、不释放闸门、不改指、不归档、不动 force。任务 ${taskId} 保留。`)
        return { ok: false, stage: 'successor', code: 'handoff-unknown', to: to || null, docPath, error: why, opSaved: marked.ok }
      } finally {
        await releaseModelPin(pin)
      }
    })
  }

  async function onTurnStopping(payload) {
    // 顺带再问一次「peer 在不在」：加载期的顺序问题，收尾时总能看清楚。
    if (!coupling.peerPresent) {
      try {
        if (coupleWithPeer()) clearCoupleTimers()
      } catch {
        /* 耦合失败不影响交接 */
      }
    }
    if (!panel.mounted) {
      try {
        mountPanel()
      } catch {
        /* 接口挂了也不影响交接 */
      }
    }
    if (!cfg.enabled) return
    const agent = payload?.agent
    const sessionId = String(agent?.session?.id || '')
    if (!sessionId) return
    const sessionHeader = agent?.session?.header
    if (!cfg.handoffSubagents && (sessionHeader?.origin || Number(sessionHeader?.delegationDepth) > 0)) return
    if (pendingOf(sessionId)) schedulePendingArchive(sessionId)
    // H-05/H-08：先让已有的未决操作对账（也许预约的后继刚现身）；它自己的闸会在下面挡住新派发。
    try {
      if (state.handoffOps && Object.keys(state.handoffOps).length) await reconcileHandoffOps()
    } catch (err) {
      warn('交接操作对账失败：' + err.message)
    }

    const pressure = pressureOf(agent)
    const chainId = chainIdFor(sessionId)
    const thresholds = chainThresholds(chainId)
    // L-05：未舍入比例判级；H-11：窗口/阈值只信这个会话自己的校准。
    const ownWindow = windowNow(pressure, sessionId)
    const verdict = judgePressure(pressure, ownWindow, thresholds)
    const pct = verdict.pct
    rememberSessionCal(sessionId, ownWindow, thresholds.warnPercent, thresholds.hardPercent, chainId)

    const stamp = iso()
    const title = titleOf(agent)
    const preset = presetOf(agent)
    const measured = commit((d) => {
      if (!d.sessions) d.sessions = {}
      const r = d.sessions[sessionId] || (d.sessions[sessionId] = {})
      r.lastPct = pct
      r.updatedAt = stamp
      if (!r.title) r.title = title
      if (!r.preset) r.preset = preset
      // H-02：回落到硬线以下（warn 或 ok）才重新武装自动硬线的一次性闸；unknown 不信。
      if ((verdict.level === 'warn' || verdict.level === 'ok') && r.hardGate) delete r.hardGate
    })
    if (!measured.ok && !measured.queued) warn(`本轮压力记录未落盘（${measured.code}）`)
    let row = state.sessions[sessionId] || {}

    if (verdict.level === 'warn') {
      if (!row.warnedAt) {
        let claimed = false
        const preNudge = lastOutputOf(agent)
        commit((d) => {
          const r = d.sessions?.[sessionId]
          if (!r || r.warnedAt) return
          r.warnedAt = stamp
          if (preNudge) r.preNudgeOutput = preNudge
          claimed = true
        })
        if (claimed) {
          event({ kind: 'nudge', level: 'warn', sessionId, pct })
          try {
            await deliver(
              nudgeText('warn', pct, thresholds, Number(pressure?.contextWindow || ownWindow), roomOf(agent).handoffHint),
              sessionId,
            )
          } catch (err) {
            warn('提醒投不进去：' + err.message)
          }
        }
      }
      return
    }

    if (verdict.level === 'hard') {
      row = state.sessions[sessionId] || {}
      if (row.handedAt) return
      // H-05/H-08：已有未决操作时，源会话绝不再 create/run；只有「从未写过派发意图的 prepared」可以在崩溃后清掉重来。
      let op = handoffOpOf(sessionId)
      if (op && op.phase === 'prepared' && !op.runRequestedAt) {
        commit((d) => {
          const cur = d.handoffOps?.[sessionId]
          if (cur && cur.id === op.id && !cur.runRequestedAt) delete d.handoffOps[sessionId]
        })
        op = handoffOpOf(sessionId)
      }
      if (op && OP_PHASES_OPEN.has(op.phase) && op.phase !== 'prepared') {
        if (!op.notifiedAt) {
          commit((d) => {
            const cur = d.handoffOps?.[sessionId]
            if (cur && cur.id === op.id && !cur.notifiedAt) cur.notifiedAt = iso()
          })
          event({ kind: 'handoff-stuck', level: 'hard', sessionId, opId: op.id, phase: op.phase, to: op.to || null, taskId: op.taskId || null })
        }
        return
      }
      const last = Number(state.lastHandoffAt || 0)
      const isFreshSuccessor = Boolean(state.lastHandoffTo) && row.handedAt === undefined && String(state.lastHandoffTo) === sessionId
      if (isFreshSuccessor && cfg.cooldownSeconds > 0 && last && Date.now() - last < cfg.cooldownSeconds * 1000) {
        event({ kind: 'cooldown', level: 'hard', sessionId, pct, waitSeconds: Math.ceil((cfg.cooldownSeconds * 1000 - (Date.now() - last)) / 1000) })
        return
      }
      const clash = collisionOf(sessionId)
      if (clash && cfg.autoStart) {
        // 1.15.2（issue #6）：碰撞记录按写者会话存，撞上的永远是「这个会话自己写了
        // 手工交接目录」。再向本人 deliver 硬线提醒＝每轮 turn-stopping 又起一轮新对话，
        // 手工写文档期间会自喂成投递风暴。这里只暂停自动接班并按窗口节流记一次事件，
        // 不再投递；真要交接仍由会话显式调 handoff_now（force:true 可盖过撞棒闸）。
        const windowMs = cfg.collisionWindowMinutes * 60_000
        const prev = Date.parse(String(state.sessions?.[sessionId]?.collisionBlockedAt || '')) || 0
        if (!prev || Date.now() - prev >= windowMs) {
          let logged = false
          commit((d) => {
            const r = d.sessions?.[sessionId] || (d.sessions[sessionId] = {})
            const last = Date.parse(String(r.collisionBlockedAt || '')) || 0
            if (last && Date.now() - last < windowMs) return
            r.collisionBlockedAt = stamp
            logged = true
          })
          if (logged) event({ kind: 'collision-blocked', level: 'hard', sessionId, dir: clash.dir, tool: clash.tool, nudged: false })
        }
        return
      }
      // H-02：autoStart:false 与 dryRun 的「一次性硬线提醒闸」，与 handedAt 完全分开。
      const mode = cfg.dryRun ? 'dryRun' : !cfg.autoStart ? 'nudge' : ''
      let gateArmedNow = false
      if (mode) {
        const g = state.sessions?.[sessionId]?.hardGate
        if (g && g.mode === mode && g.chainId === chainId && Number(g.warnPercent) === thresholds.warnPercent && Number(g.hardPercent) === thresholds.hardPercent) return
        const armedAt = iso()
        const preNudge = lastOutputOf(agent)
        commit((d) => {
          const r = d.sessions?.[sessionId] || (d.sessions[sessionId] = {})
          r.hardGate = { mode, chainId, warnPercent: thresholds.warnPercent, hardPercent: thresholds.hardPercent, at: armedAt, docPath: null, deliveredAt: null, tries: 0 }
          if (preNudge) r.preNudgeOutput = preNudge
          if (mode === 'nudge') r.nudgedAt = armedAt
          else r.dryRunAt = armedAt
        })
        gateArmedNow = true
      }
      let out = {}
      try {
        const basis = basisOf(pressure, sessionId)
        out = await runHandoff(
          agent, pressure, pct,
          `到硬线 ${pct}%（${basis ? `${basis}，` : ''}硬线 ${thresholds.hardPercent}%）`, '',
          { thresholds, autoStart: cfg.autoStart, level: 'hard', basis },
        ) || {}
      } catch (err) {
        out = { ok: false, stage: 'exception', code: 'exception', error: String(err?.message || err) }
      }
      if (mode && !out.ok) {
        // 只有 nudge/dryRun 是自动一次性模式；文档都没写成就不算武装，下一轮可重试。
        commit((d) => {
          const r = d.sessions?.[sessionId]
          if (r?.hardGate?.mode === mode && r.hardGate.at === state.sessions?.[sessionId]?.hardGate?.at) delete r.hardGate
        })
      }
      if (out.ok) {
        if (mode) {
          commit((d) => {
            const r = d.sessions?.[sessionId]
            if (r?.hardGate) {
              r.hardGate.docPath = out.docPath || ''
              r.hardGate.deliveredAt = iso()
              r.hardGate.tries = Number(r.hardGate.tries || 0) + 1
            }
          })
        }
        return
      }
      if (out.code === 'handoff-unknown' || out.stage === 'model' || out.stage === 'finalize' || out.pending) {
        // 已派发或结果不明：绝不装作「下一轮重试」。状态/告警已由 runHandoff/reconcile 留痕。
        return
      }
      event({ kind: 'handoff-failed', level: 'hard', sessionId, pct, stage: out.stage || 'unknown', error: out.error || out.code || '' })
      // 派发前失败：状态没有 handedAt，下一轮自会重试；不在这里顺手再造一条投递任务（H-03 要求零 schedule 副作用）。
      return
    }
    // ok / unknown：记录已提交；unknown 不动自动硬线闸门的武装状态。
  }

  ctx.on('agent/turn-stopping', onTurnStopping)

  // 1.0.1：旧会话这一轮说完了没有，`agent/status` 是准信（`idle` ⇄ `running`）。
  // 收到 idle 就把欠着的那次归档补上——这是「不掐断旧会话」的关键一步。
  ctx.on('agent/status', (payload) => {
    const id = String(payload?.agent?.id || payload?.sessionId || '')
    const status = String(payload?.status || '')
    if (!id || !status) return
    agentStatus.set(id, status)
    if (status !== 'running' && pendingOf(id)) schedulePendingArchive(id)
    if (state.handoffOps && Object.keys(state.handoffOps).length) {
      void reconcileHandoffOps().catch((err) => warn('交接操作对账失败：' + err.message))
    }
  })

  // ---------------------------------------------------------------- 注册闸门
  // 同名工具在宿主里重复注册会直接报错；而「谁已经提供过」取决于那台机装了什么插件
  // （有的环境自带同功能小插件，有的没有）。所以注册前先问 tools.get 一句：
  // 有、且接口耦合得上 → 用对面那份；有、但接口对不上 → 也不能注册，但要留痕。
  const externalTools = []

  // 每个工具「我们到底要对面提供什么」——只在撞名时才用得上。
  const TOOL_SPECS = {
    // 1.5.4：给个最小契约，别让同名但语义不同的工具被判成「兼容」而悄悄顶掉自检入口。
    handoff_status: { require: { limit: 'number' } },
    session_rename: { require: { title: 'string' } },
    session_archive: { require: { sessionId: 'string' }, accept: { stopActivity: 'boolean' } },
  }

  function reg(definition) {
    const name = String(definition?.name || '')
    const verdict = inspectExistingTool(ctx.tools ?? ctx.get?.('tools'), { name, ...(TOOL_SPECS[name] || {}) })
    if (verdict.action === 'register') {
      ctx.tools.register(definition)
      return
    }
    externalTools.push({ tool: name, action: verdict.action, detail: verdict.detail, existing: verdict.existing })
    if (verdict.action === 'skip-compatible') {
      log(`已由别的插件提供 ${name}（${verdict.detail}），本插件不再注册`)
    } else {
      warn(`${name}：${verdict.detail}——本插件不注册它，但另一份可能不完全能用，看到不对劲先查那个插件`)
    }
  }

  reg({
    name: 'handoff_status',
    description:
      'Read dsh-torch state: thresholds, config, per-session arrows and the last few events. Use it to prove the plugin is loaded and to see what it actually did (pressure, decision, chain result).',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many recent events to return (default 8).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
      // 1.15.3（CAPA-016）：返回值里有运行期对象（modelGate、handoffOps、state 行…），
      // 只要混进一个 undefined／非有限数／非普通对象，宿主就整笔拒收（value is not lossless JSON）。
      // 统一在这里洗成纯 JSON 值再交出去；JSON.stringify 会丢 undefined，不能拿它当校验。
      return toJsonSafe({
        ok: true,
        config: cfg,
        thresholds: {
          defaults: { ...defaultsNow(), source: state.globalDefaults ? 'state' : 'config' },
          chainSettings: state.chainSettings,
          denominator: 'window',
        },
        statePath: STATE_FILE,
        eventsPath: EVENTS_FILE,
        recent: recent.slice(-limit),
        sessions: state.sessions,
        pendingArchives: state.pendingArchives,
        handoffOps: state.handoffOps || {},
        chainToolUsage: state.chainToolUsage || {},
        stateHealth: stateHealth(),
        modelGate: modelGateStatus(),
        collisions: [...manualWrites.entries()].map(([sessionId, rec]) => ({ sessionId, ...rec })),
        externalTools,
        coupling,
        panel,
      })
    },
  })

  // ---------------------------------------------------------------- 会话工具（0.1.7 并进来）
  // 这两个动作原来住在另一个自装小插件里；有些机器上没装 →
  // 2026-11-29 她那轮复验结束时清不掉测试会话（只能等我们这边动手）。
  // 现在并进 dsh-torch：谁装这个插件，谁就同时有改名与归档，不用再单独装一个。
  const TOOL_OUTPUT = {
    schema: { type: 'object', additionalProperties: true },
    render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
  }

  reg({
    name: 'session_rename',
    description:
      'Rename the CURRENT session (the title shown in the sidebar). Use it right after taking over a handoff so the session is findable by name.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'New title. Short is better: about 2 to 12 characters.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(args = {}, exec) {
      const session = exec?.agent?.session
      if (!session) throw new Error('session_rename: this call carries no agent session')
      const service = ctx.get?.('sessionTitle')
      if (!service?.rename) throw new Error('session_rename: the sessionTitle service is unavailable')
      const title = String(args.title ?? '').trim()
      if (!title) throw new Error('session_rename: title must not be empty')
      const sid = String(session.id ?? '')
      const snapshot = service.rename(session, title)
      // 1.6.0：接班那一棒的落名是交接自带的，不进链路账本。
      if (consumeSpawnRename(sid)) {
        flushState()
      }
      else event({ kind: 'tool-rename', sessionId: sid, title })
      return { ok: true, session: sid, title: snapshot?.title ?? title }
    },
  })

  reg({
    name: 'session_archive',
    description:
      'Archive (close) ANOTHER session by its id: it leaves the sidebar and any work it is still running is stopped. Use it to retire the session that handed over. Reversible — the GUI can unarchive it.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Exact session id, e.g. session-bce06cb3-196a-412b-9433-49c4a157702c (the handoff document carries it).',
        },
        stopActivity: {
          type: 'boolean',
          description: 'Stop whatever that session is still running. Defaults to true.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 30_000,
    async execute(args = {}, exec) {
      const sessionId = String(args.sessionId ?? '').trim()
      if (!sessionId) throw new Error('session_archive: sessionId must not be empty')
      if (exec?.agent?.session?.id === sessionId) {
        throw new Error('session_archive: refusing to archive the calling session — hand over first, then archive from the new one')
      }
      // 1.0.1：插件一般已经在旧会话这一轮结束后把它归档了；接班 prompt 里的那一步是兜底，
      // 对着一个已归档的会话再调一次不该报错（否则接手第一轮就红一次）。
      if (archivedSessionIds().has(sessionId)) {
        event({ kind: 'tool-archive', sessionId, via: 'already-archived' })
        return { ok: true, archived: sessionId, via: 'already-archived' }
      }
      const via = await archiveSessionVia(sessionId, args.stopActivity !== false)
      event({ kind: 'tool-archive', sessionId, via })
      return { ok: true, archived: sessionId, via }
    },
  })

  // ---------------------------------------------------------------- 链路（0.3.0）
  // 会话链路的历史交接记录，免得多条链互相串路。
  // 数据只有一处真相——state.sessions 里的交接边；这里只把它拼成链，不另存一份。
  reg({
    name: 'handoff_chains',
    description:
      'Inspect local session handoff chains when needed (for example after a collision, or before chain_relink): which session handed off to which, in order, and where a session sits. With sessionId, returns only that session’s chain; pass all:true to list every chain.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional session id (usually the current one) to see its position in the chain; only that chain is returned by default.',
        },
        all: {
          type: 'boolean',
          description: 'With sessionId, list every chain on the machine instead of only that session’s chain. Default false.',
        },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const sessionId = String(args.sessionId || '').trim()
      const snapshot = chainsNow(sessionId)
      const chainCount = snapshot.chains.length
      if (!sessionId || args.all === true) return { ok: true, ...snapshot, chainCount }
      const chains = snapshot.current ? snapshot.chains.filter((c) => c.id === snapshot.current.chainId) : []
      return { ok: true, ...snapshot, chains, chainCount }
    },
  })

  // 链路断了能修（0.4.1）。边是插件自己记的，可接班撞车时那条边会指向被作废的那个，
  // 真正在役的一棒没有上一棒 —— 链视图就停在「全归档」上。修边就是修链。
  reg({
    name: 'chain_relink',
    description:
      'Re-point one session’s successor edge in dsh-torch: the repair path when two successors collided (the recorded next session got archived and the real one is orphaned). Accepts full ids or 8-char codes. Refuses cycles and a second parent.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Session whose “next session” pointer is wrong (full id or 8-char code).' },
        to: { type: 'string', description: 'The session it should hand off to (full id or 8-char code).' },
        note: { type: 'string', description: 'Optional short note kept on the edge, e.g. “重复接班作废”.' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 15_000,
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const input = {
        from: String(args.from ?? ''),
        to: String(args.to ?? ''),
        note: String(args.note ?? ''),
        at: iso(),
      }
      // 先在副本上验规则（保留 relinkHandoff 原来的精确报错），锁内再对新鲜 draft 落同一刀。
      const out = relinkHandoff(structuredClone(state.sessions || {}), input)
      const saved = commit((d) => {
        if (!d.sessions) d.sessions = {}
        relinkHandoff(d.sessions, { ...input, at: iso() })
      }, { strict: true })
      if (!saved.ok) throw new Error(`chain_relink: state 未写成功（${saved.code}）：${saved.error}`)
      event({ kind: 'chain-relink', ...out })
      return { ok: true, ...out, current: chainsNow(out.fromId).current }
    },
  })

  // ---------------------------------------------------------------- 主动交接（0.4.2）
  // 交接的主动权交给模型：模型自己决定何时调 handoff_now，硬线只是兜底。
  // 可 autoStart 关掉之后，模型只能手搓 schedule_create —— 插件不认那条路，边记不上，
  // 旧会话还会被硬线再起一棒（12-04 00:31 就是这样撞的）。
  // 所以给它一条正路：模型到线时自己调，文档 / 下一棒 / 职责转移 / 归档 / 记边，一次做完。
  reg({
    name: 'handoff_now',
    description:
      "Hand this session over NOW instead of waiting for the chain's hard line (55% by default): writes the handoff doc, starts the successor with the same preset and permission, re-points scheduled tasks, archives this session and records the chain edge. Use it around the warn line (50% by default) when the work sits at a clean stopping point.",
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why now — written into the doc’s 原因 field.' },
        summary: {
          type: 'string',
          description: 'Optional 1–3 lines for the doc’s “这一轮做了什么”, so the next you does not have to guess.',
        },
        force: {
          type: 'boolean',
          description: "Allow handing off below the chain's warn line (50% by default), or handing the same session over twice.",
        },
        dryRun: {
          type: 'boolean',
          description: 'Write the doc and report where it went, but do not start a successor or archive this session.',
        },
        preset: {
          type: 'string',
          description:
            'Agent preset for THIS successor only (e.g. code). Omit to fall back to the plugin default, then to the source session preset.',
        },
        links: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional: links (URLs or file paths, optionally path#L24) you actually used this round. They are written into the handoff doc marked ★ so the successor uses them directly instead of re-searching. The plugin also auto-collects a full list as a fallback.',
        },
        lastOutput: {
          type: 'string',
          description:
            'Optional: the last substantive output to hand to the successor. Pass it when you did real work AFTER the pressure reminder (the automatic snapshot would otherwise keep the pre-reminder text). Omit to use the automatic pick.',
        },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args = {}, exec) {
      const agent = exec?.agent
      const session = agent?.session
      if (!session) throw new Error('handoff_now: this call carries no agent session')
      const sessionId = String(session.id || '')
      const pressure = pressureOf(agent)
      const th = chainThresholds(chainIdFor(sessionId))
      const ownWindow = windowNow(pressure, sessionId)
      const judged = judgePressure(pressure, ownWindow, th)
      const pct = judged.pct
      rememberSessionCal(sessionId, ownWindow, th.warnPercent, th.hardPercent, chainIdFor(sessionId))
      const row = state.sessions?.[sessionId] || {}
      if (row.handedAt && !args.force) {
        throw new Error(`handoff_now: 这个会话在 ${row.handedAt} 已经交接过一次了；真要再来一次传 force: true`)
      }
      if (judged.level === 'ok' && !args.force) {
        throw new Error(
          `handoff_now: 现在 ${pct}%，还没到这条链的 ${th.warnPercent}% 提醒线；确实要现在交就传 force: true`,
        )
      }
      let op = handoffOpOf(sessionId)
      if (op && op.phase === 'prepared' && !op.runRequestedAt) {
        commit((d) => {
          const cur = d.handoffOps?.[sessionId]
          if (cur && cur.id === op.id && !cur.runRequestedAt) delete d.handoffOps[sessionId]
        })
        op = handoffOpOf(sessionId)
      }
      if (op && OP_PHASES_OPEN.has(op.phase) && op.phase !== 'prepared') {
        // H-05/H-08：未被确认的交接企图还在，force 也不能再派发一次。
        if (!op.notifiedAt) {
          commit((d) => {
            const cur = d.handoffOps?.[sessionId]
            if (cur && cur.id === op.id && !cur.notifiedAt) cur.notifiedAt = iso()
          })
          event({ kind: 'handoff-stuck', sessionId, opId: op.id, phase: op.phase, to: op.to || null, taskId: op.taskId || null })
        }
        return { ok: false, code: 'handoff-pending', stage: 'op', pending: true, to: op.to || '', docPath: op.docPath || '', pct, error: `已有未决交接操作 ${op.id}（${op.phase}）；不重复派发，等对账/重试改指` }
      }
      // 1.1.0 撞棒闸：这个会话刚往手工交接目录写过东西 → 可能已经有人在交接，别再起一棒。
      const clash = collisionOf(sessionId)
      if (clash && args.force !== true) {
        const minutesAgo = Math.max(1, Math.round((Date.now() - clash.at) / 60_000))
        event({ kind: 'collision-manual', sessionId, tool: clash.tool, dir: clash.dir, minutesAgo })
        throw new Error(
          `handoff_now: 这个会话 ${minutesAgo} 分钟前刚往手工交接目录写过东西（${clash.tool}）——` +
            '可能已经在走人工交接，torch 不该再起一棒。确认要再来一棒就传 force: true。',
        )
      }
      const reason = String(args.reason || '').trim() || `模型主动交接（${pct == null ? '?' : pct + '%'}）`
      event({ kind: 'handoff-now', sessionId, pct, reason })
      let out
      try {
        out = (await runHandoff(agent, pressure, pct, reason, String(args.summary || ''), {
          dryRun: args.dryRun === true,
          thresholds: th,
          preset: String(args.preset || '').trim(),
          links: args.links,
          lastOutput: args.lastOutput,
        })) || {}
      } catch (err) {
        event({ kind: 'handoff-now-failed', sessionId, pct, error: String(err?.message || err) })
        throw err
      }
      if (out.dryRun) {
        const stamp = iso()
        commit((d) => {
          if (!d.sessions) d.sessions = {}
          const r = d.sessions[sessionId] || (d.sessions[sessionId] = {})
          r.dryRunAt = stamp
        })
        return { ok: true, dryRun: true, docPath: out.docPath || '', pct }
      }
      if (out.autoStart === false) return { ok: false, autoStart: false, docPath: out.docPath || '', pct }
      if (!out.ok) {
        event({ kind: 'handoff-now-failed', sessionId, pct, autoStart: true, code: out.code || '', stage: out.stage || '', error: out.error || '' })
        return { ok: false, docPath: out.docPath || '', to: out.to || '', pct, code: out.code || '', stage: out.stage || '', error: out.error || '', pending: Boolean(out.pending) }
      }
      return { ok: Boolean(out.to), docPath: out.docPath || '', to: out.to || '', pct, presetCheck: out.presetCheck || null }
    },
  })

  // ---------------------------------------------------------------- 等旧会话收口（1.0.1）
  // 新会话起来第一件事不该是「马上读文档 / 马上归档」，而是先等旧会话把这一轮说完。
  // 不等的后果：旧会话的回话被掐断（界面上只剩一句 aborted），它想交代的收尾内容也一起没了。
  reg({
    name: 'handoff_wait',
    description:
      'Wait until the session that handed over has finished its current turn (its agent goes idle) and the plugin archived it. Call this FIRST after taking over — before reading the handoff document or archiving anything — so the old session is never cut off mid-turn. Defaults to the session whose handoff edge points at this one.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Old session id to wait for. Omit to use the session whose handoff points at this one.' },
        timeoutSeconds: { type: 'number', description: 'Maximum wait in seconds (default 120, clamped to 3–600).' },
        includeDoc: { type: 'boolean', description: 'Also return the handoff document text (default true).' },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 620_000,
    isConcurrencySafe: () => true,
    async execute(args = {}, exec) {
      const me = String(exec?.agent?.session?.id || '')
      const src = handoffSourceOf(me)
      const target = String(args.sessionId || src?.sessionId || '').trim()
      if (!target) return { ok: false, settled: false, error: '不知道等谁：传 sessionId（旧会话 id）' }
      if (!state.sessions[target] && !pendingOf(target)) {
        return { ok: false, settled: false, error: `不认识的会话 id：${target}` }
      }
      const seconds = Math.min(600, Math.max(3, Number(args.timeoutSeconds) || 120))
      const started = Date.now()
      while (!sessionSettled(target) && Date.now() - started < seconds * 1000) {
        await sleep(500)
      }
      const waitedMs = Date.now() - started
      const settled = sessionSettled(target)
      const archived = archivedSessionIds().has(target)
      const docPath = safeDocPath(String(src?.docPath || pendingOf(target)?.docPath || ''))
      let doc = ''
      if (args.includeDoc !== false && docPath) {
        try {
          doc = fs.readFileSync(docPath, 'utf8')
        } catch {
          /* 文档读不到不影响「等」本身 */
        }
      }
      event({ kind: 'handoff-wait', sessionId: target, waitedMs, settled, archived })
      return { ok: settled, sessionId: target, settled, archived, waitedMs, timedOut: !settled, docPath, doc }
    },
  })

  // 设置 →「交接链路」读这一条；客户端不碰文件系统，只跟同源的 /api/dsh-torch 说话。
  const CHAIN_API = '/api/dsh-torch'
  function sendJson(res, code, body) {
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    } catch (err) {
      warn('回复链路面板失败：' + err.message)
    }
  }

  async function readBody(req) {
    let text = ''
    for await (const chunk of req) {
      text += chunk
      if (text.length > 64 * 1024) throw new Error('body too large')
    }
    return text ? JSON.parse(text) : {}
  }

  async function chainHandler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const p = url.pathname.replace(new RegExp(`^${CHAIN_API}`), '') || '/'
      const method = String(req.method || 'GET').toUpperCase()
      if (method === 'GET' && (p === '/' || p === '/chains')) {
        // 顺带把「可选的预设」列出来：面板上那个下拉要用，别让客户端自己去猜有哪些。
        // ⚠️ 变量名别叫 `presets`——那会遮住上面那个 `presets()` 服务访问器，
        // 调用当场抛错（1.3.0 就是这样让下拉只剩「继承源会话」的）。
        let presetList = []
        let presetError = ''
        try {
          const roster = (await presets()?.list?.()) || []
          presetList = roster
            .map((x) => ({ id: String(x?.id || ''), name: String(x?.name || x?.id || '') }))
            .filter((x) => x.id !== '')
        } catch (err) {
          presetError = String(err?.message ?? err)
          // 退路：直接问 loader 有哪些 `@deepseek-ai/dsh-agent-preset` 行。
          try {
            const rows = ctx.get?.('configEditor')?.configuration?.() || []
            const seen = new Set()
            for (const row of rows) {
              const conf = row?.override ?? row?.entry?.config ?? row?.config ?? {}
              const id = String(conf?.id || '').trim()
              if (id === '' || seen.has(id)) continue
              seen.add(id)
              presetList.push({ id, name: String(conf?.name || id), order: Number(conf?.order) || 0 })
            }
            presetList.sort((a, b) => (a.order || 0) - (b.order || 0))
          } catch {
            /* 两条路都不行就只显示「继承」 */
          }
        }
        return sendJson(res, 200, {
          ok: true,
          presets: presetList,
          ...(presetError ? { presetsError: presetError } : {}),
          ...chainsNow(url.searchParams.get('sessionId') || ''),
        })
      }
      // 1.8.0：客户端拿「最近谁归档去了哪个会话」，决定要不要把对话焦点递过去。
      // 只读、只有内存里的最近事件，不碰磁盘；没有事件就是空数组。
      if (method === 'GET' && p === '/focus') {
        const items = recent
          .filter((r) => r && r.kind === 'archived' && r.to)
          .slice(-10)
          .map((r) => ({ seq: Number(r.seq) || 0, from: String(r.sessionId || ''), to: String(r.to || ''), at: r.at }))
        return sendJson(res, 200, { ok: true, cursor: focusSeq, items })
      }
      // F-01：验收/排错用的内存 ring（≤100 条）。不落盘、非常态接口、验收完可静默关闭或撤除。
      if (method === 'POST' && p === '/focus-trace') {
        try {
          const body = await readBody(req)
          const rec = { receivedAt: iso(), ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) }
          focusTrace.push(rec)
          while (focusTrace.length > 100) focusTrace.shift()
        } catch {
          /* trace 失败绝不影响业务 */
        }
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'GET' && p === '/focus-trace') {
        return sendJson(res, 200, { ok: true, items: focusTrace.slice(-100) })
      }
      // 备注：{ chainId, text }，空文本等于删掉这条。备注属于「链」，不属于单个会话。
      if (method === 'POST' && p === '/note') {
        const body = await readBody(req)
        const chainId = safeKey(body.chainId)
        if (!chainId) return sendJson(res, 400, { ok: false, error: 'chainId 不合法' })
        const text = String(body.text || '')
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
          .trim()
          .slice(0, 200)
        const notes = readNotes()
        if (text) notes[chainId] = { text, updatedAt: iso() }
        else delete notes[chainId]
        saveNotes()
        event({ kind: 'note', chainId, chars: text.length })
        return sendJson(res, 200, { ok: true, chainId, note: text })
      }
      // 每条链的设置：{ chainId, warnPercent, hardPercent, preset, viewMode }。
      //   · 两个阈值给了 = 当前生效值（「保存」）。
      //   · `setDefault: true` = 把这两个值存成这条链自己的复位点（「设为默认」）。
      //   · `resetToDefault: true` = 丢掉当前值，回到这条链的复位点；没有复位点就回出厂值。
      //   · `viewMode` = current / recent3 / all，每条链各记各的（「显示近三轮」是默认）。
      //   · `scope: 'all'` = 所有链恢复出厂（顶部「恢复全局默认」）；备注 / 预设 / 显示方式不动。
      if (method === 'POST' && p === '/thresholds') {
        const body = await readBody(req)
        // 1.4.1：顶部「恢复全局默认」——所有链回到出厂值（50/55），一条都不留。
        if (body.scope === 'all') {
          const saved = commit((d) => {
            if (!d.chainSettings) d.chainSettings = {}
            for (const [id, s] of Object.entries(d.chainSettings)) {
              if (!s || typeof s !== 'object') continue
              delete s.warnPercent
              delete s.hardPercent
              delete s.defaults
              if (!s.preset && !s.viewMode) delete d.chainSettings[id]
            }
            delete d.globalDefaults
          }, { strict: true })
          if (!saved.ok) return sendJson(res, 503, { ok: false, error: '阈值恢复默认未落盘：' + saved.error })
          event({ kind: 'defaults-reset-all' })
          return sendJson(res, 200, { ok: true, defaults: defaultsNow() })
        }
        const chainId = safeKey(body.chainId)
        if (!chainId) return sendJson(res, 400, { ok: false, error: 'chainId 不合法' })
        const hasPreset = body.preset !== undefined
        const hasNumbers = body.warnPercent != null && body.hardPercent != null
        const hasViewMode = body.viewMode !== undefined
        if (body.setDefault === true && !hasNumbers) {
          return sendJson(res, 400, { ok: false, error: '设为默认要带 warnPercent / hardPercent' })
        }
        if (!hasPreset && !hasNumbers && !hasViewMode && body.setDefault !== true && body.resetToDefault !== true && body.reset !== true) {
          return sendJson(res, 400, { ok: false, error: '没有要改的字段' })
        }
        const next = { ...(state.chainSettings[chainId] || {}) }
        if (hasViewMode) {
          const mode = String(body.viewMode || '')
          if (!VIEW_MODES.has(mode)) {
            return sendJson(res, 400, { ok: false, error: 'viewMode 只能是 current / recent3 / all' })
          }
          next.viewMode = mode
        }
        if (hasNumbers) {
          const warnPercent = Math.round(Number(body.warnPercent) * 10) / 10
          const hardPercent = Math.round(Number(body.hardPercent) * 10) / 10
          if (!Number.isFinite(warnPercent) || !Number.isFinite(hardPercent)) {
            return sendJson(res, 400, { ok: false, error: '阈值要是数字' })
          }
          if (warnPercent < 1 || warnPercent > 98 || hardPercent > 99) {
            return sendJson(res, 400, { ok: false, error: '阈值要在 1~99 之间' })
          }
          if (hardPercent <= warnPercent) {
            return sendJson(res, 400, { ok: false, error: '硬线要大于动笔线' })
          }
          if (body.setDefault === true) {
            // 复位点存下来；当前值清掉 = 立刻回到这个新复位点（custom 变 false）。
            next.defaults = { warnPercent, hardPercent }
            delete next.warnPercent
            delete next.hardPercent
          } else {
            next.warnPercent = warnPercent
            next.hardPercent = hardPercent
          }
        }
        // 「回归默认」：只丢当前值，复位点 / 预设 / 显示方式都留着。
        if (body.resetToDefault === true || body.reset === true) {
          delete next.warnPercent
          delete next.hardPercent
        }
        if (hasPreset) {
          const wanted = String(body.preset || '').trim()
          // 1.5.7：预设名写错会让每次硬线 create 都被拒、每轮重试——先对名单。
          if (wanted) {
            try {
              const roster = (await presets()?.list?.()) || null
              if (Array.isArray(roster) && roster.length > 0 && !roster.some((p) => String(p?.id) === wanted)) {
                return sendJson(res, 400, { ok: false, error: `没有这个预设：${wanted}` })
              }
            } catch {
              /* 拿不到名单就放行（老宿主 / 服务没起） */
            }
          }
          if (wanted === '') delete next.preset
          else next.preset = wanted
        }
        next.updatedAt = iso()
        const saved = commit((d) => {
          if (!d.chainSettings) d.chainSettings = {}
          d.chainSettings[chainId] = next
        }, { strict: true })
        if (!saved.ok) return sendJson(res, 503, { ok: false, error: '阈值设置未落盘：' + saved.error })
        event({ kind: 'chain-settings', chainId, preset: chainPreset(chainId), viewMode: chainViewMode(chainId) })
        return sendJson(res, 200, {
          ok: true,
          chainId,
          thresholds: chainThresholds(chainId),
          preset: chainPreset(chainId),
          viewMode: chainViewMode(chainId),
        })
      }
      return sendJson(res, 404, { ok: false, error: 'no such route: ' + p })
    } catch (err) {
      // 1.5.7：别把带绝对路径的异常原文回给浏览器；细节进日志。
      warn('链路接口出错：' + String(err?.message ?? err))
      return sendJson(res, 500, { ok: false, error: '内部错误（详情见 DSH 日志）' })
    }
  }

  // 加载顺序会骗人：0.3.0 第一次装上来时 `/api/dsh-torch/chains` 回了 404——设置页能画，
  // 数据却读不到（2026-12-02 00:0x 截图）。最可能是 apply 跑的时候 webServer 还没就位
  // （dsh-peer 的耦合也踩过同一个坑）。所以：先试一次，不在就按退避再试，收尾时再补一次；
  // 挂没挂上、为什么没挂，都写进 handoff_status().panel，下次不用猜。
  const panel = { route: `${CHAIN_API}/chains`, mounted: false, attempts: 0, mountedAt: '', error: '', via: '' }
  let panelDispose = null
  const panelTimers = []

  function webServerService() {
    try {
      // 1.5.4：webServer 不再 inject，只能通过 ctx.get 取；ctx.webServer 在没注入时会抛。
      return ctx.get?.('webServer') ?? null
    } catch (err) {
      panel.error = 'ctx.get(webServer) 抛错：' + (err?.message || err)
      return null
    }
  }

  function mountPanel() {
    if (panel.mounted) return true
    panel.attempts += 1
    const ws = webServerService()
    if (!ws || typeof ws.register !== 'function') {
      panel.error = 'webServer 服务还不在（加载顺序）'
      return false
    }
    try {
      const dispose = ws.register({ kind: 'prefix', path: CHAIN_API, auth: 'required', handler: chainHandler })
      panel.mounted = true
      panel.via = 'webServer.register'
      panel.mountedAt = iso()
      panel.error = ''
      if (typeof dispose === 'function') panelDispose = dispose
      log(`链路面板接口已挂：GET ${panel.route}（第 ${panel.attempts} 次尝试）`)
      return true
    } catch (err) {
      panel.error = String(err?.message || err)
      warn('链路接口挂载失败：' + panel.error)
      return false
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        try {
          panelDispose?.()
        } catch {
          /* ignore */
        }
        for (const t of panelTimers.splice(0)) {
          try {
            clearTimeout(t)
          } catch {
            /* ignore */
          }
        }
      },
      'dsh-torch: 链路接口释放',
    )
  }
  if (!mountPanel()) {
    for (const ms of [800, 2500, 6000, 15000, 30000]) {
      const t = setTimeout(() => {
        if (!panel.mounted) mountPanel()
      }, ms)
      if (typeof t?.unref === 'function') t.unref()
      panelTimers.push(t)
    }
  }

  // 装进来就耦合一次；卸载时把 peer 的 handoff 放回 auto（别让「关插件」变成「没人交接」）。
  const couple = () => {
    // 1.7.0（CAPA-006）：先认领（清掉上一个实例留下的 pendingRestore），再耦合。
    try {
      claimCoupling()
    } catch (err) {
      warn('认领 coupling 失败：' + err.message)
    }
    const found = coupleWithPeer()
    if (!found) retryCouple()
    return () => {
      clearCoupleTimers()
      if (!couplingTouched) return
      try {
        scheduleRestore()
      } catch (err) {
        warn('排「待还原」失败：' + err.message)
      }
    }
  }
  if (typeof ctx.effect === 'function') ctx.effect(couple)
  else couple()

  // 状态栏百分比：投影随插件卸载一起释放；注册失败只丢这个角标，不影响交接本体。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      let disposed = false
      let handle = null
      registerPressureProjection(ctx, cfg, log, (sessionId) => calibrationFor(sessionId))
        .then((h) => {
          handle = h
          if (disposed && h?.dispose) void h.dispose()
        })
        .catch((err) => warn('状态栏投影注册失败：' + (err?.message || err)))
      return () => {
        disposed = true
        try {
          void handle?.dispose?.()
        } catch {
          /* ignore */
        }
      }
    })
  }

  log(
    `已加载：分母 物理窗口（读不到时退回 ${cfg.budget}），${defaultsNow().warnPercent}% 提醒 / ${defaultsNow().hardPercent}% 交接${cfg.dryRun ? '（dryRun）' : ''}`,
  )

  // 1.0.1：重启后可能还留着「等这一轮结束再归档」的账。
  // 先巡一遍（进程已经被换掉 = 那几轮肯定早就结束了），之后每分钟兜一遍。
  const sweepTimer = setInterval(() => {
    try {
      flushState()
      sweepPendingArchives()
      void recoverModelGate().catch((err) => warn('模型闸恢复巡检失败：' + err.message))
      void reconcileHandoffOps().catch((err) => warn('交接操作对账失败：' + err.message))
    } catch (err) {
      warn('待归档巡检失败：' + err.message)
    }
  }, 60_000)
  if (typeof sweepTimer?.unref === 'function') sweepTimer.unref()
  // H-12 的明确要求：约 30 秒扫一次模型闸 WAL；H-01 dirty 补丁也在同一处顺手重试。
  const maintainTimer = setInterval(() => {
    try {
      flushState()
      void recoverModelGate().catch((err) => warn('模型闸恢复巡检失败：' + err.message))
      void reconcileHandoffOps().catch((err) => warn('交接操作对账失败：' + err.message))
    } catch (err) {
      warn('周期维护失败：' + err.message)
    }
  }, 30_000)
  if (typeof maintainTimer?.unref === 'function') maintainTimer.unref()
  const warmSweep = setTimeout(() => {
    try {
      flushState()
      sweepPendingArchives()
      void recoverModelGate().catch((err) => warn('模型闸恢复巡检失败：' + err.message))
      void reconcileHandoffOps().catch((err) => warn('交接操作对账失败：' + err.message))
    } catch {
      /* ignore */
    }
  }, 4000)
  if (typeof warmSweep?.unref === 'function') warmSweep.unref()
  // 启动即对账：先恢复可能残留的模型钉，再推进未决交接收尾；两者都异步、失败只告警。
  void recoverModelGate().catch((err) => warn('启动模型闸恢复失败：' + err.message))
  void reconcileHandoffOps().catch((err) => warn('启动交接对账失败：' + err.message))
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        clearInterval(sweepTimer)
      } catch {
        /* ignore */
      }
      try {
        clearInterval(maintainTimer)
      } catch {
        /* ignore */
      }
      try {
        clearTimeout(warmSweep)
      } catch {
        /* ignore */
      }
      for (const id of [...pendingTimers.keys()]) clearPendingTimer(id)
    })
  }
}
