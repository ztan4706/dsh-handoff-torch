// dsh-torch · coupling 生命周期判定（1.7.0 / CAPA-006）
//
// 为什么单独拎出来：`ctx.effect(couple)` 的 cleanup 在「插件安装触发的 profile 重载」里也会跑，
// 宿主不给我们「这一次是重载还是卸载」的判据（2026-12-13 实测：peer 起来 43ms 后 settings.json 被写回 auto）。
// 判据只能自己造：本实例启动时把唯一 id 写进 state；cleanup 不当场还原，过宽限期再看 state 里的实例还是不是自己。
//
// 放成纯函数是为了能直接打决策——测试不必起插件、不必等 5 秒。

export const COUPLE_DEFAULTS = { restoreGraceMs: 5000 }

/**
 * 实例 id：时间戳 + 随机段。
 * 别用「启动时间毫秒数」当判据——重载窗口就是几十毫秒，同毫秒会撞（问鲸 2026-12-13 复核点出来的）。
 */
export function newInstanceId(now = Date.now(), rand = Math.random) {
  return `${now.toString(36)}-${Math.floor(rand() * 0x100000).toString(36)}`
}

/** 事件的 level 三值：warn / hard / unknown。**不知道就写 unknown**，不许拿 hard 兜底。 */
export function normalizeLevel(level) {
  return level === 'warn' || level === 'hard' ? level : 'unknown'
}

/** 线名：给 prompt 与文档用。 */
export function lineLabel(level) {
  if (level === 'warn') return '动笔线'
  if (level === 'hard') return '硬线'
  return ''
}

/**
 * 宽限期到点后的决策。
 * @param {object} p
 * @param {string} p.myInstanceId    这是谁在做 cleanup
 * @param {string} p.stateInstanceId 现在 state 里记的实例 id（可能被别人改过）
 * @param {boolean} p.hasPending     是否真有一笔待还原
 * @returns {{action:'restore'|'claim'|'skip', reason:string}}
 *   restore＝真卸载，把 peer 的 handoff 还回去；
 *   claim  ＝有更新的实例在跑（重载），什么都不做，只把 marker 清掉；
 *   skip   ＝本来就没有待还原的事。
 */
export function decideRestore({ myInstanceId = '', stateInstanceId = '', hasPending = false } = {}) {
  if (!hasPending) return { action: 'skip', reason: 'no-pending' }
  // 注意：state 里没有 id（旧状态 / 被清过）时按「还是我」处理——还原比留着更安全，
  // 因为「关插件之后没人交接」是更坏的结局。
  if (stateInstanceId && stateInstanceId !== myInstanceId) return { action: 'claim', reason: 'reloaded' }
  return { action: 'restore', reason: 'uninstalled' }
}
