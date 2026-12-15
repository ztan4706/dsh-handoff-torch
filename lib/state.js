// dsh-torch · 状态事务底座（CHG-TORCH-2605 / H-01）
//
// 零依赖 ESM，只用同步 fs，供 index.js 在插件主流程里同步调用。
//
// 设计口径（只承诺这些，别向外推）：
// - 只约束「共用同一个 state.json 路径，并且都遵守本锁协议」的实例；
//   管不了宿主的 workspace/projcache、管不了别的工具或旧版进程，也不是跨主机强一致。
// - 提交走「拿锁 → 锁内重读盘 → mutator(新鲜 draft) → rev+1 → 随机临时文件原子替换 → 回读校验」。
//   成功后 this.state / getSnapshot() 换成盘上读回的新对象；调用方每次 update 后都该重新取 store.state，
//   不要继续拿自己手里的旧 state 闭包。
// - mutator(draft) 里只改 draft，不要 return 新根、不要自己改 rev（rev 由事务在 mutator 之后写）。
//   要清掉一个可选字段请 delete draft.foo；不要用 draft.foo = undefined/null 代替。
// - mutator 必须同步、不得重入同一个 store（会得到 REENTRANT；别的 store 的同步 update 可以）。
//   mutator 抛错、序列化失败、回读失败都不会更新 committed，也不会递增 rev。
//
// 返回约定（update / flush 都不靠抛异常报告业务失败）：
//   成功         { ok:true, rev, state }
//   失败         { ok:false, code, error, queued, retryable?, rev }
//     strict:true  : 基础设施失败也【不入队】，只返回明确错误（queued:false）。关键状态/显式工具用它；
//                    调用方看到 ok:false 必须按失败处理，不能当已落盘。若此前已有 dirty 队列，
//                    会先尝试 flush；仍排不空就返回 DIRTY_PENDING，不让严格写越过旧补丁。
//     strict:false : 不抛给业务。锁被占/租约丢失/读写等可重试错误会把 mutator 闭包放进内存 dirty 队列，
//                    返回 ok:false, queued:true；调用方（或后续定时路径）调用 flush() 按顺序补写。
//                    进程死掉会丢内存队列：只承诺「不报成功且可见」，不宣称持久 outbox。
//   确定性 mutator 错误（MUTATOR_FAILED / SERIALIZE_FAILED）不重试；flush 遇到时会把这条坏补丁移出队列，
//   保留 lastError 可见，避免一条永久坏掉的闭包把后面的补丁全部堵死。
//
// health() 给 stateHealth：{ dirty, lastError, retries, rev }
//   dirty     = 内存 dirty 队列非空
//   lastError = 最近一次失败的文字说明；之后一次成功提交或 flush 排空后清为 null
//   retries   = flush 里实际尝试重放补丁的累计次数（首次 update 没抢到锁不算，flush 每试一条算一次）
//   rev       = 当前 committed 的版本
//
// 锁协议（state.json.lock，wx 独占创建，JSON：{token,pid,host,instanceId,at,leaseUntil}）：
// - 只有「租约已到 leaseUntil」或「同机、pid 整数且 isPidAlive 明确返回 false」才可回收。
//   别的机器上的 pid 不探测；不同 host 的锁只认租约过期。isPidAlive 抛错按「活着」保守处理。
// - 回收先把锁原子 rename 到同目录唯一 .reclaim-* 名，再核对内容确实是我们判定过期的那把旧锁；
//   若 rename 到的是新持有者的锁（竞态），尽量 link 回原位、保留对方的锁并视为没抢到。
// - 每个事务自己的 token 只用于本次 update；写前、rename 前都校验「租约没过 + 锁文件里还是我的 token」。
//   过期被回收的旧 holder 迟到回来会得到 FENCE_LOST，不写盘、也不删新锁（释放前也校验 token）。
// - 租约不是心跳续期：一次 update 过长导致租约过期，本次写入会安全放弃；strict:false 由 flush 用新锁重做。
// - 文件锁无法对锁内容做 CAS，极端的跨进程回收竞态只能靠 rename + 回读 + token 校验尽量缩小；
//   需要更强跨主机/多写者保证时应由宿主提供单写者或原子存储接口。
//
// load() 的容错：
// - 读不到文件（ENOENT）→ 新状态 { sessions:{}, rev:0 }，不主动建文件。
// - JSON 坏了或根不是 plain object（null/数组/标量）→ 原文件改名到 <file>.corrupt-<ts>[-n] 留证，
//   返回空状态；备份失败会抛 StateStoreError(BACKUP_FAILED)，不吞掉证据去覆盖原文件。
// - 根正常时只保守修顶层集合字段：运行必需的 sessions / chainSettings / pendingArchives / spawned /
//   handoffOps 一定保证为 plain object（缺了或类型不对 → {}），所以锁内新鲜 draft 上可直接用；
//   已经出现的 titles / coupling / globalDefaults 若类型不对 → {}。
//   未知字段、旧标量字段都原样保留；旧 state 没有 rev 按 0 起步；没出现的 globalDefaults /
//   titles / coupling 不凭空补上（例如 globalDefaults 是否出现本身有语义）。
// - 非 ENOENT 的读取错误会抛 StateStoreError(READ_FAILED)，不伪装成空状态。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'

