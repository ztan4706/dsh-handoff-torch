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

import {
  DEFAULTS,
  percentOf,
  decide,
  buildHandoffDoc,
  buildSuccessorPrompt,
  planSteps,
} from './lib/decide.js'
import { inspectExistingTool } from './lib/tool-gate.js'
import { buildChains, positionInChain, relinkHandoff } from './lib/chains.js'
import { bucketFor, docDirFor } from './lib/rooms.js'
// 1.7.0（CAPA-006）：coupling 生命周期判定——重载不是卸载
import { COUPLE_DEFAULTS, decideRestore, lineLabel, newInstanceId, normalizeLevel } from './lib/couple.js'

// 状态栏那个「handoff xx%」：把一个投影（wire.view）送到浏览器，客户端直接读，不自己折事件。
// 口径：只认 provider 在 assistant/message 里报的 usage.inputTokens（= 上一次请求的 prompt 大小），
// 和 turn-stopping 时 tokenMeter 量的是同一来源，差别只在两次请求之间的新增内容。
async function registerPressureProjection(ctx, cfg, log, read) {
  // read() 由 apply 里给：{ window, warn, hard } 三个现取值——它们会跟着「当前会话所在的链」变。
  const now = () => (typeof read === 'function' ? read() : { window: cfg.budget, warn: cfg.warnPercent, hard: cfg.hardPercent })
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
  const stateSchema = z.object({ tokens: z.number().int().nonnegative() })
  const viewSchema = z.object({
    tokens: z.number(),
    pct: z.number(),
    level: z.enum(['ok', 'warn', 'hard']),
  })
  const handle = await svc.register({
    key: 'handoff',
    stateVersion: 1,
    stateSchema,
    init: () => ({ tokens: 0 }),
    apply: (state, event) => {
      if (event?.type !== 'assistant/message') return state
      // DeepSeek 把命中缓存的那段记在 cacheReadTokens 里，inputTokens 只剩没命中的几个百；
      // 只读 inputTokens 会永远是 0%（2026-12-01 实测：input 207 / cacheRead 420,608）。
      const usage = event?.data?.usage || {}
      const tokens =
        Number(usage.inputTokens || 0) +
        Number(usage.cacheReadTokens || 0) +
        Number(usage.cacheWriteTokens || 0)
      if (!(tokens > 0) || tokens === state.tokens) return state
      return { tokens }
    },
    wire: {
      summary: false,
      viewSchema,
      view: (state) => {
        const cur = now() || {}
        const pct = Math.round((state.tokens / (Number(cur.window) || cfg.budget)) * 1000) / 10
        const level = pct >= (Number(cur.hard) || cfg.hardPercent) ? 'hard' : pct >= (Number(cur.warn) || cfg.warnPercent) ? 'warn' : 'ok'
        return { tokens: state.tokens, pct, level }
      },
    },
  })
  const first = now() || {}
  log(`状态栏投影 handoff 已注册（分母 窗口 ${Number(first.window) || cfg.budget} / 硬线 ${Number(first.hard) || cfg.hardPercent}%）`)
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

  // 1.5.5：state.json 解析失败不再静默清零。先把它改名留档，再从头开始——
  // 否则下一次 persist 会把损坏的原文件整份盖掉（链路史 / titles / pendingArchives 全没）。
  function readJsonWithBackup(file, fallback) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return fallback
    }
    try {
      return JSON.parse(text)
    } catch (err) {
      const bad = `${file}.corrupt-${Date.now()}`
      try {
        fs.renameSync(file, bad)
        warn(`解析失败，原文件已备份到 ${bad}：` + err.message)
      } catch {
        warn('解析失败，且备份原文件也失败：' + err.message)
      }
      return fallback
    }
  }

  const state = readJsonWithBackup(STATE_FILE, { sessions: {} })
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {}
  // 每条链自己的交接阈值（0.4.3）：{ [chainId]: { warnPercent, hardPercent, updatedAt } }
  // 没设过的链用 cordis.patch.yml 里的全局值——默认就是 55 / 60（窗口口径）。
  if (!state.chainSettings || typeof state.chainSettings !== 'object') state.chainSettings = {}
  // 1.0.1：等这一轮结束后再归档的名单：{ [oldSessionId]: { to, at, docPath, deadline } }
  if (!state.pendingArchives || typeof state.pendingArchives !== 'object') state.pendingArchives = {}
  // 1.6.0：哪些会话是 torch 自己起的接班（{ [id]: { at, t, renamed } }）。
  // 它们接手后会把名字补成源会话的标题——那是交接的一部分，不算「用户改名」，
  // 不该在链路里留一条改名记录（2026-12-11 房东点出来的）。
  if (!state.spawned || typeof state.spawned !== 'object') state.spawned = {}
  // 分母统一成物理窗口：读到 contextWindow 之前先记最近一次的值，
  // 状态栏投影没有 agent 可问，只能吃这个缓存。
  let lastWindowTokens = 0
  let lastWarnPercent = cfg.warnPercent
  let lastHardPercent = cfg.hardPercent
  const recent = []
  // 最近一次看到的 agent 状态（agent/status 事件喂）：idle / running。
  // 拿它判断「旧会话这一轮说完了没有」；没记录过时再看它还在不在活列表里。
  const agentStatus = new Map()

  function persist() {
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true })
      withStateLock(() => writeJsonAtomic(STATE_FILE, state))
    } catch (err) {
      warn('state 写盘失败：' + err.message)
    }
  }

  /**
   * 1.5.7：desktop / web / headless 可能共用同一个 DSH_HOME。
   * 两个进程同时整份覆盖 state.json 会互相抹掉链路史，所以写前拿一把锁文件；
   * 拿不到就跳过这一次（下一次收尾还会写），锁超过 15 秒当残留清掉。
   */
  let lockWarned = false
  function withStateLock(write) {
    const lock = `${STATE_FILE}.lock`
    let fd
    try {
      fd = fs.openSync(lock, 'wx')
      fs.writeSync(fd, String(process.pid))
    } catch {
      try {
        const st = fs.statSync(lock)
        if (Date.now() - st.mtimeMs > 15_000) {
          fs.unlinkSync(lock)
          return withStateLock(write)
        }
      } catch {
        /* 锁没了 / 查不到：下面走跳过 */
      }
      if (!lockWarned) {
        lockWarned = true
        warn('另一个 DSH 实例正在写 state.json，本次先跳过落盘')
      }
      return false
    }
    try {
      write()
      return true
    } finally {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(lock)
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 1.5.1：写盘先落同目录临时文件，再 rename 覆盖。
   * 直接覆盖时进程被杀会留下半个 JSON，下次启动整份状态都读不回来。
   * mode 0o600：状态里有会话标题、链路和阈值，POSIX 上不该给同机别人读。
   */
  function writeJsonAtomic(file, value) {
    writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n')
  }

  function writeTextAtomic(file, text) {
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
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

  lastWarnPercent = defaultsNow().warnPercent
  lastHardPercent = defaultsNow().hardPercent

  function event(row) {
    const rec = { at: iso(), ...row }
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
    const removedIds = []
    for (const id of Object.keys(state.sessions)) {
      if (keep.has(id)) continue
      delete state.sessions[id]
      if (state.pendingArchives) delete state.pendingArchives[id]
      removedIds.push(id)
    }
    for (const id of Object.keys(state.titles || {})) if (!keep.has(id)) delete state.titles[id]
    for (const id of Object.keys(state.chainSettings || {})) if (!keep.has(id)) delete state.chainSettings[id]
    if (removedIds.length) {
      persist()
      log(`state 裁剪：移除 ${removedIds.length} 个旧会话（保留最近 ${cap} 条链）：${removedIds.join(', ')}`)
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
  // 1.5.4：记住我们改之前 peer 自己的值，卸载时还原它，而不是一律写 auto。
  let peerPrevHandoff
  // 1.7.0（CAPA-006）：本实例 id 与宽限期。判据必须是 id——重载窗口只有几十毫秒，时间戳会撞。
  const COUPLE_INSTANCE_ID = newInstanceId()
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

  function writePeerHandoff(value) {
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
      return false
    }
    let cur = read.value || {}
    if (typeof cur !== 'object' || Array.isArray(cur)) cur = {}
    if (cur.handoff === value) return false
    if (value === 'off' && peerPrevHandoff === undefined) {
      peerPrevHandoff = String(cur.handoff ?? 'auto')
    }
    cur.handoff = value
    fs.mkdirSync(path.dirname(PEER_SETTINGS), { recursive: true })
    // peer 的 settings.json 里有它的 token：按 600 写，别让同机别人读到。
    writeJsonAtomic(PEER_SETTINGS, cur)
    return true
  }

  function coupleWithPeer() {
    coupling.peerPresent = peerToolPresent()
    if (!coupling.peerPresent) {
      coupling.peerHandoff = null
      return false
    }
    try {
      const changed = writePeerHandoff('off')
      coupling.peerHandoff = 'off'
      couplingTouched = true
      if (changed) {
        event({ kind: 'peer-coupled', peerHandoff: 'off', file: PEER_SETTINGS })
        log('检测到 dsh-peer：已把它自己的交接关掉（settings.json 的 handoff = off）')
      }
    } catch (err) {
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
    if (!state.coupling || typeof state.coupling !== 'object') state.coupling = {}
    const pending = state.coupling.pendingRestore
    state.coupling.instanceId = COUPLE_INSTANCE_ID
    state.coupling.startedAt = Date.now()
    delete state.coupling.pendingRestore
    persist()
    if (pending) {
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
    const restoreTo = peerPrevHandoff || 'auto'
    // 读-改-写：只动 pendingRestore 这一个键。
    // 别整份 state 回写——cleanup 往往晚于新实例启动，整份写会把新实例的 instanceId 盖掉，
    // 于是宽限期读到「还是我」，重载就被误判成卸载（第一版就是这么错的）。
    try {
      const disk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}
      if (!disk.coupling || typeof disk.coupling !== 'object') disk.coupling = {}
      disk.coupling.pendingRestore = { instanceId: COUPLE_INSTANCE_ID, at: Date.now(), restoreTo }
      withStateLock(() => writeJsonAtomic(STATE_FILE, disk))
    } catch (err) {
      warn('记「待还原」失败：' + err.message)
    }
    setTimeout(() => {
      let disk = {}
      try {
        disk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}
      } catch {
        disk = {}
      }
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
      // 真卸载：期间要是有人把 peer 的 handoff 改回非 off，就不抢（既有口径，保留）
      try {
        const cur = JSON.parse(fs.readFileSync(PEER_SETTINGS, 'utf8'))
        if (String(cur?.handoff || '') === 'off') {
          writePeerHandoff(restoreTo)
          coupling.peerHandoff = restoreTo
        }
      } catch (err) {
        warn('还原 peer 的 handoff 失败：' + err.message)
      }
      event({ kind: 'peer-uncoupled', restoredTo: restoreTo, reason })
      // 清掉 marker（重读再写，别拿旧快照盖别人写的东西）
      try {
        const again = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}
        if (again?.coupling) {
          delete again.coupling.pendingRestore
          withStateLock(() => writeJsonAtomic(STATE_FILE, again))
        }
      } catch {
        /* 留残余不影响正确性：下次启动会 claim 掉 */
      }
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
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

  function pendingOf(sessionId) {
    const id = String(sessionId || '')
    return (id && state.pendingArchives?.[id]) || null
  }

  function invalidateArchivedCache() {
    archivedCache = { mtime: -1, ids: archivedCache.ids }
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
    const p = pendingOf(id)
    if (!p) return false
    const force = opts.force === true
    const why = String(opts.why || 'turn-finished')
    if (archivedSessionIds().has(id)) {
      delete state.pendingArchives[id]
      persist()
      return true
    }
    if (!force && isSessionRunning(id)) return false
    try {
      await archiveSessionVia(id, force)
    } catch (err) {
      // 有的宿主空闲时也要求 stopActivity 才肯归档；再试一次带它的。
      try {
        await archiveSessionVia(id, true)
      } catch (err2) {
        warn(`归档旧会话失败（${id}）：` + err2.message)
        event({ kind: 'error', where: 'archive', sessionId: id, message: String(err2.message || err2) })
        return false
      }
    }
    delete state.pendingArchives[id]
    persist()
    invalidateArchivedCache()
    event({ kind: 'archived', sessionId: id, to: p.to || null, why, afterTurn: why !== 'deadline' })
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
      schedulePendingArchive(id, Math.min(cfg.settleMs, 500))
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
    const raw = readJsonWithBackup(NOTES_FILE, {})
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
    state.spawned[id] = { at: iso(), t, renamed: false }
    for (const [k, v] of Object.entries(state.spawned)) {
      if (!v || t - Number(v.t || 0) > SPAWNED_TTL_MS) delete state.spawned[k]
    }
    persist()
  }

  /** 这一棒是不是「刚被 torch 起出来的、名字还没落定的那个」——是就吃掉这次改名。 */
  function consumeSpawnRename(sessionId) {
    const rec = state.spawned?.[String(sessionId || '')]
    if (!rec || rec.renamed) return false
    if (Date.now() - Number(rec.t || 0) > SPAWNED_SETTLE_MS) return false
    rec.renamed = true
    return true
  }

  function trackTitles(chains = []) {
    if (!state.titles || typeof state.titles !== 'object' || Array.isArray(state.titles)) state.titles = {}
    let dirty = false
    for (const c of chains) {
      for (const n of c.nodes || []) {
        const id = String(n.sessionId || '')
        const title = String(n.title || '').trim()
        if (!id || !title) continue
        const rec = state.titles[id]
        if (!rec || typeof rec !== 'object') {
          state.titles[id] = { current: title }
          dirty = true
          continue
        }
        const prev = String(rec.current || '').trim()
        if (prev && prev !== title) {
          // 1.6.0：接班那一棒落名（新会话 → 源会话的标题）是交接自带的，不记「曾用名」。
          if (consumeSpawnRename(id)) {
            rec.current = title
            rec.previous = ''
            rec.changedAt = iso()
            dirty = true
          } else {
            rec.previous = prev
            rec.current = title
            rec.changedAt = iso()
            dirty = true
          }
        } else if (!prev) {
          rec.current = title
          dirty = true
        }
        const from = String(rec.previous || '').trim()
        n.titleFrom = from && from !== title && !TITLE_PLACEHOLDERS.test(from) ? from : ''
      }
    }
    if (dirty) persist()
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
   * 有 pressure 就用它报的窗口；没有就吃上一轮记下的，再没有才退回 cfg.budget（旧口径兜底）。
   */
  function windowNow(pressure) {
    const w = Number(pressure?.contextWindow) || 0
    if (w > 0) return w
    return lastWindowTokens || cfg.budget
  }

  /**
   * 1.7.0（CAPA-006）：把分母写成给人看的口径。十进制（与 dsh-peer 0.8.0 一致）——
   * 按 1024 分会把 500000 写成 488k，读的人当 48.8 万。
   */
  function basisOf(pressure) {
    const w = Number(windowNow(pressure)) || 0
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
    let moved = 0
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
          moved += 1
        } catch (err) {
          warn(`[dsh-torch] 任务 ${t.id} 改指失败：${err.message}`)
        }
      }
    } catch (err) {
      warn('[dsh-torch] 列任务失败：' + err.message)
    }
    if (moved) event({ kind: 'retarget', from: fromId, to: toId, moved })
    return moved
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

  async function runHandoff(agent, pressure, pct, reason, summary = '', opts = {}) {
    // 1.5.4：配置只能加严，不能被调用方放松。profile 写 dryRun:true 的安装，
    // 模型不带参数调 handoff_now 也不该真起会话。
    const dryRun = cfg.dryRun || opts.dryRun === true
    const sessionId = String(agent?.session?.id || '')
    const title = titleOf(agent)
    const preset = presetOf(agent)
    const presetSources = presetSourcesOf(agent)
    const permission = permissionOf(agent)
    // 1.6.1：交接棒起在哪个模型。固定钉优先；没钉就继承源会话此刻的模型；
    // 都读不到就不碰全局默认（跟当时的默认走）。
    const modelWanted = resolveHandoffModel(agent)
    const modelWant = modelWanted?.label || ''
    // 接班棒要的预设：本次调用的 preset 优先（只影响这一棒），其次配置里的默认，最后沿用源会话。
    // 为什么要有「本次」这一档：插件配置是**全机器**的，钉成 code 会把「DSH 维护」那条链也一起钉错。
    const presetForChild = String(opts.preset || '').trim() || chainPreset(chainIdFor(sessionId)) || cfg.preset || preset
    const cwd = cwdOf(agent)
    const room = roomOf(agent)
    const at = iso()
    // 1.1.0：文档落到这个会话自己那间屋——配了 handoffDir 且它属于本房间才用，
    // 别的房间的会话落 `<cwd>/.dsh/handoff`，绝不往房主目录里写。
    const dir = docDirFor(room) || path.join(STORE_DIR, 'handoffs')
    const docPath = path.join(dir, `交接-${sessionId.slice(0, 12)}-${at.replace(/[:.]/g, '-')}.md`)
    // 交接前先看清自己在哪条链：这时旧会话的边还没写进 state，它在链尾，位置算得出来。
    const pos = chainsNow(sessionId).current
    const chainName = pos?.name || title
    const chainIndex = pos?.index || 1
    const chainTotal = (pos?.total || 1) + 1
    const doc = buildHandoffDoc({
      at,
      reason,
      summary,
      sessionId,
      title,
      pct,
      tokens: Number(pressure?.pressureTokens || 0),
      budget: windowNow(pressure),
      preset,
      presetSources,
      permission,
      lastOutput: lastOutputOf(agent),
      readHint: room.readHint,
      chainName,
      chainIndex,
      chainTotal,
      scope: room.scope,
      cwd,
      model: modelWant,
    })

    try {
      fs.mkdirSync(dir, { recursive: true })
      // 1.5.4：文档里有上一轮原文，可能夹着密钥；按 600 写。
      fs.writeFileSync(docPath, doc, { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      warn('交接文档写不出来：' + err.message)
    }

    // 撞棒提示写进同一份文档：手动触发可能被 force 越过，硬线自动交接则一定会走到这里。
    const clash = collisionOf(sessionId)
    if (clash) {
      try {
        fs.appendFileSync(
          docPath,
          [
            '',
            '## 撞棒提示',
            '',
            `这个会话在 ${new Date(clash.at).toISOString()} 往手工交接目录写过东西（${clash.tool}）：\`${clash.dir}\`。`,
            '可能已经有人在做交接——接手后先确认那一棒，别两边都当真。',
            '',
          ].join('\n'),
          'utf8',
        )
      } catch {
        /* 追加不上不影响交接本体 */
      }
      event({ kind: 'collision-note', sessionId, tool: clash.tool, dir: clash.dir })
    }

    event({
      kind: 'handoff',
      // 1.7.0（CAPA-006）：别拿 hard 兜底——不知道就写 unknown，账上不许假装
      level: normalizeLevel(opts.level),
      basis: String(opts.basis || ''),
      sessionId,
      title,
      pct,
      tokens: Number(pressure?.pressureTokens || 0),
      preset,
      permission,
      docPath,
      cwd,
      scope: room.scope,
      steps: planSteps(normalizeLevel(opts.level) === 'hard' ? 'hard' : 'warn', { autoStart: cfg.autoStart, dryRun }),
      dryRun,
    })

    if (dryRun) {
      log(`dryRun：到 ${pct}%，文档写到 ${docPath}，不建会话、不归档`)
      return { ok: true, dryRun: true, docPath }
    }
    // 1.5.7：autoStart 只闸「硬线自动起棒」，不该闸模型的显式 handoff_now。
    // hardline 调用会传 autoStart:false；工具调用不传，照常真交接。
    if (opts.autoStart === false) {
      try {
        await deliver(
          `（dsh-torch：已到 **${pct}%** 硬线。自动接班已关（autoStart:false），交接文档已写到 \`${docPath}\`；` +
            '要接班就打开 autoStart，或直接调 `handoff_now`。）',
          sessionId,
        )
      } catch (err) {
        warn('提醒投不进去：' + err.message)
      }
      return { ok: true, autoStart: false, docPath }
    }

    const prompt = buildSuccessorPrompt({
      docPath,
      sessionId,
      title,
      pct,
      // 1.7.0（CAPA-006）：说清哪条线、什么口径——拿不到就让它走「没读到」那一案
      level: normalizeLevel(opts.level),
      basis: opts.basis || '',
      warnPercent: Number(opts.thresholds?.warnPercent) || cfg.warnPercent,
      hardPercent: Number(opts.thresholds?.hardPercent) || cfg.hardPercent,
      readHint: room.readHint,
      archiveOld: config.archiveOld !== false,
      registryPath: room.registryPath,
      chainName,
      chainIndex,
      chainTotal,
      scope: room.scope,
      model: modelWant,
    })

    let newId = null
    const spawnWithModelPin = async () => {
      // 起棒前把默认模型换成目标值；起完（finally）无论成败都还原。
      // 1.6.1：目标值可以是固定钉，也可以是源会话此刻的模型（继承）；本来就相同就不动。
      let modelPin = null
      if (modelWanted) {
        try {
          const dm = ctx.get?.('agentDefaultModel')
          if (dm && typeof dm.currentSelection === 'function' && typeof dm.saveSelection === 'function') {
            const prev = dm.currentSelection()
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
            const same =
              String(prev?.provider || '') === String(next.provider || '') &&
              String(prev?.model || '') === String(next.model || '') &&
              String(prev?.reasoningEffort || '') === String(next.reasoningEffort || '')
            if (same) {
              event({ kind: 'model-skip', sessionId, mode: modelWanted.mode, selection: { ...prev } })
            } else {
              await dm.saveSelection(next)
              modelPin = { dm, prev, next }
              event({ kind: 'model-pin', sessionId, from: prev, to: next, mode: modelWanted.mode })
            }
          } else {
            warn('配了交接模型，但拿不到 agentDefaultModel —— 这一棒按当时的默认值起')
          }
        } catch (err) {
          warn('钉交接模型失败（这一棒按默认值起）：' + err.message)
          event({ kind: 'error', where: 'model-pin', sessionId, message: String(err.message || err) })
        }
      }
      const restoreModelPin = async () => {
        if (!modelPin) return
        const { dm, prev, next } = modelPin
        modelPin = null
        try {
          // 1.6.2：CAS——默认仍是本棒钉进去的值才还原；窗口里有人（用户 / 另一个 host）改过就保留。
          const current = typeof dm.currentSelection === 'function' ? dm.currentSelection() : null
          const stillPinned =
            String(current?.provider || '') === String(next.provider || '') &&
            String(current?.model || '') === String(next.model || '') &&
            String(current?.reasoningEffort || '') === String(next.reasoningEffort || '')
          if (!stillPinned) {
            event({ kind: 'model-restore-skip', sessionId, pinned: next, current })
            warn('起棒期间全局默认被改过，不覆盖：默认留在 ' + JSON.stringify(current))
            return
          }
          await dm.saveSelection(prev)
          event({ kind: 'model-restore', sessionId, to: prev })
        } catch (err) {
          warn(
            `还原默认模型失败，现在默认是 ${JSON.stringify(next)}（想要 ${JSON.stringify(prev)}）：` + err.message,
          )
          event({ kind: 'error', where: 'model-restore', message: String(err.message || err) })
        }
      }

      try {
        const before = new Set((sessions()?.list?.() || []).map((s) => String(s.id)))
        const create = {}
        if (cwd) create.cwd = cwd
        if (presetForChild) create.agentPreset = presetForChild
        const task = await ctx.schedule.create({
          title: 'dsh-torch 接班',
          prompt,
          timing: { kind: 'at', at: FAR_FUTURE },
          target: { kind: 'new_once', create },
        })
        let runResult = null
        for (let i = 0; i < 30; i += 1) {
          const r = await ctx.schedule.run({ id: task.id })
          runResult = r
          if (r && r.code === 'schedule_execution_pending') {
            await new Promise((done) => setTimeout(done, 400))
            continue
          }
          break
        }
        // 1.5.4：优先用 run 返回的 sessionId；拿不到再退回「列表差集」。
        // 1.5.7：预约的接班 id 在 target.sessionId 上（create 时就预留），不是顶层字段。
        const fromRun = String(runResult?.target?.sessionId || runResult?.sessionId || runResult?.data?.sessionId || '')
        if (!newId && /^session-/.test(fromRun)) newId = fromRun
        for (let i = 0; i < 40 && !newId; i += 1) {
          const fresh = (sessions()?.list?.() || []).filter((s) => !before.has(String(s.id)) && String(s.id) !== sessionId)
          if (fresh.length) newId = String(fresh[fresh.length - 1].id)
          else await new Promise((done) => setTimeout(done, 250))
        }
        try {
          await ctx.schedule.edit({ id: task.id, action: 'delete' })
        } catch {
          /* ignore */
        }
      } catch (err) {
        warn('起接班失败：' + err.message)
        event({ kind: 'error', where: 'create-successor', sessionId, message: String(err.message || err) })
      } finally {
        // 起完（或失败）立刻把默认模型还原：这一闸是全局的，不能一直按着。
        await restoreModelPin()
      }
    }
    // 1.6.2：整段排队——两条链同几秒过线时，后来者等前一条还原完再钉。
    await withModelGate(spawnWithModelPin)
    // 1.6.0：记下这一棒是 torch 起的——它接手时会把名字补上，那次改名不该算「用户改名」。
    if (newId) markSpawned(newId)

    // 1.2.0：forcePermission 只对房主房间生效。替别人的房间放宽权限，方向不对——
    // 路人继承源会话的权限，想跨房间强开要显式配 forcePermissionAllRooms。
    const forcedPermission = room.scope === 'stranger' && config.forcePermissionAllRooms !== true ? '' : cfg.forcePermission
    if (newId && (permission || forcedPermission)) {
      try {
        const next = agents()?.get?.(newId)
        if (next?.session) {
          const want = forcedPermission || permission
          permissions()?.set?.(next.session, want)
          event({ kind: 'permission', from: sessionId, to: newId, preset: want })
        }
      } catch (err) {
        warn('权限继承失败：' + err.message)
        event({ kind: 'error', where: 'permission', to: newId, message: String(err.message || err) })
      }
    }

    // 1.1.0：起棒核对——回读新会话的预设，不一致就记一笔并写进同一份文档。
    // 只记不自动改：`agentPresets.select` 会重组合预设，那样会把接班的第一轮打断。
    let presetCheck = null
    if (newId) {
      try {
        const got = readPresetOfSession(newId)
        const observed = got.projcache || got.header
        presetCheck = {
          want: presetForChild,
          header: got.header,
          projcache: got.projcache,
          ok: !presetForChild || observed === presetForChild,
        }
        event({ kind: 'preset-check', sessionId: newId, ...presetCheck })
        if (!presetCheck.ok) {
          warn(
            `起棒核对：想要预设 ${presetForChild || '?'}，新会话实际 ${observed || '?'}` +
              `（header ${got.header || '?'} / projcache ${got.projcache || '?'}）`,
          )
        }
        fs.appendFileSync(
          docPath,
          [
            '',
            '## 三、起棒核对',
            '',
            '| 项 | 值 |',
            '| --- | --- |',
            `| 想要预设 | \`${presetForChild || '?'}\` |`,
            `| 新会话 header | \`${got.header || '?'}\` |`,
            `| 新会话 projcache | \`${got.projcache || '（还没写过；第一轮收尾后才有）'}\` |`,
            `| 核验 | ${presetCheck.ok ? '一致' : '**不一致——接班先按实际值判断自己的身份**'} |`,
            ...(modelWant
              ? [
                  `| 模型 | \`${modelWant}\` |`,
                  `| 模型闸 | ${modelWanted?.mode === 'inherit' ? '起棒前把全局默认换成源会话的模型、起完已还原' : '起棒前改全局默认、起完已还原'}；模型没有「按会话」的写口 |`,
                ]
              : []),
            '',
          ].join('\n'),
          'utf8',
        )
      } catch (err) {
        warn('起棒核对失败：' + err.message)
      }
    }

    if (newId) {
      // 先搬任务、再归档：反过来会让任务短暂指向一个已归档的会话
      await retargetSchedules(sessionId, newId)
    }

    if (newId && config.archiveOld !== false) {
      // 1.0.1：**不在这一轮里归档**。此刻还在旧会话自己的 turn 里（handoff_now 是工具调用，
      // 硬线交接在 turn-stopping 里），带 stopActivity 归档会把模型正在写的回话掐断，
      // 界面上只剩一句「tool call aborted」。记一笔待归档，等它这一轮说完再归档。
      state.pendingArchives[sessionId] = {
        to: newId,
        at: iso(),
        docPath,
        deadline: Date.now() + cfg.pendingTtlMs,
      }
      persist()
      event({ kind: 'pending-archive', sessionId, to: newId, why: '等这一轮结束后归档' })
      schedulePendingArchive(sessionId)
    }

    return { ok: Boolean(newId), docPath, to: newId, presetCheck }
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
    // 同一类加载顺序问题：接口没挂上就在收尾时再补一次（幂等、便宜）。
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
    // 1.5.7：子代理 / 侧会话不参与交接（它们没有稳定的工作区语义，归档会把委派掐断）。
    const sessionHeader = agent?.session?.header
    if (!cfg.handoffSubagents && (sessionHeader?.origin || Number(sessionHeader?.delegationDepth) > 0)) return
    // 1.0.1：这个会话说过要交接、但还欠一次归档 —— 它这一轮正在收尾，安排归档。
    if (pendingOf(sessionId)) schedulePendingArchive(sessionId)

    const pressure = pressureOf(agent)
    const pct = percentOf(pressure, windowNow(pressure))
    // 每条链可以有自己的阈值；没设过就退回全局（默认 55 / 60，窗口口径）。
    const chainId = chainIdFor(sessionId)
    const thresholds = chainThresholds(chainId)
    const verdict = decide(pct, thresholds)
    // 状态栏投影拿不到 agent，吃这三个缓存；每轮都刷新，链路换了也跟着换。
    lastWindowTokens = windowNow(pressure)
    lastWarnPercent = thresholds.warnPercent
    lastHardPercent = thresholds.hardPercent

    const row = state.sessions[sessionId] || (state.sessions[sessionId] = {})
    row.lastPct = pct
    row.updatedAt = iso()
    // 链路上显示的标题：一旦记下就不再每次去读 projcache（它只是兜底）。
    if (!row.title) row.title = titleOf(agent)
    if (!row.preset) row.preset = presetOf(agent)

    if (verdict.level === 'warn') {
      if (!row.warnedAt) {
        row.warnedAt = iso()
        persist()
        event({ kind: 'nudge', level: 'warn', sessionId, pct })
        try {
          await deliver(
            nudgeText('warn', pct, thresholds, Number(pressure?.contextWindow || 0), roomOf(agent).handoffHint),
            sessionId,
          )
        } catch (err) {
          warn('提醒投不进去：' + err.message)
        }
      } else {
        persist()
      }
      return
    }

    if (verdict.level === 'hard') {
      if (row.handedAt) return
      // 冷却只该挡「刚刚被这一棒拉起来的新会话」，不该挡住别人。
      // 真机复验踩到：全局计时器让背靠背的第二场测试等了 361 秒，得到假红。
      const last = Number(state.lastHandoffAt || 0)
      const isFreshSuccessor = Boolean(state.lastHandoffTo) && row.handedAt === undefined && String(state.lastHandoffTo) === sessionId
      if (isFreshSuccessor && cfg.cooldownSeconds > 0 && last && Date.now() - last < cfg.cooldownSeconds * 1000) {
        event({ kind: 'cooldown', level: 'hard', sessionId, pct, waitSeconds: Math.ceil((cfg.cooldownSeconds * 1000 - (Date.now() - last)) / 1000) })
        return
      }
      // 1.5.6：会话刚往手工交接目录写过东西 = 可能已经有人在交接；
      // 自动再起一棒就是 12-04 那次撞车。暂停，等人工确认。
      const clash = collisionOf(sessionId)
      if (clash && cfg.autoStart) {
        event({ kind: 'collision-blocked', level: 'hard', sessionId, dir: clash.dir, tool: clash.tool })
        try {
          await deliver(
            nudgeText(
              'hard',
              pct,
              thresholds,
              Number(pressure?.contextWindow || 0),
              '（检测到手工交接：自动接班已暂停；确认后可用 handoff_now force:true）',
            ),
            sessionId,
          )
        } catch {
          /* 提醒投不进去也保持暂停 */
        }
        return
      }
      // 1.5.7：autoStart:false 时硬线只提醒、不记「已交接」，否则下一轮直接 return，
      // 会话会一路跑到压缩线，而且 handoff_now 也会被 handedAt 挡住。
      const willStart = cfg.autoStart && !cfg.dryRun
      if (cfg.dryRun) row.dryRunAt = iso()
      else if (willStart) {
        row.handedAt = iso()
        state.lastHandoffAt = Date.now()
      } else row.nudgedAt = iso()
      persist()
      let out
      try {
        const basis = basisOf(pressure)
        out = await runHandoff(
          agent,
          pressure,
          pct,
          `到硬线 ${pct}%（${basis ? `${basis}，` : ''}硬线 ${thresholds.hardPercent}%）`,
          '',
          { thresholds, autoStart: cfg.autoStart, level: 'hard', basis },
        )
      } catch (err) {
        if (!cfg.dryRun) {
          delete row.handedAt
          delete state.lastHandoffAt
        }
        event({ kind: 'handoff-failed', level: 'hard', sessionId, pct, error: String(err?.message || err) })
        persist()
        return
      }
      if (!out.ok) {
        // 1.5.4：起棒失败不能留「已交接」——否则下一轮直接 return，会话一路跑到压缩线。
        if (!cfg.dryRun) {
          delete row.handedAt
          delete state.lastHandoffAt
        }
        event({ kind: 'handoff-failed', level: 'hard', sessionId, pct })
        persist()
        try {
          await deliver(
            nudgeText(
              'hard',
              pct,
              thresholds,
              Number(pressure?.contextWindow || 0),
              '（自动交接失败，下一轮会重试；也可以手动处理）',
            ),
            sessionId,
          )
        } catch {
          /* 提醒投不进去就算了，状态已经撤销 */
        }
        return
      }
      if (out.to) {
        row.handoff = {
          at: iso(),
          docPath: out.docPath,
          to: out.to,
          dryRun: Boolean(out.dryRun),
          pct,
          tokens: Number(pressure?.pressureTokens || 0),
        }
        state.lastHandoffTo = out.to
      }
      persist()
      return
    }

    persist()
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
      return {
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
        collisions: [...manualWrites.entries()].map(([sessionId, rec]) => ({ sessionId, ...rec })),
        externalTools,
        coupling,
        panel,
      }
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
      if (consumeSpawnRename(sid)) persist()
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
      'Read the local session handoff chains (which session handed off to which, in order) and where a given session sits in its chain. Call it before taking over so you do not pick up another chain’s session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session id (usually the current one) to see its position in the chain.' },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      return { ok: true, ...chainsNow(String(args.sessionId || '')) }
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
      const out = relinkHandoff(state.sessions, {
        from: String(args.from ?? ''),
        to: String(args.to ?? ''),
        note: String(args.note ?? ''),
        at: iso(),
      })
      persist()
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
      const pct = percentOf(pressure, windowNow(pressure))
      const row = state.sessions[sessionId] || (state.sessions[sessionId] = {})
      const th = chainThresholds(chainIdFor(sessionId))
      if (row.handedAt && !args.force) {
        throw new Error(`handoff_now: 这个会话在 ${row.handedAt} 已经交接过一次了；真要再来一次传 force: true`)
      }
      if (pct != null && pct < th.warnPercent && !args.force) {
        throw new Error(
          `handoff_now: 现在 ${pct}%，还没到这条链的 ${th.warnPercent}% 提醒线；确实要现在交就传 force: true`,
        )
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
      const wantDry = args.dryRun === true || cfg.dryRun
      if (!wantDry) {
        row.handedAt = iso()
        state.lastHandoffAt = Date.now()
        persist()
      }
      let out
      try {
        out =
          (await runHandoff(agent, pressure, pct, reason, String(args.summary || ''), {
            dryRun: args.dryRun === true,
            thresholds: th,
            preset: String(args.preset || '').trim(),
          })) || {}
      } catch (err) {
        // 抛错也要把「已交接」撤掉，不然这个会话以后再也调不动 handoff_now。
        if (!wantDry) {
          delete row.handedAt
          delete state.lastHandoffAt
          persist()
        }
        event({ kind: 'handoff-now-failed', sessionId, pct, error: String(err?.message || err) })
        throw err
      }
      if (out.dryRun) {
        row.dryRunAt = iso()
        persist()
        return { ok: true, dryRun: true, docPath: out.docPath || '', pct }
      }
      if (out.autoStart === false) {
        // 配置里关着自动起棒：文档写了，但没人接班。别把这一轮标成交接过。
        delete row.handedAt
        persist()
        return { ok: false, autoStart: false, docPath: out.docPath || '', pct }
      }
      if (!out.ok) {
        // 没起来就别占着「已交接」：留给硬线或下一次重试
        delete row.handedAt
        persist()
        event({ kind: 'handoff-now-failed', sessionId, pct, autoStart: out.autoStart !== false })
        return { ok: false, docPath: out.docPath || '', to: '', pct, autoStart: out.autoStart !== false }
      }
      row.handoff = {
        at: iso(),
        docPath: out.docPath || '',
        to: out.to || null,
        dryRun: false,
        pct,
        tokens: Number(pressure?.pressureTokens || 0),
        now: true,
      }
      if (out.to) state.lastHandoffTo = out.to
      persist()
      return { ok: Boolean(out.to), docPath: out.docPath || '', to: out.to || '', pct }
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
          .map((r) => ({ from: String(r.sessionId || ''), to: String(r.to || ''), at: r.at }))
        return sendJson(res, 200, { ok: true, items })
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
          for (const [id, s] of Object.entries(state.chainSettings || {})) {
            if (!s || typeof s !== 'object') continue
            delete s.warnPercent
            delete s.hardPercent
            delete s.defaults
            if (!s.preset && !s.viewMode) delete state.chainSettings[id]
          }
          delete state.globalDefaults
          persist()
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
        state.chainSettings[chainId] = next
        persist()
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
      registerPressureProjection(ctx, cfg, log, () => ({
        window: windowNow(),
        warn: lastWarnPercent,
        hard: lastHardPercent,
      }))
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
      sweepPendingArchives()
    } catch (err) {
      warn('待归档巡检失败：' + err.message)
    }
  }, 60_000)
  if (typeof sweepTimer?.unref === 'function') sweepTimer.unref()
  const warmSweep = setTimeout(() => {
    try {
      sweepPendingArchives()
    } catch {
      /* ignore */
    }
  }, 4000)
  if (typeof warmSweep?.unref === 'function') warmSweep.unref()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        clearInterval(sweepTimer)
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
