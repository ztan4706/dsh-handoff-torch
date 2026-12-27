// 纯逻辑：不碰 DSH，node --test 直接能跑。
// 阈值、判定、交接文档、接班 prompt 都在这儿；index.js 只负责把 DSH 的接线接上。

export const DEFAULTS = {
  // 百分比的分母默认是 provider 报的物理窗口（contextWindow）；
  // 只有窗口读不到时才退回这个预算数。
  budget: 500_000,
  warnPercent: 50,
  hardPercent: 55,
}

/** provider 报的真实 prompt ÷ 分母（窗口），未舍入比例；读不到返回 null。 */
export function ratioOf(pressure, denominator = DEFAULTS.budget) {
  const tokens = Number(pressure?.pressureTokens)
  const b = Number(denominator)
  if (!Number.isFinite(tokens) || tokens <= 0) return null
  if (!Number.isFinite(b) || b <= 0) return null
  return tokens / b
}

/** provider 报的真实 prompt ÷ 分母（窗口），一位小数只用于展示；读不到返回 null。 */
export function percentOf(pressure, denominator = DEFAULTS.budget) {
  const ratio = ratioOf(pressure, denominator)
  return ratio === null ? null : Math.round(ratio * 1000) / 10
}

/** 三档：ok / warn / hard。阈值由调用方给（默认 50 / 55）。 */
export function decide(pct, { warnPercent = DEFAULTS.warnPercent, hardPercent = DEFAULTS.hardPercent } = {}) {
  const line = { warnPercent, hardPercent }
  if (pct == null || !Number.isFinite(pct)) return { level: 'unknown', pct: null, ...line }
  if (pct >= hardPercent) return { level: 'hard', pct, ...line }
  if (pct >= warnPercent) return { level: 'warn', pct, ...line }
  return { level: 'ok', pct, ...line }
}

/**
 * 1.9.0 / L-05：判级吃未舍入的压力比例，一位小数 pct 只拿来展示。
 * 54.9998% 不能先四舍五入成 55.0% 再判成硬线。
 */
export function judgePressure(
  pressure,
  denominator = DEFAULTS.budget,
  { warnPercent = DEFAULTS.warnPercent, hardPercent = DEFAULTS.hardPercent } = {},
) {
  const ratio = ratioOf(pressure, denominator)
  const pct = ratio === null ? null : Math.round(ratio * 1000) / 10
  const line = { warnPercent, hardPercent }
  if (ratio === null) return { level: 'unknown', pct: null, ratio: null, ...line }
  // 比较真实比例；不把 pct（已舍入的展示值）再送回阈值判断。
  const raw = ratio * 100
  if (raw >= hardPercent) return { level: 'hard', pct, ratio, ...line }
  if (raw >= warnPercent) return { level: 'warn', pct, ratio, ...line }
  return { level: 'ok', pct, ratio, ...line }
}

