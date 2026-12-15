// F-01（CHG-TORCH-2605）客户端焦点控制器测试：假时钟 + 可控 fetch，真实 client factory 导出的 _test。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadPlugin(sandboxExtras = {}) {
  const captured = []
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { captured.push(def) } } },
    console,
    ...sandboxExtras,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  assert.equal(captured.length, 1, 'loader 应捕获一个模块定义')
  const def = captured[0]
  assert.equal(def.id, 'dsh-handoff-torch')
  const fakeReact = {
    createElement: () => ({}),
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  const plugin = def.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
  return { def, plugin, sandbox }
}

function createFakeClock(start = 1000) {
  let now = start
  let seq = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = ++seq
      timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    pending() { return [...timers.values()].map((t) => ({ id: t.id, at: t.at })) },
    async flush() {
      for (let i = 0; i < 40; i++) await Promise.resolve()
    },
    async advance(ms = 0) {
      const target = now + ms
      await clock.flush()
      for (;;) {
        let next = null
        for (const timer of timers.values()) {
          if (timer.at > target) continue
          if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer
        }
        if (!next) break
        timers.delete(next.id)
        now = next.at
        next.fn()
        await clock.flush()
      }
      now = target
      await clock.flush()
    },
  }
  return clock
}

function createDocumentStub() {
  const listeners = new Set()
  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.delete(fn)
    },
    setHidden(value) {
      if (doc.hidden === value) return
      doc.hidden = value
      for (const fn of [...listeners]) fn()
    },
    listenerCount: () => listeners.size,
  }
  return doc
}