export const DEFAULT_LEASE_MS = 30_000
const DEFAULT_WARN_EVERY_MS = 10_000
const ALWAYS_MAP_FIELDS = [
  'chainSettings',
  'pendingArchives',
  'spawned',
  'handoffOps',
]
const PRESENT_MAP_FIELDS = [
  'titles',
  'coupling',
  'globalDefaults',
]

export class StateStoreError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'StateStoreError'
    this.code = code
  }
}

function randomHex(bytes) {
  return randomBytes(bytes).toString('hex')
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function freshState() {
  return { sessions: {}, rev: 0 }
}

/** 原地做保守规范化并返回同一个根对象。未知字段不动。 */
function normalizeState(state) {
  if (!isPlainObject(state.sessions)) state.sessions = {}
  for (const key of ALWAYS_MAP_FIELDS) {
    if (!isPlainObject(state[key])) state[key] = {}
  }
  state.rev = Number.isSafeInteger(state.rev) && state.rev >= 0 ? state.rev : 0
  for (const key of PRESENT_MAP_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(state, key) && !isPlainObject(state[key])) state[key] = {}
  }
  return state
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM = 进程在，只是不允许发信号；ESRCH 才是明确不在了。
    return err?.code === 'EPERM'
  }
}

function errorText(err) {
  return String(err?.message ?? err)
}

function fail(code, message, retryable = false, extra = {}) {
  return { ok: false, code, error: message, retryable, ...extra }
}

export class StateStore {
  /**
   * @param {object} options
   * @param {string} options.file 状态文件路径（同目录会放锁与临时文件）
   * @param {(hostname?: () => string)|string} [options.hostProvider] 主机名提供者（函数或字符串），默认 os.hostname()
   * @param {string} [options.instanceId] 实例 id，默认随机生成
   * @param {number} [options.pid] 本实例 pid，默认 process.pid
   * @param {() => number} [options.now] 时钟（毫秒），默认 Date.now；测试可注入假时钟
   * @param {(pid: number) => boolean} [options.isPidAlive] 同机 pid 存活判断，默认 process.kill(pid, 0)
   * @param {number} [options.leaseMs] 锁租约时长（毫秒），默认 30000
   * @param {(message: string) => void} [options.onWarn] 限频告警出口（index 可接 ctx.logger.warn）；默认静默
   * @param {number} [options.warnEveryMs] 两条告警的最小间隔，默认 10000
   */
  constructor(options) {
    if (!options || typeof options !== 'object') throw new TypeError('StateStore: 需要 options 对象')
    const {
      file,
      hostProvider,
      instanceId,
      pid = process.pid,
      now = Date.now,
      isPidAlive,
      leaseMs = DEFAULT_LEASE_MS,
      onWarn,
      warnEveryMs = DEFAULT_WARN_EVERY_MS,
    } = options
    if (typeof file !== 'string' || !file.trim()) throw new TypeError('StateStore: options.file 必须是非空字符串')
    if (typeof now !== 'function') throw new TypeError('StateStore: options.now 必须是函数')
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) throw new TypeError('StateStore: options.pid 必须是正整数')
    if (typeof leaseMs !== 'number' || !Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new RangeError('StateStore: options.leaseMs 必须是正数')
    }
    if (isPidAlive !== undefined && typeof isPidAlive !== 'function') {
      throw new TypeError('StateStore: options.isPidAlive 必须是函数')
    }

    this.file = path.resolve(file)
    this.lockFile = `${this.file}.lock`
    this.pid = pid
    this.instanceId = instanceId === undefined || instanceId === null || instanceId === ''
      ? `${pid}-${randomHex(6)}`
      : String(instanceId)
    this.now = now
    this.leaseMs = leaseMs