/** 交接文档：能自动填的全填，人的部分留空给提醒线去补。 */
export function buildHandoffDoc({
  at = new Date().toISOString(),
  reason = '',
  summary = '',
  sessionId = '',
  title = '',
  pct = null,
  tokens = 0,
  budget = DEFAULTS.budget,
  preset = '',
  presetSources = null,
  permission = '',
  lastOutput = '',
  readHint = '',
  chainName = '',
  chainIndex = 0,
  chainTotal = 0,
  scope = 'owner',
  cwd = '',
  model = '',
  links = [],
  annotatedLinks = [],
  subagents = [],
} = {}) {
  const ctxLine =
    pct == null
      ? '读不到（tokenMeter 没量）'
      : `${Number(tokens).toLocaleString('en-US')} / ${Number(budget).toLocaleString('en-US')} = ${pct}%`
  const tail = String(lastOutput || '').trim()
  // 三个来源各是什么，摆出来：header 是建会话那一刻的值，projcache 是实时值。
  const src = presetSources && typeof presetSources === 'object' ? presetSources : null
  const presetNote =
    src && (src.header || src.projcache) && (src.header || '') !== (src.projcache || '')
      ? `（实时值；header 里是建会话时的 ${src.header || '?'}）`
      : ''
  const sourcesRow = src
    ? `| 预设来源 | header=\`${src.header || '?'}\` / projcache=\`${src.projcache || '?'}\` / composed=\`${src.composed || '?'}\` |`
    : ''
  const subagentNotice = renderSubagentNotice(subagents)
  return [
    '# 接力交接（dsh-torch 写）',
    '',
    `- 时间：${at}`,
    `- 原因：${reason}`,
    `- 旧会话：\`${sessionId}\`${title ? `「${title}」` : '（未命名）'}`,
    `- 上下文：${ctxLine}`,
    `- 预设：${preset || '?'}${presetNote}`,
    `- 权限：${permission || '?'}`,
    ...(model ? [`- 模型：\`${model}\`（这一棒要起的）`] : []),
    `- 工作区：\`${cwd || '?'}\`（协议来源：${scope === 'stranger' ? '路人——未套用房主协议' : '房主'}）`,
    ...(chainName ? [`- 链路：${chainName}（第 ${chainIndex}/${chainTotal} 棒）`] : []),
    '',
    '## 附：脚本采集到的（不用手抄）',
    '',
    '| 项 | 值 |',
    '| --- | --- |',
    `| 上下文 | ${ctxLine} |`,
    `| 工作区 | \`${cwd || '?'}\` |`,
    `| 协议来源 | ${scope === 'stranger' ? '路人（未套用房主协议）' : '房主'} |`,
    ...(model ? [`| 模型（这一棒要起的） | \`${model}\` |`] : []),
    `| 旧会话 id（归档用） | \`${sessionId}\` |`,
    `| 会话名（接班人照抄） | \`${title || '(未命名)'}\` |`,
    ...(sourcesRow ? [sourcesRow] : []),
    `| 上一轮输出 | ${tail ? `见下节（${tail.length} 字）` : '读不到'} |`,
    `| 采集时间 | ${String(at).slice(0, 10)} |`,
    '',
    ...(subagentNotice ? [subagentNotice.trimEnd(), ''] : []),
    '## 上一轮最后一段输出（接手先读这个）',
    '',
    '> 旧会话最后说完的那段话，原样搬过来，不是摘要。',
    '',
    tail || '（插件没读到上一轮正文；去会话记录或项目笔记里找。）',
    '',
    '## 一、这一轮做了什么',
    '',
    String(summary || '').trim() ||
      '（插件不替你总结。旧会话到提醒线时该把这段写成 1~3 条；这里是占位，不是事实描述。）',
    '',
    '## 二、下一棒第一件事',
    '',
    String(readHint || '').trim() ||
      '1. 先接住上面「上一轮最后一段输出」，再按这个项目自己的启动约定接手（规则文件 / 架构说明 / 待办）。',
    '2. 挡路的先处理；不挡路的写进回话汇报，别当场修。',
    '',
    ...linkSection(links, annotatedLinks),
  ].join('\n')
}

/**
 * Issue #4：交接时或在途检查只允许「看得见的暂停」，不许静默把 subagent 停掉。
 * The same marker lets the deadline path append once when no notice was present
 * in the original handoff document.
 *
 * @param {Array<{id?: string, name?: string, path?: string, label?: string, mode?: string, depth?: number, hasChildren?: boolean}>} subagents
 * @param {{ deadlineAt?: string }} opts
 */
