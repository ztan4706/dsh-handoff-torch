// 纯逻辑：把 state.sessions 里的交接边拼成「会话链路」。
// 一条链 = 根（没有上一棒）→ … → 最后一棒；带 active 的那节就是此刻在役的。
//
// 为什么要它：
//   两条链可以同时活着——比如一条管依赖升级、一条管功能开发，各接各的棒。
//   没有链的概念时，接班的那个会话只看见一堆平的 session id，分不清自己接的是谁，
//   容易串到另一条链上去。链名与位置要能被看见、被查，而不只是记在人脑里。
//
// 这里只读 state 与一份「哪些会话已归档」的名单，不碰 DSH；index.js 负责把 metaOf、
// archived 接到 projcache / workspace.json 上。

/** 取一行的交接边（没有就成了链尾）。 */
function edgeOf(row) {
  if (!row || typeof row !== 'object') return null
  const h = row.handoff
  if (!h || typeof h !== 'object' || !h.to) return null
  const to = String(h.to)
  return {
    to,
    at: String(h.at || row.handedAt || ''),
    docPath: String(h.docPath || ''),
    pct: Number.isFinite(Number(h.pct ?? row.lastPct)) ? Number(h.pct ?? row.lastPct) : null,
    tokens: Number.isFinite(Number(h.tokens)) ? Number(h.tokens) : null,
  }
}

function numberOrNull(v) {
  return Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null
}

/** `session-13b65bbf-…` → `13b65bbf`：最短能认出来的那一段。 */
export function shortCode(sessionId) {
  return String(sessionId || '')
    .replace(/^session-/, '')
    .slice(0, 8)
}

/**
 * @param {Record<string, any>} sessions  state.sessions
 * @param {(sessionId: string) => {title?: string, preset?: string}} metaOf  标题/预设的来源（projcache）
 * @param {{archived?: Set<string> | string[]}} [options]  已归档的会话 id（workspace.json 那份名单）
 * @returns {{chains: Array<any>, bySession: Record<string, string>}}
 */
export function buildChains(sessions = {}, metaOf = () => ({}), options = {}) {
  const rows = sessions && typeof sessions === 'object' && !Array.isArray(sessions) ? sessions : {}
  const archived =
    options.archived instanceof Set
      ? options.archived
      : new Set(Array.isArray(options.archived) ? options.archived.map(String) : [])

  const ids = new Set(Object.keys(rows))
  const edges = new Map()
  for (const [id, row] of Object.entries(rows)) {
    const e = edgeOf(row)
    if (!e || e.to === id) continue
    edges.set(id, e)
    ids.add(e.to) // 接班那一棒可能还没有自己的行（它还没收过尾）
  }

  const incoming = new Map()
  for (const [from, e] of edges) if (!incoming.has(e.to)) incoming.set(e.to, from)

  const metaCache = new Map()
  const meta = (id) => {
    if (!metaCache.has(id)) {
      let m = {}
      try {
        m = metaOf(id) || {}
      } catch {
        m = {}
      }
      metaCache.set(id, m && typeof m === 'object' ? m : {})
    }
    return metaCache.get(id)
  }

  const buildNode = (id) => {
    const row = rows[id] || {}
    const m = meta(id)
    const edge = edges.get(id) || null
    const prev = incoming.get(id) || ''
    const prevEdge = prev ? edges.get(prev) : null
    const isArchived = archived.has(id)
    return {
      sessionId: id,
      code: shortCode(id),
      title: String(m.title || row.title || '').trim(),
      preset: String(m.preset || row.preset || '').trim(),
      // archived 优先：整条链都归档了，尾巴不能还挂着「在役」。
      status: isArchived ? 'archived' : edge ? 'handed' : 'active',
      pct: edge ? edge.pct : numberOrNull(row.lastPct),
      tokens: edge ? edge.tokens : null,
      at: edge ? edge.at : String(row.handedAt || row.updatedAt || ''),
      // 交接自 / 交接给：两端都用短码，时间用那一次交接的时间。
      fromId: prev,
      fromCode: prev ? shortCode(prev) : '',
      fromAt: prevEdge ? prevEdge.at : '',
      toId: edge ? edge.to : '',
      toCode: edge ? shortCode(edge.to) : '',
      docPath: edge ? edge.docPath : '',
      to: edge ? edge.to : '',
    }
  }

  const used = new Set()
  const chains = []
  const roots = [...ids].filter((id) => !incoming.has(id)).sort()
  for (const root of roots) {
    if (used.has(root)) continue
    const nodes = []
    let cur = root
    let guard = 0
    while (cur && !used.has(cur) && guard < 500) {
      guard += 1
      used.add(cur)
      nodes.push(buildNode(cur))
      cur = edges.get(cur)?.to || ''
    }
    // 只有一根、且没有接力过的不算链——那是还没开始跑的会话，别占版面。
    if (nodes.length < 2) continue
    // 链名只用一个名字：**跟最新一棒走**。
    // 2026-12-05 房东：「会话名字变更没必要在交接链中显示」——
    // 以前写成「旧名 → 新名」，改一次名链名就跟着变长；现在用链尾（在役那一棒）的标题，
    // 旧棒改过名不影响链的称呼，看的是这条链现在叫什么。
    const titles = nodes.map((n) => n.title).filter(Boolean)
    const name = !titles.length ? '未命名链路' : nodes[nodes.length - 1].title || titles[titles.length - 1] || titles[0]
    const last = nodes[nodes.length - 1]
    chains.push({
      id: root,
      name,
      nodes,
      startedAt: nodes[0].at || '',
      updatedAt: nodes.map((n) => n.at).filter(Boolean).sort().pop() || '',
      active: last.status !== 'archived',
      head: last.sessionId,
      archivedAll: nodes.every((n) => n.status === 'archived'),
    })
  }

  chains.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return String(b.updatedAt).localeCompare(String(a.updatedAt))
  })

  const bySession = {}
  for (const c of chains) for (const n of c.nodes) bySession[n.sessionId] = c.id
  return { chains, bySession }
}

