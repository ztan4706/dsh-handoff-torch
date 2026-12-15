import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import StateStoreDefault, {
  StateStore,
  createStateStore,
  StateStoreError,
  DEFAULT_LEASE_MS,
} from '../lib/state.js'

// 所有测试只在 os.tmpdir() 下新建的临时目录里读写，绝不碰 ~/.dsh 或真实 state.json。
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-torch-state-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fileIn(dir, name = 'state.json') {
  return path.join(dir, name)
}

function storeFor(dir, extra = {}) {
  return new StateStore({
    file: fileIn(dir),
    instanceId: 'test-instance',
    pid: process.pid,
    ...extra,
  })
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 新鲜/空状态：运行必需的集合字段由 StateStore 保证存在；globalDefaults/coupling/titles 不凭空补。 */
function emptyState() {
  return {
    sessions: {},
    chainSettings: {},
    pendingArchives: {},
    spawned: {},
    handoffOps: {},
    rev: 0,
  }
}

function names(dir) {
  return fs.readdirSync(dir).sort()
}

function lockFor(extra = {}) {
  return {
    token: 'foreign-token',
    pid: 424242,
    host: os.hostname(),
    instanceId: 'foreign-instance',
    at: 1000,
    leaseUntil: 2000,
    ...extra,
  }
}

function writeLock(dir, payload) {
  const lockPath = `${fileIn(dir)}.lock`
  fs.writeFileSync(lockPath, `${JSON.stringify(payload)}\n`)
  return lockPath
}

test('两 store 从同一旧快照起步：A 写 a、B 写 b，依次提交后盘上 a、b 都在且 rev=2', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const a = storeFor(dir, { instanceId: 'A' })
  const b = storeFor(dir, { instanceId: 'B' })

  const oldA = a.load()
  const oldB = b.load()
  assert.equal(a.state, oldA)
  assert.equal(a.getSnapshot(), oldA)
  assert.notEqual(b.getSnapshot(), oldA, '两个 store 各有自己的旧快照对象')
  assert.deepEqual(oldA, emptyState())

  // 两边手里的旧快照都被本地改过；事务绝不能拿它整份回写。
  oldA.sessions.scratchA = 'local-only'
  oldB.sessions.scratchB = 'local-only'

  const ra = a.update((d) => {
    d.sessions.a = { n: 1 }
  }, { strict: true })
  assert.equal(ra.ok, true)
  assert.equal(ra.rev, 1)
  assert.equal(ra.state, a.state)
  assert.notEqual(a.state, oldA, '成功后应换 committed 对象引用')
  assert.equal(a.getSnapshot().rev, 1)

  // B 仍保留着加载时的旧内存对象；锁内必须重读盘才看得到 A 的 a / rev=1。
  const rb = b.update((d) => {
    assert.equal(d.rev, 1)
    assert.deepEqual(d.sessions.a, { n: 1 })
    assert.equal(d.sessions.scratchA, undefined)
    assert.equal(d.sessions.scratchB, undefined)
    d.sessions.b = { n: 2 }
  }, { strict: true })
  assert.equal(rb.ok, true)
  assert.equal(rb.rev, 2)
  assert.equal(rb.state, b.state)
  assert.equal(b.getSnapshot().rev, 2)

  const disk = readJson(file)
  assert.equal(disk.rev, 2)
  assert.deepEqual(disk.sessions, { a: { n: 1 }, b: { n: 2 } })

  // B 提交后 A 的 committed 还是它上次成功的快照（rev=1）；下一次 update 会再次重读合并。
  assert.equal(a.getSnapshot().rev, 1)
  const rc = a.update((d) => {
    assert.equal(d.rev, 2)
    assert.deepEqual(d.sessions, { a: { n: 1 }, b: { n: 2 } })
    d.sessions.c = true
  }, { strict: true })
  assert.equal(rc.ok, true)
  assert.equal(rc.rev, 3)
  assert.deepEqual(readJson(file).sessions, { a: { n: 1 }, b: { n: 2 }, c: true })
  assert.deepEqual(names(dir), ['state.json'], '成功后不留锁与临时文件')
})