export function renderSubagentNotice(subagents = [], { deadlineAt = '' } = {}) {
  const rows = (Array.isArray(subagents) ? subagents : [])
    .filter((row) => row && typeof row === 'object' && (row.id || row.path || row.name || row.label))
  if (!rows.length && !deadlineAt) return ''
  const lines = [
    deadlineAt
      ? `## ⚠ 归档因在途 subagent 暂缓（${deadlineAt}）`
      : `## ⚠ 交接时仍有 ${rows.length} 个 subagent 在途`,
    '',
    deadlineAt
      ? '> deadline 已到，但旧会话里仍有 subagent 在运行；torch **没有强归档、也没有停掉它们**。归档留在 pending，等它们结束后走正常路径。'
      : '> torch 不会在 deadline 自动强归档旧会话；等这些 subagent 结束后才按正常路径归档，不会停掉它们。',
    '> 完成回报会回到旧会话，不会自动送进本接班会话；需要结果请去旧会话记录里取，别重复开工。',
    '',
  ]
  if (rows.length) {
    for (const row of rows) {
      const label = String(row.path || row.name || row.label || row.id || '(未命名)')
      const mode = String(row.mode || 'subagent')
      const depth = Number(row.depth) > 0 ? `，第 ${Number(row.depth)} 层` : ''
      const more = row.hasChildren === true ? '，还有下级' : ''
      lines.push(`- \`${label}\`（\`${String(row.id || '?')}\`，${mode}${depth}${more}）`)
    }
  } else {
    lines.push('- （具体名单没读到；先查旧会话里的 subagent 状态。）')
  }
  lines.push('', '<!-- dsh-torch:inflight-subagents -->', '')
  return lines.join('\n')
}