/** 某个会话在链里的位置：{chainId, name, index（从 1 起）, total, node}；不在链里返回 null。 */
export function positionInChain(built, sessionId) {
  const id = String(sessionId || '')
  if (!id) return null
  const chainId = built?.bySession?.[id]
  if (!chainId) return null
  const chain = (built.chains || []).find((c) => c.id === chainId)
  if (!chain) return null
  const index = chain.nodes.findIndex((n) => n.sessionId === id)
  if (index < 0) return null
  return { chainId, name: chain.name, index: index + 1, total: chain.nodes.length, node: chain.nodes[index] }
}

/**
 * 会话引用 → 全 id。认全 id，也认 8 位短码（`13b65bbf` 或 `session-13b65bbf`）。
 * 还没收过尾的接班（state 里没有它的行）只能用全 id —— 短码没法从 state 里查出来。
 */
export function resolveSessionRef(sessions, ref) {
  const rows = sessions && typeof sessions === 'object' ? sessions : {}
  const s = String(ref || '').trim()
  if (!s) throw new Error('会话 id 不能为空')
  if (Object.prototype.hasOwnProperty.call(rows, s)) return s
  const code = shortCode(s)
  const hits = Object.keys(rows).filter((k) => shortCode(k) === code)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) throw new Error(`短码 ${code} 对上了 ${hits.length} 个会话，给全 id`)
  if (/^session-[0-9a-f-]{30,40}$/i.test(s)) return s
  throw new Error(`state 里没有这个会话：${s}`)
}

/**
 * 把一个会话的「下一棒」改指到别处 —— 接班撞车之后用来把断掉的链接回去。
 *
 * 为什么需要（2026-12-04 真事）：旧会话到线时自己排了一个接班（schedule），
 * dsh-torch 又按 autoStart 起了另一个；记录下来的边指向后者，后者一归档，
 * 真正在役的那一棒就没有上一棒，chain 视图里整条链停在「全归档」上。
 * 边是唯一真相，所以修也只能修在边上。
 *
 * @returns {{fromId: string, toId: string, previous: string, unchanged: boolean}}
 */
export function relinkHandoff(sessions, { from, to, note = '', at = '' } = {}) {
  const rows = sessions && typeof sessions === 'object' ? sessions : {}
  const fromId = resolveSessionRef(rows, from)
  const toId = resolveSessionRef(rows, to)
  if (fromId === toId) throw new Error('from 和 to 是同一个会话')

  const prev = rows[fromId]?.handoff && typeof rows[fromId].handoff === 'object' ? { ...rows[fromId].handoff } : {}
  if (prev.to && String(prev.to) === toId) {
    return { fromId, toId, previous: toId, unchanged: true }
  }

  // 防环：从 to 往下走，走回 from 就是成环了
  let cur = toId
  for (let i = 0; i < 500 && cur; i += 1) {
    if (cur === fromId) throw new Error(`会把链路绕成环：${toId} 往下又回到 ${fromId}`)
    cur = rows[cur]?.handoff?.to || ''
  }
  // 一棒只能有一个上一棒，否则拼链时会丢边（buildChains 的 incoming 只留第一条）
  for (const [id, row] of Object.entries(rows)) {
    if (id === fromId) continue
    if (row?.handoff?.to === toId) throw new Error(`${toId} 已经有上一棒 ${id}，先把那条边改掉`)
  }

  const row = rows[fromId] || (rows[fromId] = {})
  const now = at || new Date().toISOString()
  row.handoff = {
    ...prev,
    to: toId,
    at: prev.at || now,
    relinkedAt: now,
    ...(note ? { relinkNote: String(note).slice(0, 200) } : {}),
  }
  if (!row.handedAt) row.handedAt = now
  return { fromId, toId, previous: String(prev.to || ''), unchanged: false }
}