function createFetchHarness(clock) {
  const calls = []
  let responder = () => ({ ok: true, cursor: 0, items: [] })
  let inFlight = 0
  let maxInFlight = 0
  function fetchFocus() {
    const call = { index: calls.length, at: clock.now() }
    calls.push(call)
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    let out
    try {
      out = responder(call)
    } catch (err) {
      out = Promise.reject(err)
    }
    return Promise.resolve(out).finally(() => { inFlight -= 1 })
  }
  fetchFocus.calls = calls
  fetchFocus.setResponder = (fn) => { responder = fn }
  fetchFocus.inFlight = () => inFlight
  fetchFocus.maxInFlight = () => maxInFlight
  return fetchFocus
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeHarness(options = {}) {
  const { plugin, sandbox } = loadPlugin(options.sandboxExtras || {})
  const clock = createFakeClock(options.start ?? 1000)
  const server = createFetchHarness(clock)
  server.setResponder(options.responder || (() => ({ ok: true, cursor: options.baselineCursor ?? 1, items: [] })))
  const doc = Object.prototype.hasOwnProperty.call(options, 'doc') ? options.doc : createDocumentStub()
  const layoutState = { panel: options.panel === undefined ? null : options.panel }
  const layout = options.layout || { panelInfo: { getSnapshot: () => ({ activePanelId: layoutState.panel }) } }
  const wsState = { sessionId: options.sessionId ?? null }
  const uiWorkspace = options.uiWorkspace || {
    selection: { getSnapshot: () => (wsState.sessionId ? { sessionId: wsState.sessionId } : {}) },
  }
  const opened = []
  let openImpl = (id) => { wsState.sessionId = id }
  const traces = []
  const traceOption = options.trace === undefined ? (entry) => { traces.push(entry) } : options.trace
  const follower = plugin._test.createFocusFollower({
    now: clock.now,
    epochNow: () => 1_700_000_000_000 + clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: server,
    document: doc,
    layout,
    uiWorkspace,
    openSession: (id) => {
      opened.push(id)
      return openImpl(id)
    },
    trace: traceOption,
  })
  return {
    plugin,
    sandbox,
    clock,
    server,
    doc,
    layoutState,
    layout,
    wsState,
    uiWorkspace,
    opened,
    traces,
    follower,
    setOpenSession(fn) { openImpl = fn },
  }
}

const typesOf = (h) => h.traces.map((e) => e.type)
const typesWith = (h, type) => h.traces.filter((e) => e.type === type)
const evt = (seq, from, to, at = '2000-01-01T00:00:00.000Z') => ({ seq, from, to, at })

test('loader/factory：_test 暴露真实控制器与默认参数', () => {
  const { def, plugin } = loadPlugin()
  assert.equal(def.id, 'dsh-handoff-torch')
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(Array.from(plugin.inject), ['slots'])
  assert.equal(typeof plugin._test.createFocusFollower, 'function')
  assert.equal(plugin._test.FOCUS_POLL_MS, 1200)
  assert.ok(plugin._test.FOCUS_RELEASE_WINDOW_MS >= 4000)
  assert.deepEqual(Array.from(plugin._test.FOCUS_RETRY_MS), [150, 400, 800])
  assert.equal(plugin._test.FOCUS_TRACE_LIMIT, 100)
})

test('初始 cursor 取当前 data.cursor：首轮只立基线，不追旧事件', async () => {
  const oldItems = [evt(6, 'old', 'newer', '2026-12-15T00:00:00.000Z'), evt(7, 'old', 'next', '2026-12-15T00:00:01.000Z')]
  const h = makeHarness({
    responder: (call) => (call.index === 0 ? { ok: true, cursor: 7, items: oldItems } : { ok: true, cursor: 7, items: [] }),
  })
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.deepEqual(h.opened, [], '基线之前的旧归档不能触发')
  const polls = typesWith(h, 'poll')
  assert.ok(polls.length >= 1)
  assert.equal(polls[0].baseline, true)
  assert.equal(polls[0].cursor, 7)
  assert.equal(polls[0].items, 2)
  assert.equal(typesWith(h, 'call').length, 0)
})

test('releaseFocus 立即探测一次；重复事件只匹配一次；trace 完整且时间戳可读', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({
    ok: true,
    cursor: 2,
    items: [
      evt(2, 'old', 'next', '1999-01-01T00:00:00.000Z'),
      evt(2, 'old', 'next', '1999-01-01T00:00:00.000Z'),
      evt(2, 'other', 'elsewhere', '2026-12-15T00:00:00.000Z'),
    ],
  }))
  const callsBefore = h.server.calls.length
  h.follower.releaseFocus('old')
  assert.equal(h.server.calls.length, callsBefore + 1, '释放后同步发起一次探测')
  assert.equal(h.traces.at(-1).type, 'released')
  await h.clock.flush()
  assert.deepEqual(h.opened, ['next'])
  for (const type of ['released', 'poll', 'detect', 'decide', 'call', 'return', 'visible-confirm']) {
    assert.ok(h.traces.some((e) => e.type === type), '缺少 trace: ' + type)
  }
  assert.equal(typesWith(h, 'detect').length, 1, '同 seq 重复事件只记一次 detect')
  assert.equal(typesWith(h, 'call').length, 1)
  assert.equal(typesWith(h, 'return').filter((e) => e.ok === true).length, 1)
  const call = typesWith(h, 'call')[0]
  assert.equal(call.to, 'next')
  assert.equal(call.seq, 2)
  assert.equal(call.from, 'old')
  const vc = typesWith(h, 'visible-confirm')
  assert.equal(vc.length, 1)
  assert.equal(vc[0].confirmed, true)
  assert.equal(vc[0].readable, true)
  assert.equal(vc[0].selection, 'next')
  for (const e of h.traces) {
    assert.equal(typeof e.tClient, 'number')
    assert.equal(typeof e.tEpoch, 'number')
    assert.ok(Number.isFinite(e.tClient))
    assert.ok(Number.isFinite(e.tEpoch))
  }
  for (let i = 1; i < h.traces.length; i++) {
    assert.ok(h.traces[i].tClient >= h.traces[i - 1].tClient)
    assert.ok(h.traces[i].tEpoch >= h.traces[i - 1].tEpoch)
  }
  await h.clock.advance(1200)
  assert.deepEqual(h.opened, ['next'], '后续轮询拿到同一批事件也不能重放')
  assert.equal(typesWith(h, 'call').length, 1)
  assert.equal(typesWith(h, 'visible-confirm').length, 1, '确认成功就不再重试确认')
})