/** 「本轮链接清单」章节：自动采集的全集，旧会话标注过的加 ★。空清单也要说明，别让接班者以为没这一节。 */
function linkSection(links, annotatedLinks) {
  const list = Array.isArray(links) ? links.filter((x) => x && x.value) : []
  const annotated = (Array.isArray(annotatedLinks) ? annotatedLinks : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
  const keyOf = (s) => String(s || '').replace(/\\/g, '/').replace(/\s+/g, '').toLowerCase()
  const annotatedKeys = new Set(annotated.map(keyOf))
  const lines = [
    '## 附：本轮链接清单',
    '',
    '> ★ = 旧会话标注真正用过（优先）；清单内目标直接用，别重搜，清单外再搜。',
    '',
  ]
  if (!list.length && !annotated.length) {
    lines.push('（这一轮没采到链接。）', '')
    return lines
  }
  const shown = new Set()
  for (const item of list) {
    const key = keyOf(item.value)
    if (shown.has(key)) continue
    shown.add(key)
    const star = annotatedKeys.has(key) ? '★ ' : ''
    const anchor = item.anchor ? `#${item.anchor}` : ''
    lines.push(`- ${star}\`${item.value}${anchor}\``)
  }
  // 模型标注了但自动采集没抓到的：单独列出，别丢。
  for (const a of annotated) {
    const key = keyOf(a)
    if (shown.has(key)) continue
    shown.add(key)
    lines.push(`- ★ \`${a}\``)
  }
  lines.push('')
  return lines
}

/**
 * 接班 prompt。
 * @param readHint 启动时该读什么（每个项目不一样，由配置给）；不给就用通用说法。
 * @param registryPath 会话登记表（可选）。空 = 不提这一句。
 */
export function buildSuccessorPrompt({
  docPath = '',
  sessionId = '',
  title = '',
  pct = null,
  level = null,
  basis = '',
  warnPercent = DEFAULTS.warnPercent,
  hardPercent = DEFAULTS.hardPercent,
  archiveOld = true,
  registryPath = '',
  readHint = '',
  chainName = '',
  chainIndex = 0,
  chainTotal = 0,
  scope = 'owner',
  model = '',
} = {}) {
  // 没拿到标题就别改名——宁可留默认，也别把接班会话命名成一句兜底词。
  const name = String(title || '').trim()
  const lines = []
  // 1.7.0（CAPA-006）：说清是**哪条线**、按**什么口径**算的；拿不到数就直说拿不到，
  // 不许像以前那样一律写「到阈值线了」——不知道却说得像知道，比不说更坏。
  const lineName = level === 'warn' ? '动笔线' : level === 'hard' ? '硬线' : ''
  if (pct == null) {
    lines.push('【dsh-torch 接力】上一个会话该换棒了（这一轮没读到阈值与百分比）。')
  } else if (lineName) {
    const at = level === 'warn' ? warnPercent : hardPercent
    lines.push(`【dsh-torch 接力】上一个会话到${lineName}了（${pct}%，${basis ? `${basis}，` : ''}${lineName} ${at}%）。`)
  } else {
    // 知道百分比、但不知道是哪条线触发的（手动 handoff_now 就是这种）：别冒充「到线」。
    lines.push(`【dsh-torch 接力】上一个会话该换棒了（当时 ${pct}%${basis ? `，${basis}` : ''}；不是到线触发的）。`)
  }
  lines.push('')
  if (docPath) lines.push(`接力交接：${docPath}`)
  lines.push(`旧会话：\`${sessionId}\`${title ? `「${title}」` : ''}`)
  if (chainName) {
    lines.push(`链路：「${chainName}」第 ${chainIndex} 棒${chainTotal > chainIndex ? `（这一棒之后是第 ${chainIndex + 1}）` : ''}`)
    lines.push('只接这一条链；别的链上的会话不该动（`handoff_chains` 能看清自己在哪条链）。')
  }
  if (scope === 'stranger') {
    lines.push('这棒不在插件配置的那间屋子里：**没有房主协议**，按这个项目自己的规矩接手，不改任何别人的登记表。')
  }
  if (model) {
    lines.push(
      `模型：这一棒应该起在 \`${model}\`。顶栏不是它就先切回来——插件只能改「全局默认」这一道闸，可能没赶上。`,
    )
  }
  lines.push('')
  const firstRead =
    String(readHint || '').trim() || '读交接文档的「上一轮最后一段输出」，接住上下文；再按这个项目自己的启动约定接手。'
  lines.push(
    '1. ' +
      (sessionId
        ? `先调 \`handoff_wait({sessionId:'${sessionId}'})\`：它盯着旧会话，等它把这一轮说完、被插件归档之后才返回——别抢在它半句话里开始。等到之后再 ${firstRead}`
        : firstRead),
  )
  const step2 = []
  if (name) step2.push(`\`session_rename({title:'${name}'})\``)
  if (archiveOld) {
    step2.push(`\`session_archive({sessionId:'${sessionId}'})\`（插件通常已经替它归档了；还在役才补这一刀）`)
    if (String(registryPath || '').trim()) {
      step2.push(`在 \`${registryPath}\` 旧行标「已归档」、自己补「在役」`)
    }
  }
  lines.push('2. ' + (step2.join(' → ') || '（照旧：按项目规矩登记自己）'))
  lines.push('3. 回一句：接手完成 + 一句沿用上一轮的原话回执 + 一行「下一步」。')
  lines.push('')
  lines.push(
    '链接与文件：用交接文档末尾「本轮链接清单」里的（★ 优先），别重搜；清单外的再搜。',
  )
  lines.push('')
  lines.push('启动期间看到的问题：不挡路的写进回话汇报，别当场修；挡路的才动。')
  lines.push('')
  lines.push('（这一棒是插件在阈值处自动起的。）')
  return lines.join('\n')
}

/** 冒烟和日志都用它：说清楚「这一档会发生什么」，不掺判断。 */
export function planSteps(level, { autoStart = true, dryRun = false } = {}) {
  if (level === 'warn') return ['nudge: 提醒旧会话收尾并写交接']
  if (level === 'hard') {
    if (dryRun) return ['dryRun: 只写文档与日志，不起会话、不归档']
    const steps = ['write-doc']
    if (autoStart) steps.push('create-successor', 'copy-permission', 'archive-old (等这一轮结束后)')
    else steps.push('nudge: 到硬线但 autoStart=false，只提醒')
    return steps
  }
  return []
}