test('活锁被占用：strict 明确失败不入队；strict:false 进 dirty，锁释放后 flush 按顺序补写', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const clock = 1000
  const warnings = []
  const store = storeFor(dir, {
    instanceId: 'waiter',
    now: () => clock,
    leaseMs: 1000,
    isPidAlive: () => true,
    onWarn: (m) => warnings.push(m),
  })

  const lockPath = writeLock(dir, lockFor({
    token: 'live-foreign',
    pid: process.pid,
    host: os.hostname(),
    at: clock,
    leaseUntil: clock + 1000,
  }))
  const lockBefore = fs.readFileSync(lockPath, 'utf8')

  // strict:true：必须明确返回失败，且不可把关键写悄悄入队。
  let r = store.update((d) => {
    d.sessions.strictShouldNotLand = true
  }, { strict: true })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, false)
  assert.ok(r.error)
  let h = store.health()
  assert.equal(h.dirty, false)
  assert.ok(h.lastError)
  assert.equal(h.retries, 0)
  assert.equal(h.rev, 0)
  assert.equal(fs.existsSync(file), false, '失败不能写 state')

  // strict:false：不抛，保留闭包进 dirty 队列。
  r = store.update((d) => {
    d.sessions.first = { n: 1 }
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, true)
  h = store.health()
  assert.equal(h.dirty, true)
  assert.ok(h.lastError)
  assert.equal(h.retries, 0)
  assert.equal(fs.existsSync(file), false)

  // 第二条补丁排在第一条后面；每次 update 都会尝试 flush，但锁还在，仍失败且顺序不变。
  r = store.update((d) => {
    d.sessions.second = { n: 2 }
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore, '活锁不能被抢、不能被改')
  assert.equal(warnings.length, 1, '同一告警窗口内只告警一次')

  r = store.flush()
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(store.health().retries, 2)
  assert.equal(store.health().dirty, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore)

  // 锁被原持有者释放。
  fs.unlinkSync(lockPath)
  r = store.flush()
  assert.equal(r.ok, true)
  assert.equal(r.rev, 2)
  h = store.health()
  assert.equal(h.dirty, false)
  assert.equal(h.rev, 2)
  assert.equal(h.lastError, null)
  assert.equal(h.retries, 4, '两次失败的 flush 各一条 + 最后一次成功各一条')

  const disk = readJson(file)
  assert.equal(disk.rev, 2)
  assert.deepEqual(disk.sessions, { first: { n: 1 }, second: { n: 2 } })
  assert.equal(disk.sessions.strictShouldNotLand, undefined)
  assert.deepEqual(names(dir), ['state.json'], '锁释放与补写后不留锁/临时文件')
  assert.equal(warnings.length, 1, '限频告警没有刷屏')
})

test('死锁回收：同机 pid 不活即使租约未过期也可回收；异机死 pid 未过期绝不抢', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  let clock = 1000
  const store = storeFor(dir, {
    instanceId: 'reclaimer',
    now: () => clock,
    leaseMs: 1000,
    isPidAlive: (pid) => pid === process.pid,
    onWarn: () => {},
  })

  // 同机、pid=424242 被 isPidAlive 明确判死；leaseUntil 还远在 61000。
  const deadLock = lockFor({
    token: 'dead-holder',
    pid: 424242,
    host: os.hostname(),
    at: 1000,
    leaseUntil: 61000,
  })
  writeLock(dir, deadLock)
  let r = store.update((d) => {
    d.sessions.fromA = { yes: true }
  }, { strict: true })
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  assert.deepEqual(names(dir), ['state.json'], '原子回收的旧锁文件与自己的锁都要清理掉')
  assert.deepEqual(readJson(file).sessions, { fromA: { yes: true } })

  // 异机的 pid 即使本机 isPidAlive 说“不活”也不能据此回收；字段齐全、租约未到期 → 活锁。
  const remoteLock = lockFor({
    token: 'remote-live',
    pid: 424242,
    host: 'some-other-host.invalid',
    at: 1000,
    leaseUntil: 2000,
  })
  const lockPath = writeLock(dir, remoteLock)
  const lockText = fs.readFileSync(lockPath, 'utf8')
  const other = storeFor(dir, {
    instanceId: 'other',
    now: () => clock,
    leaseMs: 1000,
    isPidAlive: () => false,
    onWarn: () => {},
  })
  r = other.update((d) => {
    d.sessions.fromB = { yes: true }
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockText, '异机未过期锁原样保留')
  assert.equal(other.health().dirty, true)

  // 到 leaseUntil 才算过期，这时 flush 才能接管并合并写入。
  clock = 2000
  r = other.flush()
  assert.equal(r.ok, true)
  assert.equal(r.rev, 2)
  const disk = readJson(file)
  assert.deepEqual(disk.sessions, { fromA: { yes: true }, fromB: { yes: true } })
  assert.deepEqual(names(dir), ['state.json'])
})