test('单飞：延迟响应期间不并发 fetch，完成后先补探而不是空等 1.2s', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  const gate = deferred()
  h.server.setResponder((call) => (call.index === 1 ? gate.promise : { ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  h.follower.releaseFocus('old')
  assert.equal(h.server.calls.length, 2)
  assert.equal(h.server.inFlight(), 1)
  await h.clock.advance(1000)
  assert.equal(h.server.calls.length, 2, '上一请求未完成时，重试和轮询都不能再发 fetch')
  assert.equal(h.server.maxInFlight(), 1)
  assert.deepEqual(h.opened, [])
  gate.resolve({ ok: true, cursor: 1, items: [] })
  await h.clock.flush()
  assert.equal(h.server.calls.length, 3, '旧响应完成后立即执行排队的探测')
  assert.equal(h.server.maxInFlight(), 1)
  assert.equal(h.server.calls[2].at, h.clock.now())
  assert.deepEqual(h.opened, ['next'])
})

test('只接受 seq>lastSeq，不看服务端 at / 本地 Date.now；迟到小 cursor 不回退', async () => {
  const h = makeHarness({ baselineCursor: 5 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  let mode = 'stale-cursor'
  h.server.setResponder(() => {
    if (mode === 'stale-cursor') return { ok: true, cursor: 3, items: [evt(3, 'old', 'next', '2099-01-01T00:00:00.000Z')] }
    if (mode === 'same-seq') return { ok: true, cursor: 5, items: [evt(5, 'old', 'next', '2099-01-01T00:00:00.000Z')] }
    return { ok: true, cursor: 6, items: [evt(6, 'old', 'next', '2000-01-01T00:00:00.000Z')] }
  })
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.deepEqual(h.opened, [], '未来 at 的旧 seq 不触发')
  mode = 'same-seq'
  await h.clock.advance(150)
  assert.deepEqual(h.opened, [], 'cursor 回退到 3 也不能重放 seq 5')
  mode = 'fresh-seq'
  await h.clock.advance(250)
  assert.deepEqual(h.opened, ['next'], '古代 at 的新 seq 必须触发')
  assert.equal(typesWith(h, 'call')[0].seq, 6)
  await h.clock.advance(1200)
  assert.deepEqual(h.opened, ['next'])
})

test('隐藏时跳过轮询；恢复可见用当前 cursor 重设基线 consume 隐藏期归档，之后新事件可跳', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({ ok: true, cursor: 1, items: [] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.equal(h.server.calls.length, 2)
  h.doc.setHidden(true)
  const nHidden = h.server.calls.length
  await h.clock.advance(3000)
  assert.equal(h.server.calls.length, nHidden, 'hidden 期间不发 fetch')
  h.server.setResponder(() => ({
    ok: true,
    cursor: 2,
    items: [evt(2, 'old', 'hidden-target', '2026-12-15T00:00:00.000Z')],
  }))
  h.doc.setHidden(false)
  assert.equal(h.server.calls.length, nHidden + 1, '恢复可见立即再拉一次')
  await h.clock.flush()
  assert.deepEqual(h.opened, [], '隐藏期间归档只 consume 不补跳')
  await h.clock.advance(1200)
  assert.deepEqual(h.opened, [])
  const resyncPoll = typesWith(h, 'poll').filter((e) => e.resync === true).at(-1)
  assert.ok(resyncPoll)
  assert.equal(resyncPoll.cursor, 2)
  assert.equal(resyncPoll.seq, 2)

  h.wsState.sessionId = 'old2'
  h.follower.markFocus('old2')
  h.server.setResponder(() => ({ ok: true, cursor: 3, items: [evt(3, 'old2', 'final')] }))
  h.follower.releaseFocus('old2')
  await h.clock.flush()
  assert.deepEqual(h.opened, ['final'], '恢复后的新归档照常跟随')
})

test('隐藏前发起的旧响应在恢复后作废，不会把隐藏期归档留到下一轮补跳', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  const gate = deferred()
  h.server.setResponder((call) => (call.index === 1 ? gate.promise : { ok: true, cursor: 1, items: [] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  h.doc.setHidden(true)
  h.server.setResponder(() => ({
    ok: true,
    cursor: 2,
    items: [evt(2, 'old', 'hidden-target', '2026-12-15T00:00:05.000Z')],
  }))
  h.doc.setHidden(false)
  assert.equal(h.server.calls.length, 2, '旧请求未完成不并发')
  gate.resolve({ ok: true, cursor: 1, items: [] })
  await h.clock.flush()
  assert.equal(h.server.calls.length, 3, '旧的被丢弃后，恢复时排队的 fresh probe 才建立基线')
  assert.deepEqual(h.opened, [])
  const resyncPoll = typesWith(h, 'poll').filter((e) => e.resync === true).at(-1)
  assert.ok(resyncPoll)
  assert.equal(resyncPoll.cursor, 2)
  await h.clock.advance(1200)
  assert.deepEqual(h.opened, [])
})

test('非对话面板不跳且取消候选；回到对话页也不补跳；layout 读不到时 fail-closed', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.layoutState.panel = 'settings'
  h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.deepEqual(h.opened, [])
  const skip = h.traces.find((e) => e.type === 'decide' && e.action === 'skip' && e.reason === 'panel')
  assert.ok(skip)
  assert.equal(skip.panel, 'settings')
  h.layoutState.panel = null
  h.server.setResponder(() => ({ ok: true, cursor: 3, items: [evt(3, 'old', 'next')] }))
  await h.clock.advance(1200)
  assert.deepEqual(h.opened, [], '候选已被面板页取消，回对话页不补跳')

  const broken = makeHarness({
    baselineCursor: 1,
    layout: { panelInfo: { getSnapshot() { throw new Error('layout unavailable') } } },
  })
  await broken.clock.flush()
  broken.wsState.sessionId = 'old'
  broken.follower.markFocus('old')
  broken.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  broken.follower.releaseFocus('old')
  await broken.clock.flush()
  assert.deepEqual(broken.opened, [])
  assert.ok(broken.traces.some((e) => e.type === 'decide' && e.reason === 'panel-unknown'))
})

test('新 dock 覆盖旧 id：取消旧候选与重试定时器，旧事件不跳', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({ ok: true, cursor: 1, items: [] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.equal(h.server.calls.length, 2)
  h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  h.follower.markFocus('new')
  h.wsState.sessionId = 'new'
  await h.clock.advance(1000)
  assert.equal(h.server.calls.length, 2, '旧重试定时器已取消')
  assert.deepEqual(h.opened, [])
  await h.clock.advance(200)
  assert.equal(h.server.calls.length, 3, '普通轮询仍照常运行')
  assert.deepEqual(h.opened, [], '新 dock 覆盖后，旧 id 的归档不跳')
})

test('同 id 重新挂载：旧候选取消，重挂期间到达的旧事件不直接跳', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({ ok: true, cursor: 1, items: [] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.equal(h.server.calls.length, 2)
  h.follower.markFocus('old')
  h.wsState.sessionId = 'old'
  h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next', '2099-01-01T00:00:00.000Z')] }))
  await h.clock.advance(1000)
  assert.equal(h.server.calls.length, 2, '旧重试定时器已取消')
  assert.deepEqual(h.opened, [])
  await h.clock.advance(200)
  assert.equal(h.server.calls.length, 3)
  assert.deepEqual(h.opened, [], '同 id 重挂后旧候选不再有效，不能直接跳')
  assert.ok(h.traces.some((e) => e.type === 'decide' && e.reason === 'dock-mounted'))
})

test('明确看别的会话（uiWorkspace selection 可读且不同）取消候选不跳', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({ ok: true, cursor: 1, items: [] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  h.wsState.sessionId = 'elsewhere'
  h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  await h.clock.advance(150)
  assert.deepEqual(h.opened, [])
  assert.ok(h.traces.some((e) => e.type === 'decide' && e.reason === 'left' && e.selection === 'elsewhere'))
})

test('重试耗尽后普通轮询仍 ≤1.2s 发现新归档并跳转', async () => {
  const h = makeHarness({ baselineCursor: 1 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  let available = false
  h.server.setResponder(() => ({
    ok: true,
    cursor: available ? 2 : 1,
    items: available ? [evt(2, 'old', 'next')] : [],
  }))
  h.follower.releaseFocus('old')
  await h.clock.advance(1900)
  assert.equal(h.clock.now(), 2900)
  assert.deepEqual(h.opened, [])
  available = true
  const addedAt = h.clock.now()
  await h.clock.advance(200)
  assert.deepEqual(h.opened, ['next'])
  const callTrace = typesWith(h, 'call')[0]
  assert.equal(callTrace.tClient, 3000)
  assert.ok(callTrace.tClient - addedAt <= 1200)
})

test('释放窗口竞态：旧 4s 宽限之后仍能判（绝对 deadline 5s），超时后才不判', async (t) => {
  await t.test('旧宽限之后的下一次轮询仍能判', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    let eventReady = false
    h.server.setResponder(() => ({
      ok: true,
      cursor: eventReady ? 2 : 1,
      items: eventReady ? [evt(2, 'old', 'next')] : [],
    }))
    h.follower.releaseFocus('old')
    await h.clock.advance(4300) // t=5300：旧 4s 宽限已过，绝对 deadline 6000 未到
    assert.deepEqual(h.opened, [])
    eventReady = true
    await h.clock.advance(100) // 下一次普通轮询 t=5400
    assert.deepEqual(h.opened, ['next'])
    const released = typesWith(h, 'released')[0]
    const call = typesWith(h, 'call')[0]
    assert.ok(call.tClient - released.tClient > 4000)
    assert.ok(call.tClient - released.tClient <= 5000)
  })

  await t.test('释放时发起的探测在旧宽限之后返回，仍能判', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    const gate = deferred()
    h.server.setResponder((call) => (call.index === 1 ? gate.promise : { ok: true, cursor: 1, items: [] }))
    h.follower.releaseFocus('old')
    await h.clock.advance(4300) // t=5300
    assert.equal(h.server.calls.length, 2)
    assert.deepEqual(h.opened, [])
    gate.resolve({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] })
    await h.clock.flush()
    assert.deepEqual(h.opened, ['next'])
    assert.equal(typesWith(h, 'call')[0].tClient, 5300)
  })

  await t.test('超过绝对 deadline 才返回的匹配不判', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    const gate = deferred()
    h.server.setResponder((call) => (call.index === 1 ? gate.promise : { ok: true, cursor: 1, items: [] }))
    h.follower.releaseFocus('old')
    await h.clock.advance(5300) // t=6300 > deadline 6000
    gate.resolve({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] })
    await h.clock.flush()
    assert.deepEqual(h.opened, [])
    assert.equal(typesWith(h, 'call').length, 0)
  })
})

test('openSession 同步抛错 / Promise 拒绝都接住；同事件至多调用一次', async (t) => {
  await t.test('同步抛错', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
    h.setOpenSession(() => { throw new Error('sync boom') })
    h.follower.releaseFocus('old')
    await h.clock.flush()
    assert.deepEqual(h.opened, ['next'])
    const ret = typesWith(h, 'return').find((e) => e.type === 'return')
    assert.equal(ret.ok, false)
    assert.match(ret.error, /sync boom/)
    assert.equal(typesWith(h, 'visible-confirm').length, 0)
    await h.clock.advance(1200)
    assert.deepEqual(h.opened, ['next'], '同一事件失败也不重试 openSession')
  })

  await t.test('Promise 拒绝', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
    h.setOpenSession(() => Promise.reject(new Error('async boom')))
    h.follower.releaseFocus('old')
    await h.clock.flush()
    await h.clock.flush()
    assert.deepEqual(h.opened, ['next'])
    const ret = typesWith(h, 'return').find((e) => e.ok === false)
    assert.ok(ret)
    assert.equal(ret.async, true)
    assert.match(ret.error, /async boom/)
    assert.equal(typesWith(h, 'visible-confirm').length, 0)
    await h.clock.advance(1200)
    assert.deepEqual(h.opened, ['next'])
  })

  await t.test('Promise 稍后 resolve：return 与 visible-confirm 等确认后才记', async () => {
    const h = makeHarness({ baselineCursor: 1 })
    await h.clock.flush()
    h.wsState.sessionId = 'old'
    h.follower.markFocus('old')
    h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
    let finish
    h.setOpenSession(() => new Promise((resolve) => {
      finish = () => {
        h.wsState.sessionId = 'next'
        resolve()
      }
    }))
    h.follower.releaseFocus('old')
    await h.clock.flush()
    assert.deepEqual(h.opened, ['next'])
    assert.equal(typesWith(h, 'return').length, 0)
    assert.equal(typesWith(h, 'visible-confirm').length, 0)
    finish()
    await h.clock.flush()
    const ret = typesWith(h, 'return')[0]
    assert.equal(ret.ok, true)
    assert.equal(ret.async, true)
    const vc = typesWith(h, 'visible-confirm')[0]
    assert.equal(vc.confirmed, true)
    assert.equal(vc.selection, 'next')
  })
})

test('trace 默认 fire-and-forget POST 到 /focus-trace；失败静默不阻断跳转', async () => {
  const posts = []
  let mode = 'reject'
  const sandboxFetch = (url, init) => {
    posts.push({ url, init })
    if (mode === 'throw') throw new Error('trace offline')
    return Promise.reject(new Error('trace offline'))
  }
  const h = makeHarness({ baselineCursor: 1, sandboxExtras: { fetch: sandboxFetch }, trace: null })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  h.server.setResponder(() => ({ ok: true, cursor: 2, items: [evt(2, 'old', 'next')] }))
  h.follower.releaseFocus('old')
  await h.clock.flush()
  await h.clock.flush()
  assert.deepEqual(h.opened, ['next'], 'trace POST 失败不能阻断 openSession')
  assert.ok(posts.length > 0)
  for (const p of posts) {
    assert.equal(p.url, '/api/dsh-torch/focus-trace')
    assert.equal(p.init.method, 'POST')
    assert.equal(p.init.credentials, 'same-origin')
    assert.match(p.init.headers['content-type'], /json/)
    const body = JSON.parse(p.init.body)
    assert.equal(typeof body.type, 'string')
    assert.equal(typeof body.tClient, 'number')
    assert.equal(typeof body.tEpoch, 'number')
  }
  assert.ok(posts.some((p) => JSON.parse(p.init.body).type === 'released'))
  assert.ok(posts.some((p) => JSON.parse(p.init.body).type === 'call'))
  assert.ok(h.follower.getTrace().length <= 100)

  mode = 'throw'
  h.wsState.sessionId = 'old2'
  h.follower.markFocus('old2')
  h.server.setResponder(() => ({ ok: true, cursor: 3, items: [evt(3, 'old2', 'final')] }))
  h.follower.releaseFocus('old2')
  await h.clock.flush()
  await h.clock.flush()
  assert.deepEqual(h.opened, ['next', 'final'], 'trace 同步抛错也不能阻断下一次跳转')
})

test('客户端 trace ring 上限 100 条；只记内存，不落盘', async () => {
  const h = makeHarness({ baselineCursor: 0 })
  await h.clock.flush()
  for (let i = 1; i <= 25; i++) {
    h.server.setResponder(() => ({
      ok: true,
      cursor: i,
      items: [evt(i, `s${i}`, `t${i}`)],
    }))
    h.wsState.sessionId = `s${i}`
    h.follower.markFocus(`s${i}`)
    h.follower.releaseFocus(`s${i}`)
    await h.clock.flush()
  }
  assert.equal(h.opened.length, 25)
  assert.equal(h.follower.getTrace().length, 100)
  assert.ok(h.traces.length > 100)
  const seen = new Set(h.traces.map((e) => e.type))
  for (const type of ['released', 'poll', 'detect', 'decide', 'call', 'return', 'visible-confirm']) {
    assert.ok(seen.has(type), '缺少 trace: ' + type)
  }
  for (const e of h.follower.getTrace()) {
    assert.equal(typeof e.tClient, 'number')
    assert.equal(typeof e.tEpoch, 'number')
  }
  assert.equal(/writeFile|appendFile|localStorage|sessionStorage|indexedDB/.test(CLIENT_SOURCE), false)
})

test('fetch 失败不丢游标、不推进 seen：之后重试仍能发现新 seq 并跳转', async () => {
  const h = makeHarness({ baselineCursor: 5 })
  await h.clock.flush()
  h.wsState.sessionId = 'old'
  h.follower.markFocus('old')
  let first = true
  h.server.setResponder(() => {
    if (first) {
      first = false
      return Promise.reject(new Error('network down'))
    }
    return { ok: true, cursor: 6, items: [evt(6, 'old', 'next')] }
  })
  h.follower.releaseFocus('old')
  await h.clock.flush()
  assert.deepEqual(h.opened, [])
  assert.ok(h.traces.some((e) => e.type === 'poll' && e.ok === false && /network down/.test(e.error)))
  await h.clock.advance(150)
  assert.deepEqual(h.opened, ['next'])
  assert.equal(typesWith(h, 'call')[0].seq, 6)
})

test('无 document/fetch 的默认环境不崩：失败静默并按 interval 继续', async () => {
  const { plugin, sandbox } = loadPlugin()
  assert.equal(sandbox.fetch, undefined)
  assert.equal(sandbox.document, undefined)
  const clock = createFakeClock(1000)
  const follower = plugin._test.createFocusFollower({
    now: clock.now,
    epochNow: () => 1_700_000_000_000 + clock.now(),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  await clock.advance(3000)
  const polls = follower.getTrace().filter((e) => e.type === 'poll' && e.ok === false)
  assert.ok(polls.length >= 2, '默认 fetch 缺失被接住并继续重试')
  assert.ok(polls.every((e) => typeof e.error === 'string'))
  follower.markFocus('x')
  follower.releaseFocus('x')
  await clock.advance(500)
  follower.destroy()
  follower.destroy()
})
