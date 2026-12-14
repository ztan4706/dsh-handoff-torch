// dsh-torch 客户端半端（浏览器侧，classic script，由 DSH 的模块加载器领走）。
//
// 三处挂载：
//   1. 对话区 tab「交接链」（`conversation.view`，order 21）：看当前会话落在哪条链、第几棒。
//   2. 设置 →「交接链路」：同一块板子，审计全部链。
//   3. 状态栏角标（`conversation.composer.dock`）：读 host 送来的投影 `handoff`，显示离交接线多远。
// 数据只走同源 `/api/dsh-torch`，客户端不碰文件系统、不折事件。
window.__ModuleLoader__.load({
  id: 'dsh-handoff-torch',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/api/dsh-torch'
    const POLL_MS = 15000

    const jfetch = async (p, init) => {
      const res = await fetch(API + p, {
        credentials: 'same-origin',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
        ...init,
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status)
      return data
    }
    const jget = (p) => jfetch(p)
    const jpost = (p, body) => jfetch(p, { method: 'POST', body: JSON.stringify(body || {}) })

    // 归档后把对话焦点递给接班会话（1.8.0 / CHG-TORCH-2604）。
    // 只有「正在看旧会话」的那一端才跳：别的端不跳，人停在别的面板也不跳。
    const FOCUS_GRACE_MS = 4000
    const FOCUS_POLL_MS = 1200
    const focus = { id: '', timer: null }
    const markFocus = (id) => {
      if (!id) return
      focus.id = id
      if (focus.timer) {
        clearTimeout(focus.timer)
        focus.timer = null
      }
    }
    const releaseFocus = (id) => {
      if (focus.id !== id) return
      if (focus.timer) clearTimeout(focus.timer)
      // 归档那一瞬间会先卸挂再回默认页，立刻清空就判不到「人在旧会话上」了。
      focus.timer = setTimeout(() => {
        if (focus.id === id) focus.id = ''
      }, FOCUS_GRACE_MS)
    }

    // 竖排时间线：在役在最上面，往下越来越旧。
    // 横排到十几棒就得左右拖，几十棒时一条线拖出去几屏；竖排跟聊天记录一样往下滚。
    const CSS = `
      [data-hoff-page]{display:flex;flex-direction:column;gap:12px;max-width:960px;padding:2px 2px 12px}
      [data-hoff-tab]{box-sizing:border-box;height:100%;overflow:auto;padding:14px 16px 18px}
      [data-hoff-top]{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      [data-hoff-note]{font-size:13px;line-height:19px;font-weight:700;letter-spacing:.01em;
        color:var(--dsw-alias-label-primary,#e8eaed)}
      [data-hoff-btn]{padding:4px 9px;border-radius:7px;font:inherit;font-size:11.5px;cursor:pointer;
        border:1px solid var(--dsw-alias-bg-layer-3,rgba(255,255,255,.16));
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));color:inherit}
      [data-hoff-card]{display:flex;flex-direction:column;gap:2px;padding:10px 12px 6px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));
        box-shadow:inset 0 0 0 1px rgba(226,231,240,.10),inset 0 0 24px rgba(226,231,240,.055)}
      [data-hoff-card][data-current="1"]{box-shadow:inset 0 0 0 1px rgba(47,158,95,.45),
        inset 0 0 24px rgba(226,231,240,.055),inset 0 0 30px rgba(47,158,95,.10)}
      [data-hoff-list]{display:flex;flex-direction:column;gap:2px}
      [data-hoff-head]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-bottom:2px}
      [data-hoff-head][data-clickable="1"]{cursor:pointer;user-select:none}
      [data-hoff-caret]{flex:none;width:12px;color:var(--dsw-alias-label-tertiary,#9aa0a6);font-size:10px}
      [data-hoff-name]{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
      [data-hoff-meta]{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
        font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-hoff-headnote]{display:flex;align-items:center;margin-left:auto;min-width:0;flex:0 1 260px}
      [data-hoff-input]{box-sizing:border-box;width:100%;padding:3px 8px;border-radius:7px;font:inherit;
        font-size:11.5px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10));color:inherit;
        border:1px solid transparent}
      [data-hoff-input]:hover{border-color:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.14))}
      [data-hoff-input]:focus{outline:none;border-color:var(--dsw-alias-accent,rgba(88,132,255,.5));
        background:var(--dsw-alias-bg-layer-1,transparent)}
      [data-hoff-rows]{display:flex;flex-direction:column}
      [data-hoff-row]{display:grid;grid-template-columns:14px minmax(0,1fr);gap:8px;cursor:pointer;
        padding:4px 6px 4px 0;border-radius:8px;align-items:center}
      [data-hoff-row]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
      [data-hoff-railcol]{position:relative;display:flex;justify-content:center;align-self:stretch}
      [data-hoff-railcol]:before{content:'';position:absolute;top:0;bottom:0;width:1px;
        background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.16))}
      [data-hoff-row][data-first="1"] [data-hoff-railcol]:before{top:50%}
      [data-hoff-row][data-last="1"] [data-hoff-railcol]:before{bottom:50%}
      [data-hoff-dot]{position:relative;width:9px;height:9px;border-radius:50%;margin-top:0;align-self:center;
        border:1.5px solid var(--dsw-alias-label-tertiary,#9aa0a6);
        background:var(--dsw-alias-bg-layer-1,transparent);z-index:1}
      [data-hoff-row][data-status="active"] [data-hoff-dot]{border-color:#2f9e5f;background:#2f9e5f;
        box-shadow:0 0 0 3px rgba(47,158,95,.16)}
      [data-hoff-row][data-status="handed"] [data-hoff-dot]{background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.35))}
      [data-hoff-row][data-status="archived"] [data-hoff-dot]{opacity:.55}
      [data-hoff-line]{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;min-width:0}
      [data-hoff-code]{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;
        font-weight:600;color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-hoff-row][data-status="active"] [data-hoff-code]{color:#2f9e5f}
      [data-hoff-badge]{font-size:10.5px;padding:0 6px;border-radius:6px;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-hoff-badge][data-tone="here"]{color:#2f9e5f;box-shadow:inset 0 0 0 1px rgba(47,158,95,.5)}
      [data-hoff-links]{display:flex;gap:12px;flex-wrap:wrap;
        font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-hoff-links] b{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
        font-weight:600;color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-hoff-empty]{font-size:12px;color:var(--dsw-alias-label-tertiary,#9aa0a6);
        padding:10px 12px;border-radius:9px;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.08))}
      [data-hoff-msg]{font-size:11.5px;line-height:17px;padding:7px 9px;border-radius:8px;white-space:pre-wrap;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.10))}
      [data-hoff-msg][data-tone="err"]{color:#d4553f}
      [data-hoff-thr]{display:flex;align-items:flex-start;gap:18px;flex-wrap:wrap;padding:4px 0 8px;
        font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-hoff-thr-main]{flex:1 1 380px;min-width:0;display:flex;flex-direction:column;gap:2px}
      [data-hoff-thr-side]{flex:0 1 230px;min-width:0;display:flex;flex-direction:column;gap:4px}
      [data-hoff-thr-head]{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:2px}
      [data-hoff-thr-title]{color:var(--dsw-alias-label-secondary,#c9ccd1);font-weight:600;font-size:12px}
      [data-hoff-thr-row]{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
      [data-hoff-thr-label]{flex:none;min-width:36px}
      [data-hoff-seg]{display:flex;gap:4px;flex-wrap:wrap}
      [data-hoff-rows] [data-hoff-seg]{padding:2px 0 6px}
      [data-hoff-btn][data-on="1"]{border-color:rgba(88,132,255,.55);background:rgba(88,132,255,.16);
        color:#b9c8ff;font-weight:600}
      [data-hoff-titlefrom]{font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);font-style:italic}
      [data-hoff-hint]{opacity:.82}
      [data-hoff-thr-actions]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:3px}
      [data-hoff-help]{display:flex;flex-direction:column;gap:6px;font-size:11.5px;line-height:17px}
      [data-hoff-help-row]{display:grid;grid-template-columns:76px minmax(0,1fr);gap:8px}
      [data-hoff-help-k]{color:var(--dsw-alias-label-tertiary,#9aa0a6)}
      [data-hoff-help-table]{display:flex;flex-direction:column;gap:3px;padding:7px 10px;border-radius:8px;
        background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.10));
        font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;
        color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-hoff-num]{box-sizing:border-box;width:46px;padding:2px 6px;border-radius:6px;font:inherit;
        font-size:11.5px;text-align:right;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10));
        color:inherit;border:1px solid transparent}
      [data-hoff-num]:hover{border-color:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.14))}
      [data-hoff-num]:focus{outline:none;border-color:var(--dsw-alias-accent,rgba(88,132,255,.5))}
      [data-hoff-select]{box-sizing:border-box;max-width:240px;padding:2px 6px;border-radius:6px;font:inherit;
        font-size:11.5px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10));color:inherit;
        border:1px solid transparent;cursor:pointer;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.16),inset 0 0 10px rgba(255,255,255,.05)}
      [data-hoff-select]:hover{border-color:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.14))}
      [data-hoff-select]:focus{outline:none;border-color:var(--dsw-alias-accent,rgba(88,132,255,.5))}
      /* 收尾=橙黄，硬线=橙红：一眼分清哪个是提醒线、哪个是强制线 */
      [data-hoff-num][data-tone="warn"]{border-color:rgba(245,166,35,.55);background:rgba(245,166,35,.12);
        color:#ffc44d;font-weight:600}
      [data-hoff-num][data-tone="warn"]:hover{border-color:rgba(245,166,35,.85)}
      [data-hoff-num][data-tone="warn"]:focus{outline:none;border-color:#f5a623;
        box-shadow:0 0 0 2px rgba(245,166,35,.22)}
      [data-hoff-num][data-tone="hard"]{border-color:rgba(255,90,60,.55);background:rgba(255,90,60,.12);
        color:#ff7a5c;font-weight:600}
      [data-hoff-num][data-tone="hard"]:hover{border-color:rgba(255,90,60,.85)}
      [data-hoff-num][data-tone="hard"]:focus{outline:none;border-color:#ff5a3c;
        box-shadow:0 0 0 2px rgba(255,90,60,.22)}
      [data-hoff-warn]{color:#d4553f}
      [data-hoff-backdrop]{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.38);
        display:flex;align-items:center;justify-content:center;padding:24px}
      [data-hoff-dialog]{box-sizing:border-box;width:min(420px,100%);display:flex;flex-direction:column;gap:10px;
        padding:16px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#24262a);
        box-shadow:0 18px 48px rgba(0,0,0,.45)}
      [data-hoff-dialog-title]{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
      [data-hoff-dialog-body]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c9ccd1)}
      [data-hoff-dialog-actions]{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
    `

    const pad = (n) => String(n).padStart(2, '0')
    const fmtAt = (iso) => {
      if (!iso) return '-'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16)
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /** 窗口大小写成 1M / 512k / 200k 这种，卡片上标清楚「这条链的分母是多少」。 */
    const fmtWindow = (n) => {
      const v = Number(n) || 0
      if (v >= 1048576) return Math.round((v / 1048576) * 10) / 10 + 'M'
      if (v >= 1024) return Math.round(v / 1024) + 'k'
      return v ? String(v) : '—'
    }

    // ------------------------------------------------------------ 状态栏角标
    function HandoffPercent(props) {
      const sid = typeof props.sessionId === 'string' ? props.sessionId : ''
      React.useEffect(() => {
        if (!sid) return undefined
        markFocus(sid)
        return () => releaseFocus(sid)
      }, [sid])
      let view
      try {
        view = typeof props.useProjection === 'function' ? props.useProjection('handoff') : undefined
      } catch {
        view = undefined
      }
      if (!view || typeof view.pct !== 'number') return null
      const warn = view.level === 'warn' || view.level === 'hard'
      return h(
        'span',
        {
          title: `handoff 判定：${view.tokens} tokens（${view.pct}%）`,
          style: {
            fontSize: '12px',
            lineHeight: '18px',
            whiteSpace: 'nowrap',
            opacity: warn ? 1 : 0.72,
            fontWeight: warn ? 600 : 400,
          },
        },
        `handoff ${view.pct}%`,
      )
    }

    // ------------------------------------------------------------ 链上的一行（一个会话）
    function ChainRow({ node, index, total, here, onActivate }) {
      // 1.4.0：时间和百分比只留一份，按「交接自 / 交接给 / 上下文」排在同一行。
      // 以前「交出 12-06 22:55」和「交接给 x · 12-06 22:55」把同一个时间写了两遍。
      const when = (iso) => (iso ? fmtAt(iso) : '—')
      const titleChange =
        node.titleFrom && node.title ? `（“${node.titleFrom}”→“${node.title}”）` : ''
      return h(
        'div',
        {
          'data-hoff-row': '',
          'data-status': node.status,
          'data-first': index === 0 ? '1' : undefined,
          'data-last': index === total - 1 ? '1' : undefined,
          title: `${node.sessionId}${node.title ? ` · ${node.title}` : ''}${node.status === 'archived' ? '（已归档）' : ''}`,
          onClick: () => onActivate(node),
        },
        h('div', { 'data-hoff-railcol': '' }, h('span', { 'data-hoff-dot': '' })),
        h(
          'div',
          { 'data-hoff-line': '' },
          h('span', { 'data-hoff-code': '' }, node.code || node.sessionId),
          here ? h('span', { 'data-hoff-badge': '', 'data-tone': 'here' }, '当前会话') : null,
          h(
            'span',
            { 'data-hoff-links': '' },
            `交接自：${node.fromCode ? when(node.fromAt) : '—'}；`,
            `交接给：${node.toCode ? when(node.at) : '—'}；`,
            `上下文：${node.pct == null ? '—' : node.pct + '%'}`,
          ),
          titleChange ? h('span', { 'data-hoff-titlefrom': '' }, titleChange) : null,
        ),
      )
    }

    function ArchivedDialog({ node, onClose, onUnarchive }) {
      if (!node) return null
      return h(
        'div',
        { 'data-hoff-backdrop': '', onClick: onClose },
        h(
          'div',
          { 'data-hoff-dialog': '', onClick: (e) => e.stopPropagation() },
          h('div', { 'data-hoff-dialog-title': '' }, '这个会话已经归档'),
          h(
            'div',
            { 'data-hoff-dialog-body': '' },
            `${node.code || node.sessionId}${node.title ? ` · ${node.title}` : ''} 已经归档，不能直接打开。`,
            '取消归档会把它放回侧栏，然后自动打开这个会话。',
          ),
          h(
            'div',
            { 'data-hoff-dialog-actions': '' },
            h('button', { 'data-hoff-btn': '', onClick: onClose }, '知道了'),
            h('button', { 'data-hoff-btn': '', onClick: onUnarchive }, '取消归档并打开会话'),
          ),
        ),
      )
    }

    // ------------------------------------------------------------ 链路板
    function ChainsBoard({ sessionId, variant, openSession, unarchiveSession }) {
      const [snap, setSnap] = React.useState({ loading: true, error: null, data: null })
      const [dialogNode, setDialogNode] = React.useState(null)
      const [openKeys, setOpenKeys] = React.useState(() => new Set())
      const [helpOpen, setHelpOpen] = React.useState(false)
      // 1.4.1：显不显示全部，每条链各记各的（存 state.chainSettings[链].viewMode）。
      const [resetAllOpen, setResetAllOpen] = React.useState(false)
      const [resetBusy, setResetBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
          const data = await jget('/chains' + q)
          setSnap({ loading: false, error: null, data })
        } catch (err) {
          setSnap((prev) => ({ loading: false, error: String(err?.message ?? err), data: prev.data }))
        }
      }, [sessionId])

      React.useEffect(() => {
        let alive = true
        const run = () => {
          if (alive) load()
        }
        run()
        const timer = setInterval(run, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [load])

      const activate = (node) => {
        if (node.status === 'archived') {
          setDialogNode(node)
          return
        }
        try {
          openSession?.(node.sessionId)
        } catch {
          /* 打不开就算了，不炸整块板子 */
        }
      }

      const unarchiveAndOpen = async () => {
        const node = dialogNode
        setDialogNode(null)
        if (!node) return
        try {
          await unarchiveSession?.(node.sessionId)
          setTimeout(() => {
            try {
              openSession?.(node.sessionId)
            } catch {
              /* ignore */
            }
            load()
          }, 350)
        } catch {
          /* 取消归档失败：什么都不做，列表下一次轮询会自己回真值 */
        }
      }

      const saveChainNote = async (chainId, text) => {
        try {
          await jpost('/note', { chainId, text })
          load()
        } catch {
          /* 存不上就等下一轮轮询把原值读回来 */
        }
      }

      const saveThresholds = async (chainId, vals) => {
        await jpost('/thresholds', { chainId, ...vals })
        load()
      }

      const saveViewMode = async (chainId, mode) => {
        try {
          await jpost('/thresholds', { chainId, viewMode: mode })
          load()
        } catch {
          /* 存不上就等下一轮轮询把原值读回来 */
        }
      }

      const resetAllDefaults = async () => {
        setResetBusy(true)
        try {
          await jpost('/thresholds', { scope: 'all' })
          setResetAllOpen(false)
          load()
        } catch {
          /* 失败就留着重试 */
        } finally {
          setResetBusy(false)
        }
      }

      const data = snap.data
      const chains = data && Array.isArray(data.chains) ? data.chains : []
      const here = data && data.current ? data.current : null
      const ordered = here
        ? [...chains.filter((c) => c.id === here.chainId), ...chains.filter((c) => c.id !== here.chainId)]
        : chains

      const isTab = variant === 'tab'

      return h(
        'div',
        isTab ? { 'data-hoff-tab': '' } : { 'data-hoff-page': '' },
        h(
          'div',
          { 'data-hoff-top': '' },
          h('div', { 'data-hoff-note': '' }, '在役在最上面；点一行打开那个会话；链名右边能写备注；每条链能单独设交接阈值。'),
          data?.autoStart
            ? h(
                'span',
                {
                  'data-hoff-badge': '',
                  title: '到硬线会自动写文档并起下一棒（会新建会话、会花钱）；配置 autoStart: false 可关',
                },
                '自动接班已开',
              )
            : null,
          h('button', { 'data-hoff-btn': '', onClick: load }, snap.loading ? '读取中…' : '刷新'),
          h('button', { 'data-hoff-btn': '', onClick: () => setHelpOpen(true) }, '上下文阈值解释'),
          h('button', { 'data-hoff-btn': '', onClick: () => setResetAllOpen(true) }, '恢复全局默认'),
        ),
        snap.error
          ? String(snap.error).includes('404')
            ? h('div', { 'data-hoff-empty': '' }, '交接插件未启用（或面板接口没挂上）。')
            : h('div', { 'data-hoff-msg': '', 'data-tone': 'err' }, `读不到链路：${snap.error}`)
          : null,
        ordered.length === 0
          ? h(
              'div',
              { 'data-hoff-empty': '' },
              snap.loading ? '读取中…' : '还没有接力记录——第一次交接之后，这里会出一条链。',
            )
          : h('div', { 'data-hoff-list': '' }, ordered.map((c) => {
              const allRows = [...c.nodes].reverse() // 新→旧：在役在最上面
              const mode = ['current', 'recent3', 'all'].includes(c.viewMode) ? c.viewMode : 'recent3'
              const rows = mode === 'all' ? allRows : mode === 'current' ? allRows.slice(0, 1) : allRows.slice(0, 3)
              const hiddenRows = allRows.length - rows.length
              const collapsed = !c.active && !openKeys.has(c.id)
              const toggle = () => {
                const next = new Set(openKeys)
                if (next.has(c.id)) next.delete(c.id)
                else next.add(c.id)
                setOpenKeys(next)
              }
              return h(
                'div',
                { 'data-hoff-card': '', key: c.id, 'data-current': here && c.id === here.chainId ? '1' : '0' },
                h(
                  'div',
                  { 'data-hoff-head': '', 'data-clickable': c.active ? '0' : '1', onClick: c.active ? undefined : toggle },
                  c.active ? null : h('span', { 'data-hoff-caret': '' }, collapsed ? '▸' : '▾'),
                  h('span', { 'data-hoff-name': '' }, c.name),
                  h(
                    'span',
                    { 'data-hoff-meta': '' },
                    `${c.nodes.length} 棒 · 最近 ${fmtAt(c.updatedAt)}` +
                      (c.compact?.window ? ` · 窗口 ${fmtWindow(c.compact.window)}` : ''),
                  ),
                  h(
                    'div',
                    { 'data-hoff-headnote': '', onClick: (e) => e.stopPropagation(), onMouseDown: (e) => e.stopPropagation() },
                    h(ChainNote, { chain: c, onSave: saveChainNote }),
                  ),
                ),
                collapsed
                  ? null
                  : h(ChainThresholds, {
                      chain: c,
                      // 1.6.0：分母按**这条链自己的窗口**算。以前一律用当前会话的窗口，
                      // 于是在 1M 的会话里看 512k 那条链，50% 会被算成 52 万而不是 26 万。
                      windowTokens: c.compact?.window || data?.compact?.window || data?.defaults?.window,
                      defaults: data?.defaults,
                      presets: data?.presets || [],
                      onSave: saveThresholds,
                    }),
                collapsed
                  ? null
                  : h(
                      'div',
                      { 'data-hoff-rows': '' },
                      h(
                        'div',
                        { 'data-hoff-seg': '' },
                        ...[
                          ['current', '只显示当前'],
                          ['recent3', '显示近三轮'],
                          ['all', '显示全部'],
                        ].map(([key, label]) =>
                          h(
                            'button',
                            {
                              key,
                              'data-hoff-btn': '',
                              'data-on': mode === key ? '1' : '0',
                              onClick: () => saveViewMode(c.id, key),
                            },
                            label,
                          ),
                        ),
                      ),
                      rows.map((n, i) =>
                        h(ChainRow, {
                          key: n.sessionId,
                          node: n,
                          index: i,
                          total: rows.length,
                          here: n.sessionId === sessionId,
                          onActivate: activate,
                        }),
                      ),
                      hiddenRows > 0
                        ? h('div', { 'data-hoff-links': '' }, `更早 ${hiddenRows} 棒未显示`)
                        : null,
                    ),
              )
            })),
        h(ArchivedDialog, { node: dialogNode, onClose: () => setDialogNode(null), onUnarchive: unarchiveAndOpen }),
        h(ResetAllDialog, {
          open: resetAllOpen,
          busy: resetBusy,
          defaults: data?.defaults,
          onClose: () => setResetAllOpen(false),
          onConfirm: resetAllDefaults,
        }),
        h(ThresholdHelpDialog, { open: helpOpen, onClose: () => setHelpOpen(false), data }),
      )
    }

    // 顶部「恢复全局默认」的确认：不可撤销的是所有链的阈值，备注 / 预设 / 显示方式不动。
    function ResetAllDialog({ open, busy, defaults, onClose, onConfirm }) {
      if (!open) return null
      // 别把 50/55 写死在文案里：profile 改过默认值时，弹窗要说实际值。
      const warnPct = Number(defaults?.warnPercent) || 50
      const hardPct = Number(defaults?.hardPercent) || 55
      return h(
        'div',
        { 'data-hoff-backdrop': '', onClick: onClose },
        h(
          'div',
          { 'data-hoff-dialog': '', onClick: (e) => e.stopPropagation() },
          h('div', { 'data-hoff-dialog-title': '' }, '恢复全局默认'),
          h(
            'div',
            { 'data-hoff-dialog-body': '' },
            `是否将所有会话链恢复为默认值（“${warnPct}% 收尾，${hardPct}% 硬线”）？备注、接班预设和显示方式不会动。`,
          ),
          h(
            'div',
            { 'data-hoff-dialog-actions': '' },
            h('button', { 'data-hoff-btn': '', onClick: onClose }, '否'),
            h('button', { 'data-hoff-btn': '', disabled: busy, onClick: onConfirm }, '是'),
          ),
        ),
      )
    }

    // 备注属于链：一条链用来干什么，说一次就够。
    function ChainNote({ chain, onSave }) {
      const [draft, setDraft] = React.useState(chain.note || '')
      const [editing, setEditing] = React.useState(false)
      React.useEffect(() => {
        if (!editing) setDraft(chain.note || '')
      }, [chain.note, editing])
      const commit = () => {
        setEditing(false)
        const text = draft.trim().slice(0, 200)
        if (text === (chain.note || '')) return
        onSave?.(chain.id, text)
      }
      return h('input', {
        'data-hoff-input': '',
        value: draft,
        maxLength: 200,
        placeholder: '备注：这条链用来干什么',
        onChange: (e) => setDraft(e.target.value),
        onFocus: () => setEditing(true),
        onBlur: commit,
        onKeyDown: (e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            e.currentTarget.blur()
          } else if (e.key === 'Escape') {
            setDraft(chain.note || '')
            e.currentTarget.blur()
          }
        },
      })
    }

    // 每条链自己的交接阈值：默认吃全局，改过就单独存。
    // 同格顺带标 DSH 自己的压缩线——那条撞上不可逆，比交接线更该被看见。
    // 「为什么 55% = 57 万」的防呆弹窗：分母统一成物理窗口，三条线一张表说清。
    function ThresholdHelpDialog({ open, onClose, data }) {
      if (!open) return null
      const warnPct = Number(data?.defaults?.warnPercent) || 50
      const hardPct = Number(data?.defaults?.hardPercent) || 55
      const win = Number(data?.compact?.window) || 1048576
      const compactTokens = Number(data?.compact?.tokens) || 727040
      const fmt = (n) => Math.round(n).toLocaleString('en-US')
      const pctOfWin = (n) => ((n / win) * 100).toFixed(1)
      const warnTok = (win * warnPct) / 100
      const hardTok = (win * hardPct) / 100
      const over70 = (win * 70) / 100
      const over65 = (win * 65) / 100
      const row = (k, v) =>
        h('div', { 'data-hoff-help-row': '' }, h('span', { 'data-hoff-help-k': '' }, k), h('span', {}, v))
      return h(
        'div',
        { 'data-hoff-backdrop': '', onClick: onClose },
        h(
          'div',
          {
            'data-hoff-dialog': '',
            style: { width: 'min(560px,100%)' },
            onClick: (e) => e.stopPropagation(),
          },
          h(
            'div',
            { 'data-hoff-dialog-title': '' },
            `为什么 ${warnPct}% 对应 ${fmt(warnTok)} Token？`,
          ),
          h(
            'div',
            { 'data-hoff-dialog-body': '' },
            `分母只有一个：物理窗口（${fmt(win)}）。右上角的百分比、这里的阈值、DSH 当前会话压缩阈值，全用这一个分母，可以直接比大小。`,
          ),
          h(
            'div',
            { 'data-hoff-help': '' },
            h(
              'div',
              { 'data-hoff-help-table': '' },
              h('div', {}, `收尾    ${warnPct}% × ${fmt(win)} = ${fmt(warnTok)}    离压缩线还差 ${fmt(compactTokens - warnTok)}`),
              h('div', {}, `硬线    ${hardPct}% × ${fmt(win)} = ${fmt(hardTok)}    离压缩线还差 ${fmt(compactTokens - hardTok)}`),
              h('div', {}, `压缩线  ${fmt(compactTokens)}（${pctOfWin(compactTokens)}%）  撞上就整段摘要，不可逆`),
            ),
            row(
              '为不上到 70',
              `70% × 窗口 = ${fmt(over70)}，已经越过压缩线；65% = ${fmt(over65)}，离压缩线只剩 ${fmt(compactTokens - over65)}，写交接时读一个大文件就可能跳过去。`,
            ),
            row(
              `${warnPct} 和 ${hardPct} 之间`,
              `${fmt(hardTok - warnTok)} token（${hardPct - warnPct}%）就是收尾缓冲：写完交接、点着下一棒，实测吃掉 1~2 万。`,
            ),
            row('换模型/换窗口', '分母跟着 provider 报的窗口走：窗口变小，同样的百分比对应的 token 也跟着变小，不会失配。'),
            row('链上自己改', '改的百分比，分母同样是物理窗口；DSH 当前会话压缩阈值只用来对照，不参与判定。'),
          ),
          h(
            'div',
            { 'data-hoff-dialog-actions': '' },
            h('button', { 'data-hoff-btn': '', onClick: onClose }, '知道了'),
          ),
        ),
      )
    }

    function ChainThresholds({ chain, windowTokens, defaults, presets = [], onSave }) {
      // 宿主还没重启时 /chains 里没有 thresholds / compact：退回全局默认值，按钮照常能点（会报 404）。
      const th = {
        warnPercent: Number(chain.thresholds?.warnPercent ?? defaults?.warnPercent ?? 50),
        hardPercent: Number(chain.thresholds?.hardPercent ?? defaults?.hardPercent ?? 55),
        custom: Boolean(chain.thresholds?.custom),
      }
      const [warnPct, setWarnPct] = React.useState(String(th.warnPercent))
      const [hardPct, setHardPct] = React.useState(String(th.hardPercent))
      const [editing, setEditing] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        if (editing) return
        setWarnPct(String(Number(chain.thresholds?.warnPercent ?? defaults?.warnPercent ?? 50)))
        setHardPct(String(Number(chain.thresholds?.hardPercent ?? defaults?.hardPercent ?? 55)))
      }, [
        chain.thresholds?.warnPercent,
        chain.thresholds?.hardPercent,
        defaults?.warnPercent,
        defaults?.hardPercent,
        editing,
      ])

      const warnNum = Number(warnPct)
      const hardNum = Number(hardPct)
      const valid =
        Number.isFinite(warnNum) && Number.isFinite(hardNum) && warnNum >= 1 && warnNum < hardNum && hardNum <= 99
      const dirty = warnNum !== th.warnPercent || hardNum !== th.hardPercent

      const run = async (vals) => {
        setBusy(true)
        setMsg('')
        try {
          await onSave?.(chain.id, vals)
          setEditing(false)
          if (vals.setDefault === true) setMsg('已设为默认')
        } catch (err) {
          setMsg(String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const compact = chain.compact
      // 分母统一成物理窗口：Token 数就是「窗口 × 百分比」。
      const winTokens = Number(windowTokens) || Number(compact?.window) || Number(defaults?.window) || 1048576
      const fmtTok = (pct) => (Number.isFinite(pct) ? Math.round((winTokens * pct) / 100).toLocaleString('en-US') : '-')
      const hardTokens = (winTokens * hardNum) / 100
      const overCompact = compact && hardTokens > compact.tokens
      const pctInput = (value, setValue, min, max, title, tone) =>
        h('input', {
          'data-hoff-num': '',
          'data-tone': tone || undefined,
          type: 'number',
          min,
          max,
          step: 1,
          value,
          title,
          onChange: (e) => {
            setEditing(true)
            setValue(e.target.value)
          },
        })

      return h(
        'div',
        { 'data-hoff-thr': '', onClick: (e) => e.stopPropagation(), onMouseDown: (e) => e.stopPropagation() },
        h(
          'div',
          { 'data-hoff-thr-main': '' },
          h(
            'div',
            { 'data-hoff-thr-head': '' },
            h('span', { 'data-hoff-thr-title': '' }, '交接阈值'),
            compact
              ? h(
                  'span',
                  {
                    'data-hoff-meta': '',
                    title: `DSH 自动压缩：${compact.tokens.toLocaleString()} tokens · 窗口 ${compact.window.toLocaleString()} · ${compact.basis}`,
                  },
                  `DSH当前会话压缩阈值 ${compact.ratio}%`,
                )
              : null,
            h(
              'button',
              {
                'data-hoff-btn': '',
                disabled: busy || !th.custom,
                title: th.chainDefault
                  ? `回到这条链的复位点 ${th.chainDefault.warnPercent}% / ${th.chainDefault.hardPercent}%`
                  : '回到出厂的 50% / 55%',
                onClick: () => run({ resetToDefault: true }),
              },
              '回归默认',
            ),
            h(
              'button',
              {
                'data-hoff-btn': '',
                disabled: busy || !valid,
                title: '把当前值存成这条链的复位点（别的链不受影响）',
                onClick: () => run({ setDefault: true, warnPercent: warnNum, hardPercent: hardNum }),
              },
              '设为默认',
            ),
            th.custom ? h('span', { 'data-hoff-badge': '' }, '单独设') : null,
          ),
          h(
            'div',
            { 'data-hoff-thr-row': '' },
            h('span', { 'data-hoff-thr-label': '' }, '收尾：'),
            pctInput(warnPct, setWarnPct, 1, 98, '收尾线：到这里模型开始判断并填写交接内容', 'warn'),
            h('span', {}, ` %，约 ${fmtTok(warnNum)} Token`),
            h('span', { 'data-hoff-hint': '' }, '（到这里模型开始判断并填写交接内容）'),
          ),
          h(
            'div',
            { 'data-hoff-thr-row': '' },
            h('span', { 'data-hoff-thr-label': '' }, '硬线：'),
            pctInput(hardPct, setHardPct, 2, 99, '硬线：极限阈值，插件会强制进行交接', 'hard'),
            h('span', {}, ` %，约 ${fmtTok(hardNum)} Token`),
            h('span', { 'data-hoff-hint': '' }, '（极限阈值，插件会强制进行交接）'),
          ),
          h(
            'div',
            { 'data-hoff-thr-actions': '' },
            dirty
              ? h(
                  'button',
                  {
                    'data-hoff-btn': '',
                    disabled: !valid || busy,
                    onClick: () => run({ warnPercent: warnNum, hardPercent: hardNum }),
                  },
                  busy ? '保存中…' : '保存',
                )
              : null,
            overCompact
              ? h('span', { 'data-hoff-warn': '' }, `硬线 ≈ ${Math.round(hardTokens).toLocaleString()} Token，已越过压缩线，会先被整段摘要`)
              : null,
            msg ? h('span', { 'data-hoff-warn': '' }, msg) : null,
          ),
        ),
        h(
          'div',
          { 'data-hoff-thr-side': '' },
          h('div', { 'data-hoff-thr-head': '' }, h('span', { 'data-hoff-thr-title': '' }, '接班预设')),
          h(
            'select',
            {
              'data-hoff-select': '',
              value: String(chain.preset || ''),
              title: '这条链接班时起在哪个 agent 预设；「继承源会话」= 跟这一棒一样的预设',
              onChange: (e) => {
                const picked = e.target.value
                run({ preset: picked })
              },
            },
            h('option', { value: '' }, '继承源会话'),
            ...presets.map((p) =>
              h('option', { key: p.id, value: p.id }, p.name && p.name !== p.id ? `${p.name}（${p.id}）` : p.id),
            ),
          ),
          h('span', { 'data-hoff-hint': '' }, chain.preset ? `交接后起在 ${chain.preset}` : '不选 = 跟这一棒一样'),
        ),
      )
    }

    function ChainsTab(props = {}) {
      return h(ChainsBoard, {
        sessionId: props.sessionId,
        variant: 'tab',
        openSession: props.openSession,
        unarchiveSession: props.unarchiveSession,
      })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-torch')
        style.textContent = CSS
        document.head.appendChild(style)
        if (typeof ctx.effect === 'function') ctx.effect(() => () => style.remove(), 'dsh-torch: 样式')

        // 服务在点击时才取：它们可能比本插件晚激活。
        const openSession = (id) => {
          const ws = ctx.get?.('uiWorkspace')
          if (!ws?.openSession) throw new Error('uiWorkspace.openSession 不可用')
          ws.openSession(id)
        }
        const unarchiveSession = async (id) => {
          const ws = ctx.get?.('uiWorkspace')
          if (!ws?.unarchiveSession) throw new Error('uiWorkspace.unarchiveSession 不可用')
          await ws.unarchiveSession(id)
        }

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'handoff',
              order: 2,
              inject: (sessionId) => ({ sessionId }),
            },
            HandoffPercent,
          ),
        )

        // 1.8.0：交接归档后，如果人正看着旧会话，就把对话焦点切到新会话（房东 12-14）。
        // 焦点不在旧会话、人在面板页、标签页在后台——一律不动。
        const followArchived = () => {
          let seen = Date.now()
          const tick = async () => {
            if (typeof document !== 'undefined' && document.hidden) return
            let data
            try {
              data = await jget('/focus')
            } catch {
              return
            }
            const items = Array.isArray(data && data.items) ? data.items : []
            let newest = seen
            for (const it of items) {
              const at = Date.parse(String((it && it.at) || ''))
              if (!Number.isFinite(at)) continue
              if (at > newest) newest = at
              if (at <= seen) continue
              if (Date.now() - at > 60000) continue
              if (!focus.id || it.from !== focus.id || !it.to) continue
              // 约定（问鲸 2604 备考 1）：对话页时 layout.panelInfo.activePanelId 为 null 或 'conversation'；
              // 设置/插件页是各自的 panel id。宿主哪天改这套面板结构，这里第一个断。
              const layout = ctx.get?.('layout')
              const panel = layout?.panelInfo?.getSnapshot?.()?.activePanelId
              if (panel !== null && panel !== undefined && panel !== 'conversation') continue
              try {
                openSession(it.to)
              } catch {
                /* 跳不过去就不跳，别把交接本体带坏 */
              }
              break
            }
            seen = newest
          }
          const timer = setInterval(() => {
            void tick()
          }, FOCUS_POLL_MS)
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => () => clearInterval(timer), 'dsh-torch: 归档焦点')
          }
        }
        followArchived()

        ctx.slots.inject('conversation.view', () =>
          ctx.slots.register(
            {
              name: 'conversation.view',
              id: 'dsh-torch-chains',
              order: 21,
              label: () => '交接链',
              inject: (sessionId) => ({ sessionId, openSession, unarchiveSession }),
            },
            ChainsTab,
          ),
        )

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-torch', order: 43, label: '交接链路' },
            () => h(ChainsBoard, { sessionId: '', variant: 'settings', openSession, unarchiveSession }),
          ),
        )
      },
    }
  },
})