test('租约未过期且 pid 活着绝不抢；到 leaseUntil 当下才允许接管', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  let clock = 10_000
  const store = createStateStore({
    file,
    instanceId: 'lease-waiter',
    pid: process.pid,
    now: () => clock,
    leaseMs: 100,
    isPidAlive: () => true,
    onWarn: () => {},
  })

  const lockPath = writeLock(dir, lockFor({
    token: 'alive-token',
    pid: 77777,
    host: os.hostname(),
    instanceId: 'alive-other',
    at: 10_000,
    leaseUntil: 10_100,
  }))
  const lockText = fs.readFileSync(lockPath, 'utf8')

  clock = 10_099
  let r = store.update((d) => {
    d.sessions.afterLease = true
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockText, '差 1ms 也不抢')
  assert.equal(fs.existsSync(file), false)

  clock = 10_100
  r = store.flush()
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  assert.deepEqual(readJson(file).sessions, { afterLease: true })
  assert.deepEqual(names(dir), ['state.json'])
})

test('A 持锁被过期回收：B 接管写入后，A 迟到不得覆盖 B，也不得删/留锁', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  let clock = 1000
  const leaseMs = 100
  const common = { now: () => clock, leaseMs, isPidAlive: () => true, onWarn: () => {} }
  const a = storeFor(dir, { ...common, instanceId: 'A' })
  const b = storeFor(dir, { ...common, instanceId: 'B' })
  const aOld = a.load()
  let bResult = null

  // 同步事务里让 A 的 mutator 耗时跨过自己的租约，并在同一调用栈里让 B 完整走一遍回收+写入。
  const ra = a.update((d) => {
    d.sessions.a = { from: 'A-late' }
    clock += leaseMs + 50 // A 的锁 leaseUntil=1100，现在 1150 已过期
    bResult = b.update((db) => {
      db.sessions.b = { from: 'B-won' }
    }, { strict: true })
  }, { strict: true })

  assert.equal(bResult.ok, true)
  assert.equal(bResult.rev, 1)
  assert.equal(b.state.rev, 1)

  // A 迟到回来：fence 发现租约过期/锁已不属于自己 → 不写盘、不递增 rev、不改 committed。
  assert.equal(ra.ok, false)
  assert.equal(ra.code, 'FENCE_LOST')
  assert.equal(ra.queued, false)
  assert.equal(a.getSnapshot(), aOld)
  assert.equal(a.state.rev, 0)
  assert.ok(a.health().lastError)
  assert.equal(a.health().dirty, false)

  const disk = readJson(file)
  assert.equal(disk.rev, 1)
  assert.deepEqual(disk.sessions, { b: { from: 'B-won' } })
  assert.equal(disk.sessions.a, undefined, '旧 holder 不能把 a 盖到 B 的新状态上')
  // B 正常释放了自己的锁；A 的 finally 释放也没留下东西，也没把 B 的写入弄坏。
  assert.deepEqual(names(dir), ['state.json'])
})

test('旧 holder 的 token 防误删：租约内锁被换成新持有者后，迟到写入被拒且释放不删新锁', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const clock = 5000
  const lockPath = `${file}.lock`
  const a = storeFor(dir, {
    instanceId: 'old-holder',
    now: () => clock,
    leaseMs: 1000,
    isPidAlive: () => true,
  })

  // 新持有者的锁是活锁：同机 pid 活、租约到 6000。A 自己的租约也还没到点，
  // 所以这里专门验证“token 不认了”这一条 fencing，而不是只靠时间过期。
  const replacement = lockFor({
    token: 'new-owner-token',
    pid: process.pid,
    host: os.hostname(),
    instanceId: 'new-owner',
    at: clock,
    leaseUntil: 6000,
  })
  const replacementText = `${JSON.stringify(replacement)}\n`

  const r = a.update((d) => {
    d.sessions.a = { late: true }
    // 模拟 A 持锁期间锁路径被新持有者接管（例如回收竞态/外部修复）；不能真让 B 在这里写完，
    // 因为那样 B 会正常释放，测不到“旧 holder 释放时不删仍在的新锁”。
    fs.unlinkSync(lockPath)
    fs.writeFileSync(lockPath, replacementText)
  }, { strict: true })

  assert.equal(r.ok, false)
  assert.equal(r.code, 'FENCE_LOST')
  assert.equal(a.health().dirty, false)
  assert.equal(a.health().rev, 0)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), replacementText, 'A 的 finally 不能删掉/改动新锁')
  assert.equal(fs.existsSync(file), false, 'A 的迟到写入不得落盘')
  assert.deepEqual(names(dir), ['state.json.lock'], '没有遗留临时文件或回收文件')

  // 证明锁里仍是新 token，之后真正的持有者可以按它自己的规则释放。
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'new-owner-token')
})

