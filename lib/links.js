// 纯逻辑：从源会话的消息历史里抽「链接」+ 统计工具调用次数。不碰 DSH，node --test 直接能跑。
//
// 为什么需要（2026-12-19 房东）：
//   · 交接后接班者把本轮已经搜到 / 读过的 URL、文件再搜一遍，白花 token；
//   · 「这条链最常用哪些工具」没有数据依据，瘦预设该留什么该摘什么全靠猜。
// 这两份材料都在 agent.session.deriveMessages() 里——交接那一刻脚本直接采，
// 源会话零额外 token，接班者从交接文档里直接用。
//
// 消息形状（dsh-session surface 投影）：{ role, content }，content 是字符串或块数组；
// 块可能是 { type:'text', text }，也可能是工具调用块（名字段在不同形状里叫
// name / toolName / tool.name）。这里**不赌具体字段名**：通用扫描 + 尽力取字段，
// 形状漂移时退化为「少采一点」，不会炸。

/** 去掉 URL 尾随的常见标点（不吃掉路径里合法的字符）。 */
function trimUrlTail(raw) {
  let s = String(raw || '')
  while (s.length && /[.,;:!?)\]}'"，。；：！？）】》」』]/.test(s[s.length - 1])) s = s.slice(0, -1)
  return s
}