    let host = ''
    try {
      if (typeof hostProvider === 'function') host = String(hostProvider() || '')
      else if (typeof hostProvider === 'string') host = hostProvider
    } catch (err) {
      throw new StateStoreError('HOST_FAILED', `StateStore: hostProvider 抛错：${errorText(err)}`, err)
    }
    this.host = host || os.hostname() || 'localhost'

    this._isPidAlive = isPidAlive || defaultIsPidAlive
    this._onWarn = typeof onWarn === 'function' ? onWarn : null
    this._warnEveryMs = typeof warnEveryMs === 'number' && warnEveryMs > 0 ? warnEveryMs : DEFAULT_WARN_EVERY_MS
    this._lastWarnAt = null

    this._committed = freshState()
    this._committed.rev = 0
    this._rev = 0
    this._dirty = [] // [{ mutator }]：只存可重试的基础设施失败；闭包留在内存
    this._lastError = null
    this._retries = 0
    this._inTx = false
    this._flushing = false
  }

  /** 当前 committed 对象（同一引用；不要直接改它，写一律走 update）。 */
  get state() {
    return this._committed
  }

  getSnapshot() {
    return this._committed
  }

  health() {
    return {
      dirty: this._dirty.length > 0,
      lastError: this._lastError,
      retries: this._retries,
      rev: this._rev,
    }
  }

  /** 可选无操作：本模块不持有常驻 fd、定时器或子进程。 */
  close() {}

  _warn(message) {
    if (!this._onWarn) return
    const at = Number(this.now())
    if (this._lastWarnAt !== null && Number.isFinite(at) && at - this._lastWarnAt < this._warnEveryMs) return
    this._lastWarnAt = at
    try {
      this._onWarn(`[dsh-torch:state] ${message}`)
    } catch {
      /* 告警出口坏了不影响状态机 */
    }
  }

  /** 把损坏/形状不对的原文件改名留证；返回备份路径，原文件已消失（被别处处理）则返回 null。 */
  _backupCorrupt(reason) {
    const ts = Math.trunc(Number(this.now()) || Date.now())
    let lastErr
    for (let n = 0; n < 20; n += 1) {
      const candidate = `${this.file}.corrupt-${ts}${n === 0 ? '' : `-${n}`}`
      if (fs.existsSync(candidate)) continue
      try {
        fs.renameSync(this.file, candidate)
        return candidate
      } catch (err) {
        if (err?.code === 'ENOENT') return null // 原文件没了：调用方重读，不凭旧快照乱备份
        lastErr = err
        if (fs.existsSync(candidate)) continue // 名字被别的东西抢先占了，换后缀
        break
      }
    }
    throw new StateStoreError(
      'BACKUP_FAILED',
      `state 损坏（${reason}），但备份到 .corrupt-* 失败，拒绝覆盖原文件：${errorText(lastErr)}`,
      lastErr,
    )
  }

  /**
   * 读盘 + 校验/规范化。锁外（load）与锁内（update 重读）共用。
   * 损坏文件先备份再返回空态；备份失败会抛。
   */
  _readAndNormalize() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let text
      try {
        text = fs.readFileSync(this.file, 'utf8')
      } catch (err) {
        if (err?.code === 'ENOENT') return normalizeState(freshState())
        throw new StateStoreError('READ_FAILED', `读取 state 失败：${errorText(err)}`, err)
      }

      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        const backup = this._backupCorrupt('JSON 解析失败')
        if (backup === null) continue
        this._warn(`state JSON 解析失败，原文件已备份到 ${backup}：${errorText(err)}`)
        return normalizeState(freshState())
      }

      if (!isPlainObject(parsed)) {
        const shape = Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed
        const backup = this._backupCorrupt(`根不是 plain object（${shape}）`)
        if (backup === null) continue
        this._warn(`state 根形状异常（${shape}），原文件已备份到 ${backup}，本次按空状态继续`)
        return normalizeState(freshState())
      }

      return normalizeState(parsed)
    }
    throw new StateStoreError('READ_FAILED', '读取 state 多次重试仍失败（文件在并发变化）')
  }

  /**
   * 读取并规范化状态，更新 committed 快照。初始化时显式调一次。
   * @returns {object} 当前 committed state（与 store.state 同一引用）
   */
  load() {
    const next = this._readAndNormalize()
    this._committed = next
    this._rev = next.rev
    return next
  }

  // ---------------------------------------------------------------- 锁

  /** @returns {string|null} 锁文件文字；不存在为 null；其它读错抛出。 */
  _readLockText() {
    try {
      return fs.readFileSync(this.lockFile, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw new StateStoreError('LOCK_IO', `读取 state 锁失败：${errorText(err)}`, err)
    }
  }

  _parseLock(text) {
    try {
      const parsed = JSON.parse(text)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  /** 判定是否可回收；可回收返回原因文字，绝不能回收返回 null。 */
  _reclaimReason(parsed) {
    const at = Number(this.now())
    if (!Number.isFinite(at)) return null

    if (parsed) {
      // 1) 租约到期：不管 pid 看着活不活，也不管哪台机器，都算过期。
      if (typeof parsed.leaseUntil === 'number' && Number.isFinite(parsed.leaseUntil) && at >= parsed.leaseUntil) {
        return '租约已过期'
      }
      // 2) 只有同机且 pid 整数才探测存活；不同机器不能凭 pid 猜。
      if (parsed.host === this.host && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        let alive = true
        try {
          alive = Boolean(this._isPidAlive(parsed.pid))
        } catch {
          alive = true // 判不了就保守当活锁，等租约过期
        }
        if (!alive) return '同机持有进程已不在了'
      }
      // 3) 字段齐全的锁：租约未过期且不能确认同机已死 → 绝不抢。
      if (
        typeof parsed.leaseUntil === 'number' && Number.isFinite(parsed.leaseUntil) &&
        typeof parsed.host === 'string' && Number.isInteger(parsed.pid)
      ) {
        return null
      }
    }

    // 4) 锁内容坏了/字段不全：读不出可信租约或 pid。只能按 mtime + leaseMs 当观察窗；
    //    刚创建还没写完的锁 mtime 很新，不会被误回收。
    let stat
    try {
      stat = fs.statSync(this.lockFile)
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw new StateStoreError('LOCK_IO', `查看 state 锁失败：${errorText(err)}`, err)
    }
    const base = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0
    if (at >= base + this.leaseMs) return '锁内容损坏且已过租约观察窗'
    return null
  }

  /**
   * 原子回收：先把锁 rename 到同目录唯一名，再核对内容确实等于刚才判定过期的那份快照。
   * 若 rename 到的是别人刚放下的新锁（竞态），link 回原位，不把新持有者的锁删掉。
   * @returns {'reclaimed'|'gone'|'lost'}
   */
  _tryReclaim(snapshotText) {
    const claimName = `${this.lockFile}.reclaim-${this.pid}-${randomHex(12)}`
    try {
      fs.renameSync(this.lockFile, claimName)
    } catch (err) {
      if (err?.code === 'ENOENT') return 'gone'
      throw new StateStoreError('LOCK_IO', `回收残留锁失败：${errorText(err)}`, err)
    }

    let movedText = null
    try {
      movedText = fs.readFileSync(claimName, 'utf8')
    } catch {
      movedText = null
    }

    if (movedText === snapshotText) {
      try {
        fs.unlinkSync(claimName)
      } catch (err) {
        this._warn(`回收的旧锁文件 ${claimName} 清理失败：${errorText(err)}`)
      }
      return 'reclaimed'
    }

    // 移走的不是我们检查过的那把旧锁：这是新持有者的锁，尽量原子恢复。
    try {
      fs.linkSync(claimName, this.lockFile) // 目标已存在会 EEXIST，不会覆盖第三个人
      try {
        fs.unlinkSync(claimName)
      } catch {
        /* 留下的同 inode 硬链接不影响锁；最坏多一个 .reclaim 名字，下面不再用它 */
      }
      return 'lost'
    } catch (err) {
      if (err?.code === 'EEXIST') {
        this._warn(`锁回收竞态：锁路径已被另一实例占用，被移走的那把新锁保留在 ${claimName}`)
        return 'lost'
      }
      // 文件系统不支持硬链接等：目标空的话退回 rename 恢复。
      try {
        if (!fs.existsSync(this.lockFile)) {
          fs.renameSync(claimName, this.lockFile)
          return 'lost'
        }
      } catch {
        /* 恢复不了也不能删掉别人的锁；留着证据并告警 */
      }
      this._warn(`锁回收竞态：新锁未能恢复到原路径，保留在 ${claimName}`)
      return 'lost'
    }
  }

  /** 刚 wx 创建锁但写内容失败时，只清理明显还是自己刚建的那把（空/自己的 token）。 */
  _dropFailedCreate(token) {
    try {
      const text = this._readLockText()
      if (text === null) return
      const parsed = this._parseLock(text)
      if (text.trim() === '' || (parsed && parsed.token === token)) {
        try {
          fs.unlinkSync(this.lockFile)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  /** 取得本次事务的锁。返回 {ok:true,token,leaseUntil} 或可重试失败对象。 */
  _acquireLock() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
    } catch (err) {
      return fail('IO_ERROR', `创建 state 目录失败：${errorText(err)}`, true, { stage: 'mkdir' })
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = randomHex(16)
      const at = Number(this.now())
      const leaseUntil = at + this.leaseMs
      const payload = { token, pid: this.pid, host: this.host, instanceId: this.instanceId, at, leaseUntil }

      let fd
      try {
        // wx：同一路径只可能有一个创建者成功；0o600 在 POSIX 上不给同机别人读。
        fd = fs.openSync(this.lockFile, 'wx', 0o600)
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          return fail('LOCK_IO', `创建 state 锁失败：${errorText(err)}`, true, { stage: 'lock-open' })
        }

        // 被占用：读快照 → 只有确认死锁或租约过期才走原子回收，再回循环头部用 wx 竞争。
        let text
        try {
          text = this._readLockText()
        } catch (err2) {
          return fail(err2?.code || 'LOCK_IO', errorText(err2), true, { stage: 'lock-read' })
        }
        if (text === null) continue // 刚好释放：重新 wx 竞争

        const parsed = this._parseLock(text)
        let reason
        try {
          reason = this._reclaimReason(parsed)
        } catch (err2) {
          return fail(err2?.code || 'LOCK_IO', errorText(err2), true, { stage: 'lock-stat' })
        }
        if (!reason) {
          const owner = parsed
            ? `owner pid=${parsed.pid ?? '?'} host=${parsed.host ?? '?'} leaseUntil=${parsed.leaseUntil ?? '?'}`
            : '锁内容无法解析但观察窗未过'
          return fail('LOCK_BUSY', `state 锁被占用（${owner}），本次未写入`, true, { stage: 'lock-acquire' })
        }
        try {
          this._tryReclaim(text)
        } catch (err2) {
          return fail(err2?.code || 'LOCK_IO', errorText(err2), true, { stage: 'lock-reclaim' })
        }
        continue // 不管回收成没成，都回到 wx 重新竞争，绝不直接假定自己拿到了
      }

      // 拿到了空锁文件：一次写完 JSON + fsync + close。失败要清掉自己这把未完成的锁。
      let closed = false
      try {
        const buf = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
        let offset = 0
        while (offset < buf.length) offset += fs.writeSync(fd, buf, offset, buf.length - offset)
        fs.fsyncSync(fd)
        fs.closeSync(fd)
        closed = true
      } catch (err) {
        if (!closed) {
          try {
            fs.closeSync(fd)
          } catch {
            /* ignore */
          }
        }
        this._dropFailedCreate(token)
        return fail('LOCK_IO', `写 state 锁失败：${errorText(err)}`, true, { stage: 'lock-write' })
      }
      return { ok: true, token, leaseUntil }
    }
    return fail('LOCK_BUSY', 'state 锁竞争多次仍被占用，本次未写入', true, { stage: 'lock-acquire' })
  }

  /** 写入前的 fencing：租约还没到点，且盘上锁文件仍是本次 token。 */
  _lockIsOurs(token, leaseUntil) {
    const at = Number(this.now())
    if (!Number.isFinite(at) || !(at < leaseUntil)) return false
    let text
    try {
      text = this._readLockText()
    } catch {
      return false
    }
    if (text === null) return false
    const parsed = this._parseLock(text)
    return Boolean(parsed && parsed.token === token)
  }

  /** 释放前校验 token；用唯一 .release-* 名 rename 后再核对，不能盲删别人的新锁。 */
  _releaseLock(token) {
    let text
    try {
      text = this._readLockText()
    } catch {
      return
    }
    if (text === null) return
    const parsed = this._parseLock(text)
    if (!parsed || parsed.token !== token) return // 已不是我的锁：可能被回收/换新，绝不能删

    const releaseName = `${this.lockFile}.release-${this.pid}-${randomHex(10)}`
    try {
      fs.renameSync(this.lockFile, releaseName)
    } catch {
      return
    }

    let movedText = null
    try {
      movedText = fs.readFileSync(releaseName, 'utf8')
    } catch {
      movedText = null
    }
    const moved = this._parseLock(movedText || '')
    if (movedText === text || (moved && moved.token === token)) {
      try {
        fs.unlinkSync(releaseName)
      } catch {
        /* ignore */
      }
      return
    }

    // read 与 rename 之间锁被换成了新持有者的：把移走的锁恢复原处，不删除。
    try {
      fs.linkSync(releaseName, this.lockFile)
      try {
        fs.unlinkSync(releaseName)
      } catch {
        /* ignore */
      }
    } catch (err) {
      if (err?.code === 'EEXIST') {
        this._warn(`释放锁时发现新持有者，未删除对方锁（被移走的旧内容保留在 ${releaseName}）`)
      } else {
        try {
          if (!fs.existsSync(this.lockFile)) fs.renameSync(releaseName, this.lockFile)
        } catch {
          /* ignore */
        }
      }
    }
  }

  _fsyncDirBestEffort() {
    if (process.platform === 'win32') return // Windows 不要求管理员；目录 fsync 跳过
    let fd
    try {
      fd = fs.openSync(path.dirname(this.file), 'r')
      fs.fsyncSync(fd)
    } catch {
      /* POSIX 上尽力而为：有的文件系统不支持目录 fsync */
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ---------------------------------------------------------------- 单次事务

  /** 一次完整事务；不碰 dirty 队列，不管成功失败都按 token 放锁。 */
  _applyOnce(mutator) {
    if (typeof mutator !== 'function') {
      return fail('INVALID_MUTATOR', 'update/flush 需要一个 mutator 函数', false, { stage: 'mutator' })
    }
    if (this._inTx) {
      return fail('REENTRANT', '不能在同一个 StateStore 的事务里重入 update/flush', false, { stage: 'mutator' })
    }

    this._inTx = true
    let lock = null
    try {
      lock = this._acquireLock()
      if (!lock.ok) return lock
      const { token, leaseUntil } = lock

      // 锁内一定重读盘，绝不用构造时/上次 committed 的旧对象。
      let draft
      try {
        draft = this._readAndNormalize()
      } catch (err) {
        return fail(
          err instanceof StateStoreError ? err.code : 'READ_FAILED',
          errorText(err),
          true,
          { stage: 'read' },
        )
      }

      const prevRev = draft.rev
      if (prevRev >= Number.MAX_SAFE_INTEGER) {
        return fail('REV_OVERFLOW', 'state.rev 已达 Number.MAX_SAFE_INTEGER，拒绝溢出', false, { stage: 'rev' })
      }

      // mutator 在新鲜 draft 上跑。它抛错时 draft 直接丢弃：不 rev+1、不写盘、不换 committed。
      let mutatorOut
      try {
        mutatorOut = mutator(draft)
      } catch (err) {
        return fail('MUTATOR_FAILED', `mutator 抛错（未写入）：${errorText(err)}`, false, { stage: 'mutator' })
      }
      if (mutatorOut && typeof mutatorOut.then === 'function') {
        // 同步事务不接受 async mutator：await 之后的修改不在锁内。吞掉它的后续 rejection，丢弃这次 draft。
        try {
          mutatorOut.then(undefined, () => {})
        } catch {
          /* ignore */
        }
        return fail('ASYNC_MUTATOR', 'mutator 必须同步，不能返回 Promise（本次未写入）', false, { stage: 'mutator' })
      }

      // rev 在 mutator 之后由事务写，mutator 改 rev 无效。
      draft.rev = prevRev + 1
      normalizeState(draft) // 防止 mutator 把根集合字段改成非对象；未知字段仍不动

      let text
      try {
        text = `${JSON.stringify(draft, null, 2)}\n`
      } catch (err) {
        return fail('SERIALIZE_FAILED', `state 序列化失败（未写入）：${errorText(err)}`, false, { stage: 'serialize' })
      }
      if (typeof text !== 'string' || text === 'undefined\n') {
        return fail('SERIALIZE_FAILED', 'state 序列化结果不是 JSON 对象文本（未写入）', false, { stage: 'serialize' })
      }

      // 第一次 fencing：mutator 可能跑了很久，租约可能已经过期或被别人回收。
      if (!this._lockIsOurs(token, leaseUntil)) {
        return fail('FENCE_LOST', '本次事务的租约已过期或锁已被回收，放弃写入', true, { stage: 'fence' })
      }

      // 同目录随机不可预测临时名，wx 独占创建，0o600。
      const tmp = `${this.file}.tmp-${this.pid}-${randomHex(16)}`
      let fd
      let tmpExists = false
      let renamed = false
      try {
        try {
          fd = fs.openSync(tmp, 'wx', 0o600)
          tmpExists = true
        } catch (err) {
          return fail('WRITE_FAILED', `创建 state 临时文件失败：${errorText(err)}`, true, { stage: 'open-tmp' })
        }

        try {
          const buf = Buffer.from(text, 'utf8')
          let offset = 0
          while (offset < buf.length) offset += fs.writeSync(fd, buf, offset, buf.length - offset)
          fs.fsyncSync(fd)
          fs.closeSync(fd)
          fd = undefined
        } catch (err) {
          return fail('WRITE_FAILED', `写 state 临时文件失败：${errorText(err)}`, true, { stage: 'write-tmp' })
        }

        // 第二次 fencing：fsync 可能很慢；rename 覆盖正式文件前的最后一刻再确认。
        if (!this._lockIsOurs(token, leaseUntil)) {
          return fail('FENCE_LOST', '写临时文件期间租约失效，放弃 rename 覆盖', true, { stage: 'fence' })
        }

        try {
          fs.renameSync(tmp, this.file) // 同目录原子替换；成功后 tmp 这个名字不存在了
          renamed = true
          tmpExists = false
        } catch (err) {
          return fail('WRITE_FAILED', `替换 state 文件失败：${errorText(err)}`, true, { stage: 'rename' })
        }
        this._fsyncDirBestEffort()

        // 回读校验：必须与写入文本逐字节一致且可 JSON.parse，才更新 committed。
        let back
        try {
          back = fs.readFileSync(this.file, 'utf8')
        } catch (err) {
          return fail('VERIFY_FAILED', `回读 state 失败（未更新 committed）：${errorText(err)}`, false, { stage: 'verify' })
        }
        if (back !== text) {
          return fail('VERIFY_FAILED', '回读 state 与写入内容不一致（未更新 committed）', false, { stage: 'verify' })
        }
        let next
        try {
          next = JSON.parse(back)
        } catch (err) {
          return fail('VERIFY_FAILED', `回读 state 不是合法 JSON（未更新 committed）：${errorText(err)}`, false, { stage: 'verify' })
        }
        if (!isPlainObject(next) || next.rev !== draft.rev) {
          return fail('VERIFY_FAILED', '回读 state 形状或 rev 不符（未更新 committed）', false, { stage: 'verify' })
        }

        this._committed = normalizeState(next)
        this._rev = this._committed.rev
        this._lastError = null
        return { ok: true, rev: this._rev, state: this._committed }
      } catch (err) {
        // 兜底：任何没预料到的写路径错误都不能留临时文件；rename 前失败可重试，rename 后不可盲重试。
        return fail(
          renamed ? 'VERIFY_FAILED' : 'WRITE_FAILED',
          `写 state 失败：${errorText(err)}`,
          !renamed,
          { stage: renamed ? 'verify' : 'write' },
        )
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd)
          } catch {
            /* ignore */
          }
        }
        if (tmpExists && !renamed) {
          try {
            fs.unlinkSync(tmp)
          } catch {
            /* ignore：清理失败不掩盖原始错误 */
          }
        }
      }
    } catch (err) {
      // 最外层兜底：strict:false 也不许把意外异常抛给业务；未预期错误不自动重放。
      return fail(
        err instanceof StateStoreError ? err.code : 'STATE_INTERNAL',
        `state 事务异常：${errorText(err)}`,
        false,
        { stage: 'transaction' },
      )
    } finally {
      try {
        if (lock && lock.ok) this._releaseLock(lock.token)
      } catch {
        /* 释放失败也不能掩盖事务结果；锁有自己的租约兜底 */
      }
      this._inTx = false
    }
  }

  // ---------------------------------------------------------------- 对外写口

  /**
   * 同步事务：把 mutator 应用到锁内重读的新鲜 state 并原子提交。
   * @param {(draft: object) => void} mutator
   * @param {{strict?: boolean}} [options] strict 默认 false
   * @returns {{ok: true, rev: number, state: object} | {ok: false, code: string, error: string, queued: boolean, rev: number, retryable?: boolean}}
   */
  update(mutator, options = {}) {
    const strict = Boolean(options && options.strict === true)
    if (typeof mutator !== 'function') {
      const r = fail('INVALID_MUTATOR', 'update 需要一个 mutator 函数', false)
      this._lastError = r.error
      return { ...r, queued: false, rev: this._rev }
    }
    if (this._inTx) {
      return { ...fail('REENTRANT', '不能在同一个 StateStore 的事务里重入 update', false), queued: false, rev: this._rev }
    }

    if (!strict) {
      // 队列不为空时不能插队直接写，必须排到已失败的补丁后面保持顺序。
      if (this._dirty.length > 0) {
        const entry = { mutator }
        this._dirty.push(entry)
        const flushed = this._flushInternal()
        if (flushed.ok) {
          return { ok: true, rev: this._rev, state: this._committed, flushed: true }
        }
        if (this._dirty.includes(entry)) {
          return { ...flushed, queued: true, rev: this._rev }
        }
        // 这条闭包自己确定性失败被移出队列了；不假装入队。
        return { ok: false, code: flushed.code, error: flushed.error, queued: false, retryable: false, rev: this._rev }
      }

      const r = this._applyOnce(mutator)
      if (r.ok) return r
      this._lastError = r.error
      if (r.retryable) {
        this._dirty.push({ mutator })
        this._warn(`state 暂未落盘（${r.code}），补丁已入 dirty 队列等待 flush：${r.error}`)
        return { ok: false, code: r.code, error: r.error, queued: true, retryable: true, rev: this._rev }
      }
      this._warn(`state 更新失败（${r.code}）：${r.error}`)
      return { ok: false, code: r.code, error: r.error, queued: false, retryable: false, rev: this._rev }
    }

    // strict：先试排空已有补丁；排不空就拒绝越过，绝不把这次关键写悄悄排进内存队列。
    if (this._dirty.length > 0) {
      const flushed = this._flushInternal()
      if (!flushed.ok) {
        return {
          ok: false,
          code: this._dirty.length > 0 ? 'DIRTY_PENDING' : flushed.code,
          error: `先前排队的补丁尚未落盘（${flushed.code}）：${flushed.error}`,
          queued: false,
          retryable: false,
          rev: this._rev,
        }
      }
    }

    const r = this._applyOnce(mutator)
    if (r.ok) return r
    this._lastError = r.error
    return { ok: false, code: r.code, error: r.error, queued: false, retryable: Boolean(r.retryable), rev: this._rev }
  }

  /** flush 的实现；公开 flush() 只是不带参数的入口。 */
  _flushInternal() {
    if (this._flushing) {
      return { ok: false, code: 'FLUSH_IN_PROGRESS', error: 'flush 正在执行，不能重入', queued: this._dirty.length > 0, retryable: true, rev: this._rev }
    }
    if (this._dirty.length === 0) return { ok: true, rev: this._rev, state: this._committed }

    this._flushing = true
    let failure = null
    try {
      while (this._dirty.length > 0) {
        const entry = this._dirty[0]
        this._retries += 1 // 每真正重放一条补丁算一次重试；首次 update 失败入队不算
        const r = this._applyOnce(entry.mutator)
        if (r.ok) {
          this._dirty.shift() // 成功落盘后才移除，失败保留原位
          continue
        }
        this._lastError = r.error
        if (!r.retryable) {
          // 确定性失败重放多少次都一样：丢掉这条坏补丁，保留错误；后面的补丁下次还能继续。
          this._dirty.shift()
          failure = { ok: false, code: r.code, error: r.error, queued: this._dirty.length > 0, retryable: false, rev: this._rev }
          break
        }
        this._warn(`state flush 重试仍失败（${r.code}）：${r.error}`)
        failure = { ok: false, code: r.code, error: r.error, queued: true, retryable: true, rev: this._rev }
        break
      }
    } finally {
      this._flushing = false
    }

    if (failure) return failure
    this._lastError = null
    return { ok: true, rev: this._rev, state: this._committed }
  }

  /**
   * 重试内存 dirty 队列（按入队顺序；没有定时器，由调用方在锁释放后/收尾时调用）。
   * 不抛业务失败；返回与 update 相同形状的结果。
   */
  flush() {
    return this._flushInternal()
  }
}

/** 等价工厂：createStateStore(options) === new StateStore(options)。 */
export function createStateStore(options) {
  return new StateStore(options)
}

export default StateStore