test('mutator 抛错或序列化失败：finally 放锁，不写盘、不递增 rev、不改 committed、不留 tmp', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const store = storeFor(dir, { onWarn: () => {} })
  store.load()

  const base = store.update((d) => {
    d.sessions.base = { ok: true }
  }, { strict: true })
  assert.equal(base.ok, true)
  assert.equal(base.rev, 1)
  const baselineText = fs.readFileSync(file, 'utf8')
  const baselineState = store.getSnapshot()

  // strict:true 也走返回错误约定，不向调用方抛。
  const r1 = store.update((d) => {
    d.sessions.poison = true
    throw new Error('boom-strict')
  }, { strict: true })
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'MUTATOR_FAILED')
  assert.equal(r1.queued, false)
  assert.match(r1.error, /boom-strict/)
  assert.equal(store.getSnapshot(), baselineState, 'committed 引用不动')
  assert.equal(store.state.rev, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), baselineText)
  assert.equal(store.health().dirty, false)
  assert.ok(store.health().lastError)
  assert.deepEqual(names(dir), ['state.json'], '抛错后锁必须由 finally 放掉，无 tmp')

  // strict:false 同样不把异常抛给业务，也不把确定性坏闭包塞进重试队列。
  const r2 = store.update((d) => {
    d.sessions.poison = true
    throw new Error('boom-nonstrict')
  })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'MUTATOR_FAILED')
  assert.equal(r2.queued, false)
  assert.match(r2.error, /boom-nonstrict/)
  assert.equal(store.getSnapshot(), baselineState)
  assert.equal(fs.readFileSync(file, 'utf8'), baselineText)
  assert.equal(store.health().dirty, false)
  assert.equal(store.health().rev, 1)
  assert.deepEqual(names(dir), ['state.json'])

  // 序列化失败（循环引用）同样发生在写盘前，要放锁并清临时/不创建临时。
  const r3 = store.update((d) => {
    d.sessions.circle = d.sessions
  }, { strict: true })
  assert.equal(r3.ok, false)
  assert.equal(r3.code, 'SERIALIZE_FAILED')
  assert.equal(store.getSnapshot(), baselineState)
  assert.equal(fs.readFileSync(file, 'utf8'), baselineText)
  assert.equal(store.health().rev, 1)
  assert.deepEqual(names(dir), ['state.json'])

  // async mutator 不能进同步事务：不采纳它在 await 前后对 draft 的改动，也不留 Promise 拒绝或锁。
  const r4 = store.update(async (d) => {
    d.sessions.asyncPoison = true
  }, { strict: true })
  assert.equal(r4.ok, false)
  assert.equal(r4.code, 'ASYNC_MUTATOR')
  assert.equal(store.getSnapshot(), baselineState)
  assert.equal(fs.readFileSync(file, 'utf8'), baselineText)
  assert.deepEqual(names(dir), ['state.json'])

  // 锁确实释放了：下一次正常更新可立即成功，rev 从 1 → 2。
  const ok = store.update((d) => {
    d.sessions.after = true
  }, { strict: true })
  assert.equal(ok.ok, true)
  assert.equal(ok.rev, 2)
  assert.deepEqual(readJson(file).sessions, { base: { ok: true }, after: true })
})