const URL_RE = /https?:\/\/[^\s<>"'`|，。；：！？（）【】《》「」『』]+/g
// Path tokens in body text: an absolute Windows path (drive letter) or a relative
// path with at least one directory separator (`项目\规则.md`; prevents "1.0.0:2"
// from being taken as a path).
//
// 1.12.0 hotfix (2026-12-19): the previous forms nested `[^...]+` inside `(...)+`,
// which backtracks exponentially on long paths without a `#L` match (a 4 KB
// handoff_wait result hung extractLinks for minutes). SEG excludes both
// separators and ':' so every segment has exactly one spelling -> linear.
const SEG = '[^\\s<>"\'`|，。；：！？（）【】《》「」『』\\\\/#]'
const PATH = `(?:[A-Za-z]:[\\\\/]|(?:${SEG}+[\\\\/])+)(?:${SEG}+[\\\\/])*${SEG}*`
/** 正文里的 `路径#Lnn` / `路径#Lnn-Lmm` 行锚点。 */
const ANCHOR_HASH_RE = new RegExp(`(${PATH})#L(\\d+)(?:-L(\\d+))?`, 'g')
/** 正文里的 `路径.ext:nn` 行锚点（只认带扩展名的，免得把「10:24」当路径）。 */
const ANCHOR_COLON_RE = new RegExp(`(${PATH}\\.[A-Za-z0-9]{1,8}):(\\d+)`, 'g')
/** 正文里的 Windows 盘符绝对路径（带扩展名）。POSIX 绝对路径太容易误报，不在这里裸抽。 */
const PLAIN_PATH_RE = /[A-Za-z]:[\\/][^\s<>"'`|，。；、（）【】《》「」『』]+\.[A-Za-z0-9]{1,8}/g

const FILE_INPUT_KEYS = ['file_path', 'path', 'file']

/**
 * 1.12.0 修正（审核 P1-A）：真实 deriveMessages() 的 tool-call 块是
 *   { type: 'tool-call', name, arguments: '{"file_path":"H:\\\\..."}' }
 * —— arguments 是 JSON 字符串，不是对象。旧码只认 input/args 是对象，
 * 于是 read 的 offset/limit 行锚点、skill/<name> 在生产里全没生效。
 * 这里两种形状都吃：对象直接用，字符串 JSON.parse；解析失败返回 null（不炸）。
 */
function parseArgs(input) {
  if (!input) return null
  if (typeof input === 'string') {
    const s = input.trim()
    if (!s || (s[0] !== '{' && s[0] !== '[')) return null
    try {
      const v = JSON.parse(s)
      return v && typeof v === 'object' ? v : null
    } catch {
      return null
    }
  }
  return typeof input === 'object' ? input : null
}

/** 1.12.0 修正（审核 P1-B）：JSON 文本里的 `H:\\\\鲸屋\\\\...` 收成 `H:\鲸屋\...`，否则同一文件认不出。 */
function cleanPath(raw) {
  let v = String(raw || '').trim()
  if (v && !v.startsWith('\\\\') && !v.startsWith('//')) v = v.replace(/\\{2,}/g, '\\').replace(/\/{2,}/g, '/')
  return v
}

/** 从工具调用块里尽力拿工具名；skill 调用细化成 skill/<技能名>。拿不到返回空串。 */
export function toolCallNameOf(block) {
  if (!block || typeof block !== 'object') return ''
  let name = String(block.name || block.toolName || '').trim()
  if (!name && block.tool && typeof block.tool === 'object') name = String(block.tool.name || '').trim()
  if (!name) return ''
  if (name === 'skill') {
    const input = parseArgs(block.input || block.args || block.arguments || block.params)
    const skill = input && typeof input === 'object' ? String(input.name || input.skill || '').trim() : ''
    if (skill) return `skill/${skill}`
  }
  return name
}

function fileKeyOf(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/**
 * 从消息历史里抽链接清单：URL + 本地文件路径（能定位到行就带 #L 锚点）。
 * @param messages deriveMessages() 的返回值（{role, content}[]）
 * @param {{max?: number, maxBlockChars?: number}} [opts]
 *   max：清单上限（默认 20）；maxBlockChars：单个块超过这个字符数就跳过
 *   （那是文件正文倾倒，不是链接查找；默认 32768）。
 * @returns {Array<{kind: 'url'|'file', value: string, source: string, anchor?: string}>}
 */
export function extractLinks(messages, { max = 20, maxBlockChars = 32_768 } = {}) {
  const limit = Math.max(1, Number(max) > 0 ? Number(max) : 20)
  const cap = Math.max(1024, Number(maxBlockChars) > 0 ? Number(maxBlockChars) : 32_768)
  // 1.12.0 修正（审核 P2-C）：旧码「先到先得」——早期读到的一堆历史文档把 20 个名额占满，
  // 后面真正用到的反而被截掉。改成池子按「最近一次出现」排序，最后取最近 limit 条；
  // 重复出现会挪到末尾（最近用过的优先），同行锚点仍可升级已有条目。
  const pool = new Map() // 'u:<value>' / 'f:<key>' -> entry，Map 的插入序就是最近出现序

  const addUrl = (raw, source) => {
    const value = trimUrlTail(raw)
    if (!value) return
    const key = 'u:' + value
    if (pool.has(key)) {
      const prev = pool.get(key)
      pool.delete(key)
      pool.set(key, prev)
      return
    }
    pool.set(key, { kind: 'url', value, source })
  }

  const addFile = (raw, source, anchor = '') => {
    const value = cleanPath(raw)
    const key = fileKeyOf(value)
    if (!key) return
    const k = 'f:' + key
    const existing = pool.get(k)
    if (existing) {
      pool.delete(k)
      pool.set(k, existing)
      // 同一路径：后到的更精确位置（#L 锚点）覆盖粗略记录。
      if (anchor && !existing.anchor) {
        existing.anchor = anchor
        existing.source = source
      }
      return
    }
    const entry = { kind: 'file', value, source }
    if (anchor) entry.anchor = anchor
    pool.set(k, entry)
  }

  const scanToolInput = (input, source) => {
    if (!input || typeof input !== 'object') return
    for (const key of FILE_INPUT_KEYS) {
      const p = input[key]
      if (typeof p !== 'string' || !p.trim()) continue
      const offset = Number(input.offset)
      const limitArg = Number(input.limit)
      let anchor = ''
      if (Number.isFinite(offset) && offset > 0) {
        anchor =
          Number.isFinite(limitArg) && limitArg > 0
            ? `L${offset}-L${offset + limitArg - 1}`
            : `L${offset}`
      }
      addFile(p, source, anchor)
    }
  }

  const scanText = (text, source) => {
    const s = String(text || '')
    if (!s) return
    // 1.12.0 修正（审核 P2-F）：真实 tool/result 的正文是 {type:'text', text} 块（读大文件就是几千上万字），
    // 旧码的 maxBlockChars 只管非 text 块的 JSON.stringify，把这种正文整段扫了。这里补上闸。
    if (s.length > cap) return
    for (const m of s.matchAll(URL_RE)) addUrl(m[0], source)
    // 1.12.0 修正（审核 P1-B）：先把 URL 整段遮成空格再找路径——否则
    // http://127.0.0.1:8086 会被相对路径正则从 'p://...' 处截出假文件 p://127.0.0.1#L8086。
    const masked = s.replace(URL_RE, (u) => ' '.repeat(u.length))
    for (const m of masked.matchAll(ANCHOR_HASH_RE)) {
      addFile(m[1], source, m[3] ? `L${m[2]}-L${m[3]}` : `L${m[2]}`)
    }
    for (const m of masked.matchAll(ANCHOR_COLON_RE)) addFile(m[1], source, `L${m[2]}`)
    for (const m of masked.matchAll(PLAIN_PATH_RE)) addFile(m[0], source)
  }

  const scanBlock = (block, source) => {
    if (typeof block === 'string') {
      scanText(block, source)
      return
    }
    if (!block || typeof block !== 'object') return
    if (String(block.type || '') === 'text' && typeof block.text === 'string') {
      scanText(block.text, source)
      return
    }
    // 工具调用 / 工具结果块：先从结构化参数拿文件路径+行号，再整块扫 URL。
    const name = toolCallNameOf(block)
    const label = name || source
    scanToolInput(parseArgs(block.input || block.args || block.arguments || block.params), label)
    let serialized = ''
    try {
      serialized = JSON.stringify(block)
    } catch {
      return
    }
    if (serialized.length > cap) return
    for (const m of serialized.matchAll(URL_RE)) addUrl(m[0], label)
  }

  for (const m of Array.isArray(messages) ? messages : []) {
    const role = String(m?.role || '')
    const base = role === 'assistant' ? '对话' : role === 'user' ? '用户消息' : role === 'tool' ? '工具结果' : '系统'
    const content = m?.content
    if (typeof content === 'string') {
      scanText(content, base)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) scanBlock(block, base)
  }
  const all = [...pool.values()]
  return all.length > limit ? all.slice(-limit) : all
}

/**
 * 统计消息历史里各工具被调用了多少次。
 * 主路：assistant 消息里的工具调用块；整份历史一个块都没认出时，
 * 退到按 tool/result 消息的 toolName 数（形状漂移时的兜底，避免整段归零）。
 * @returns {Array<{name: string, count: number}>} 按次数降序。
 */
export function countToolCalls(messages) {
  const list = Array.isArray(messages) ? messages : []
  const counts = new Map()
  let blockHits = 0
  for (const m of list) {
    const content = m?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      const name = toolCallNameOf(block)
      if (!name) continue
      counts.set(name, (counts.get(name) || 0) + 1)
      blockHits += 1
    }
  }
  if (blockHits === 0) {
    for (const m of list) {
      if (String(m?.role || '') !== 'tool') continue
      const name = String(m?.toolName || m?.name || '').trim()
      if (!name) continue
      counts.set(name, (counts.get(name) || 0) + 1)
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}