test('坏 JSON：原文件备份 .corrupt-<ts> 保留，load 返回空状态，之后可正常写且证据不动', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const bad = '{"sessions": {"x": '
  fs.writeFileSync(file, bad)
  const clock = 1_700_000_000_000
  const warnings = []
  const store = storeFor(dir, { now: () => clock, onWarn: (m) => warnings.push(m) })

  const loaded = store.load()
  assert.deepEqual(loaded, emptyState())
  assert.equal(store.state, loaded)
  assert.equal(fs.existsSync(file), false, '坏原件已被移走，不留在正式路径被覆盖')
  const backups = names(dir).filter((n) => n.startsWith('state.json.corrupt-'))
  assert.equal(backups.length, 1)
  assert.ok(backups[0].includes(String(clock)))
  const backupPath = path.join(dir, backups[0])
  assert.equal(fs.readFileSync(backupPath, 'utf8'), bad, '备份逐字节保留原坏 JSON')
  assert.ok(warnings.some((m) => m.includes('.corrupt-')))
  assert.equal(store.health().rev, 0)
  assert.equal(store.health().dirty, false)

  const r = store.update((d) => {
    d.sessions.recovered = true
  }, { strict: true })
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  assert.deepEqual(readJson(file).sessions, { recovered: true })
  assert.equal(fs.existsSync(backupPath), true)
  assert.equal(fs.readFileSync(backupPath, 'utf8'), bad, '后续写盘不触碰备份证据')
})

test('形状异常：根为 null/数组/标量时也先备份留证、不崩并按空状态继续', (t) => {
  const base = tempDir(t)
  const cases = [
    ['null', 'null'],
    ['array', '[1,2,3]'],
    ['string', '"just a string"'],
    ['number', '42'],
    ['boolean', 'true'],
  ]
  for (const [name, raw] of cases) {
    const dir = path.join(base, name)
    fs.mkdirSync(dir)
    const file = fileIn(dir)
    fs.writeFileSync(file, raw)
    const clock = 1_700_000_100_000
    const store = storeFor(dir, { now: () => clock, onWarn: () => {} })
    const loaded = store.load()
    assert.deepEqual(loaded, emptyState(), `${name}: 根必须是 plain object`)
    assert.equal(fs.existsSync(file), false, `${name}: 异常原件被移出正式路径`)
    const files = names(dir)
    assert.equal(files.length, 1, `${name}: 只多一份备份`)
    assert.ok(files[0].startsWith('state.json.corrupt-'), `${name}: 备份名`)
    assert.ok(files[0].includes(String(clock)), `${name}: 备份带时间戳`)
    assert.equal(fs.readFileSync(path.join(dir, files[0]), 'utf8'), raw, `${name}: 原始字节保留`)

    const r = store.update((d) => {
      d.sessions[name] = true
    }, { strict: true })
    assert.equal(r.ok, true, `${name}: 备份后仍可写`)
    assert.equal(r.rev, 1)
    assert.deepEqual(readJson(file).sessions, { [name]: true })
  }
})

test('子字段类型保守修复，未知字段/旧标量不丢；缺省的可选字段不被凭空补上', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const raw = {
    sessions: [],
    chainSettings: null,
    pendingArchives: 'oops',
    spawned: 5,
    titles: ['x'],
    coupling: null,
    handoffOps: [],
    globalDefaults: 'bad',
    rev: '7',
    lastHandoffAt: 123,
    lastHandoffTo: 's1',
    settings: { a: 1 },
    customLegacy: { keep: { deep: true }, list: [1, 2, 3] },
    'weird-field': ['keep'],
  }
  fs.writeFileSync(file, JSON.stringify(raw))
  const store = storeFor(dir, { onWarn: () => {} })
  const loaded = store.load()

  assert.deepEqual(loaded.sessions, {})
  for (const key of ['chainSettings', 'pendingArchives', 'spawned', 'titles', 'coupling', 'handoffOps', 'globalDefaults']) {
    assert.deepEqual(loaded[key], {}, `${key} 非 plain object → {}`)
  }
  assert.equal(loaded.rev, 0, '字符串 rev 不采信，保守归零')
  assert.equal(loaded.lastHandoffAt, 123)
  assert.equal(loaded.lastHandoffTo, 's1')
  assert.deepEqual(loaded.settings, { a: 1 })
  assert.deepEqual(loaded.customLegacy, raw.customLegacy)
  assert.deepEqual(loaded['weird-field'], ['keep'])
  assert.equal('missingOptional' in loaded, false)

  const r = store.update((d) => {
    d.sessions.newRow = { handedAt: 1 }
  }, { strict: true })
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  const disk = readJson(file)
  assert.equal(disk.rev, 1)
  assert.deepEqual(disk.customLegacy, raw.customLegacy)
  assert.deepEqual(disk.settings, { a: 1 })
  assert.equal(disk.lastHandoffAt, 123)
  assert.equal(disk.lastHandoffTo, 's1')
  assert.deepEqual(disk['weird-field'], ['keep'])

  // 没出现的可选字段（尤其 globalDefaults）不得被规范化凭空加上——它的“在不在”本身有语义。
  const dir2 = path.join(tempDir(t), 'absent')
  fs.mkdirSync(dir2)
  const file2 = fileIn(dir2)
  fs.writeFileSync(file2, '{}')
  const s2 = storeFor(dir2, { onWarn: () => {} })
  const loaded2 = s2.load()
  assert.deepEqual(loaded2, emptyState())
  assert.equal('globalDefaults' in loaded2, false)
  assert.equal('coupling' in loaded2, false)
  assert.equal('titles' in loaded2, false)
  assert.deepEqual(loaded2.chainSettings, {})
  assert.deepEqual(loaded2.handoffOps, {})
  assert.equal(fs.readFileSync(file2, 'utf8'), '{}', 'load 不因内存规范化而回写盘')
})

test('旧 state 无 rev：从 0 无损读取，旧字段全保留；首次提交 rev=1 且不丢字段', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const legacy = {
    sessions: { old: { handedAt: 5, handoff: { to: 'new', docPath: 'x.md' } } },
    chainSettings: { chain1: { warnPercent: 40, hardPercent: 50, updatedAt: 9 } },
    pendingArchives: { old: { to: 'new', at: 10, docPath: 'x.md', deadline: 99 } },
    spawned: { child: { at: '2026-01-01', t: 11, renamed: false } },
    titles: { old: { current: '旧标题' } },
    coupling: { instanceId: 'prev', pendingRestore: { instanceId: 'older', at: 3, restoreTo: 'auto' } },
    handoffOps: { src: { id: 'op1', phase: 'prepared', at: 1, updatedAt: 2 } },
    lastHandoffAt: 1234,
    lastHandoffTo: 'new',
    customTop: { keep: [1, 2] },
  }
  const legacyText = `${JSON.stringify(legacy, null, 2)}\n`
  fs.writeFileSync(file, legacyText)

  const store = storeFor(dir, { onWarn: () => {} })
  const loaded = store.load()
  assert.equal(loaded.rev, 0)
  assert.deepEqual(loaded.sessions, legacy.sessions)
  assert.deepEqual(loaded.chainSettings, legacy.chainSettings)
  assert.deepEqual(loaded.pendingArchives, legacy.pendingArchives)
  assert.deepEqual(loaded.spawned, legacy.spawned)
  assert.deepEqual(loaded.titles, legacy.titles)
  assert.deepEqual(loaded.coupling, legacy.coupling)
  assert.deepEqual(loaded.handoffOps, legacy.handoffOps)
  assert.equal(loaded.lastHandoffAt, 1234)
  assert.equal(loaded.lastHandoffTo, 'new')
  assert.deepEqual(loaded.customTop, legacy.customTop)
  assert.equal('globalDefaults' in loaded, false)
  assert.equal(fs.readFileSync(file, 'utf8'), legacyText, '只读 load 不改写旧文件')

  const r = store.update((d) => {
    d.sessions.added = { handedAt: 20 }
  }, { strict: true })
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  const disk = readJson(file)
  assert.equal(disk.rev, 1)
  assert.deepEqual(disk.sessions.old, legacy.sessions.old)
  assert.deepEqual(disk.sessions.added, { handedAt: 20 })
  for (const key of ['chainSettings', 'pendingArchives', 'spawned', 'titles', 'coupling', 'handoffOps', 'customTop']) {
    assert.deepEqual(disk[key], legacy[key], `${key} 跨提交保留`)
  }
  assert.equal(disk.lastHandoffAt, 1234)
  assert.equal(disk.lastHandoffTo, 'new')
  assert.equal('globalDefaults' in disk, false)
})

test('原子写：每次提交换 committed 引用，回读完整 JSON，不留 tmp/锁；工厂与 close 可用', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  assert.equal(StateStoreDefault, StateStore)
  const store = createStateStore({ file, instanceId: 'atomic-test', pid: process.pid })
  assert.ok(store instanceof StateStore)
  assert.equal(DEFAULT_LEASE_MS > 0, true)

  const initial = store.load()
  assert.equal(store.getSnapshot(), initial)
  assert.equal(store.state, initial)
  assert.equal(store.health().dirty, false)
  assert.equal(store.health().lastError, null)
  assert.equal(store.health().retries, 0)

  let previous = initial
  for (let i = 1; i <= 6; i += 1) {
    const r = store.update((d) => {
      d.sessions[`k${i}`] = { i, list: Array.from({ length: 100 }, (_, n) => n + i) }
    })
    assert.equal(r.ok, true)
    assert.equal(r.rev, i)
    assert.equal(r.state, store.state)
    assert.equal(store.getSnapshot(), store.state)
    assert.notEqual(store.state, previous, '成功后 committed 必须是新对象引用')
    previous = store.state
    assert.equal(store.health().rev, i)
  }

  const disk = readJson(file)
  assert.equal(disk.rev, 6)
  assert.equal(Object.keys(disk.sessions).length, 6)
  for (let i = 1; i <= 6; i += 1) {
    assert.deepEqual(disk.sessions[`k${i}`], { i, list: Array.from({ length: 100 }, (_, n) => n + i) })
  }
  const listed = names(dir)
  assert.deepEqual(listed, ['state.json'], '没有 .tmp-* / .lock / .reclaim-* / .release-* 残留')
  assert.ok(!listed.some((n) => n.includes('.tmp-') || n.includes('.lock') || n.includes('.reclaim') || n.includes('.release')))
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'), '盘上是带换行的完整 JSON 文本')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'POSIX 上状态文件 0600')
  }

  // close 是可选无操作：调用后不破坏 store，也不留资源。
  store.close()
  store.close()
  const r = store.update((d) => {
    d.sessions.afterClose = true
  })
  assert.equal(r.ok, true)
  assert.equal(r.rev, 7)
})

test('锁内容损坏/字段不全：不能立即抢，只按 mtime + leaseMs 观察窗到期后回收', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  const lockPath = `${file}.lock`
  fs.writeFileSync(lockPath, '{not-json')
  const { mtimeMs } = fs.statSync(lockPath)
  let clock = mtimeMs + 1 // 观察窗内
  const store = storeFor(dir, {
    now: () => clock,
    leaseMs: 1000,
    isPidAlive: () => true,
    onWarn: () => {},
  })

  let r = store.update((d) => {
    d.sessions.afterWindow = true
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'LOCK_BUSY')
  assert.equal(r.queued, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{not-json')
  assert.equal(fs.existsSync(file), false)

  clock = mtimeMs + 1001 // 到观察窗终点
  r = store.flush()
  assert.equal(r.ok, true)
  assert.equal(r.rev, 1)
  assert.deepEqual(readJson(file).sessions, { afterWindow: true })
  assert.deepEqual(names(dir), ['state.json'])
})

test('load 与构造参数：缺文件得到空状态不建文件；坏 options 明确报错；备份失败不静默覆盖', (t) => {
  const dir = tempDir(t)
  const file = fileIn(dir)
  assert.throws(() => new StateStore(), /options/)
  assert.throws(() => new StateStore({ file: '' }), /file/)
  assert.throws(() => new StateStore({ file, leaseMs: 0 }), /leaseMs/)

  const store = storeFor(dir)
  const loaded = store.load()
  assert.deepEqual(loaded, emptyState())
  assert.equal(fs.existsSync(file), false, '只读 load 不创建 state.json')
  assert.deepEqual(names(dir), [])

  // 备份失败时绝不能返回空状态继续把坏原件盖掉：明确抛 StateStoreError。
  const dir2 = path.join(tempDir(t), 'bad-backup')
  fs.mkdirSync(dir2)
  const file2 = fileIn(dir2)
  fs.writeFileSync(file2, '{broken')
  const blockedStore = storeFor(dir2, { onWarn: () => {} })
  // 占住所有可能的时间戳备份名，让原子 rename 无法留证（真实磁盘权限故障的确定性替身）。
  const ts = 1_700_000_200_000
  const blocked = storeFor(dir2, { now: () => ts, onWarn: () => {} })
  for (let n = 0; n < 20; n += 1) {
    fs.writeFileSync(`${file2}.corrupt-${ts}${n === 0 ? '' : `-${n}`}`, 'occupied')
  }
  assert.throws(
    () => blocked.load(),
    (err) => err instanceof StateStoreError && err.code === 'BACKUP_FAILED',
  )
  assert.equal(fs.readFileSync(file2, 'utf8'), '{broken', '备份失败时坏原件仍在原处，未被覆盖')
  assert.equal(blockedStore instanceof StateStore, true)
})
