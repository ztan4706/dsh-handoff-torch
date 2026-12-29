// 纯逻辑：这个会话属于哪个「房间」，该用哪一套交接配置。
// 不碰 DSH、不读文件——index.js 把 cwd 与配置递进来，这里只回答两个问题：
//   1. 它是不是住在 roomRoot 这间屋子里？（不是的话，房主的四件套一样都不能用）
//   2. 它的交接文档该落在哪？（屋里 = 配置的 handoffDir；屋外 = 它自己的 .dsh/handoff）
//
// 为什么需要（2026-12-05 管家报的 issue）：交接配置原来是一份全局的，
// 任何工作区的会话都会把文档写进鲸屋、拿房主的 readHint 起棒、改房主的归档表。
// 「一个插件一份配置」没错，错在没问一句「这个会话住在谁的房间里」。

/** 路径归一：统一分隔符、去尾斜杠、Windows 下不分大小写。 */
export function normalizePath(p) {
  const s = String(p || '').trim().replace(/\\/g, '/')
  const trimmed = s.length > 1 ? s.replace(/\/+$/, '') : s
  return /^[a-zA-Z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

/** child 是否在 root 里面（含 root 本身）。 */
export function isUnder(child, root) {
  const c = normalizePath(child)
  const r = normalizePath(root)
  if (!c || !r) return false
  if (c === r) return true
  return c.startsWith(r.endsWith('/') ? r : r + '/')
}

/**
 * 从一组 workspaceRules 里挑最长命中的那条。
 * 规则形状：{ match, handoffDir?, readHint?, registryPath?, handoffHint?, label? }
 */
export function matchRule(cwd, rules = []) {
  let best = null
  for (const rule of Array.isArray(rules) ? rules : []) {
    const match = String(rule?.match || '').trim()
    if (!match) continue
    if (!isUnder(cwd, match)) continue
    if (!best || normalizePath(match).length > normalizePath(best.match).length) best = rule
  }
  return best
}

/**
 * 算这个会话用哪套交接配置。
 *
 * @param {string} cwd 会话的工作目录（源会话的）
 * @param {object} cfg { roomRoot, workspaceRules, handoffDir, readHint, registryPath, handoffHint }
 * @returns {{scope:'owner'|'stranger', matchedBy:string, handoffDir:string, readHint:string,
 *            registryPath:string, handoffHint:string, fallbackDir:string}}
 *
 * - 命中 workspaceRules → 用这条规则补出来的配置（scope=owner：这是**显式**指的屋子）
 * - 没命中、但配了 roomRoot 且 cwd 不在它里面 → stranger：
 *   文档落 `<cwd>/.dsh/handoff`，readHint / registryPath / handoffHint 一律清空——
 *   宁可让接班按它自己的规矩接手，也不把房主的协议套到别人头上。
 * - 其余 → owner，用全局四件套（老配置的行为不变）。
 */
export function bucketFor(cwd, cfg = {}) {
  const defaults = {
    handoffDir: String(cfg.handoffDir || '').trim(),
    readHint: String(cfg.readHint || '').trim(),
    registryPath: String(cfg.registryPath || '').trim(),
    handoffHint: String(cfg.handoffHint || '').trim(),
  }
  // 统一用正斜杠拼：Windows 认、POSIX 也认；大小写按原样保留（fs 在 Windows 上不区分）。
  // 1.15.1：文件系统根 "/"（或 "//"、"\\"）是有效 cwd，不能被去尾斜杠剥成空串——否则会被误判 unknownCwd、永远交不了接。
  const rawCwd = String(cwd || '').trim().replace(/\\/g, '/')
  const cwdSlash = rawCwd === '' ? '' : (rawCwd.replace(/\/+$/, '') || '/')
  const fallbackDir = cwdSlash ? (cwdSlash.endsWith('/') ? cwdSlash + '.dsh/handoff' : cwdSlash + '/.dsh/handoff') : ''
  const rules = Array.isArray(cfg.workspaceRules) ? cfg.workspaceRules : []
  const rule = rules.length ? matchRule(cwd, rules) : null

  if (rule) {
    const pick = (key) => (rule[key] != null && String(rule[key]).trim() !== '' ? String(rule[key]).trim() : defaults[key])
    return {
      scope: 'owner',
      unknownCwd: false,
      matchedBy: String(rule.match || ''),
      handoffDir: pick('handoffDir'),
      readHint: pick('readHint'),
      registryPath: pick('registryPath'),
      handoffHint: pick('handoffHint'),
      fallbackDir,
    }
  }

  const roomRoot = String(cfg.roomRoot || '').trim()
  // 1.9.0 / L-01：配了 roomRoot 却没有可判定的 cwd——不能回退成 owner。
  // 工作区不明的路人会话要是拿到房主 handoffDir/readHint，就会把文档写进别人家。
  if (roomRoot && !cwdSlash) {
    return {
      scope: 'stranger',
      unknownCwd: true,
      matchedBy: '',
      handoffDir: '',
      readHint: '',
      registryPath: '',
      handoffHint: '',
      fallbackDir: '',
    }
  }
  if (roomRoot && !isUnder(cwd, roomRoot)) {
    return {
      scope: 'stranger',
      unknownCwd: false,
      matchedBy: '',
      handoffDir: '',
      readHint: '',
      registryPath: '',
      handoffHint: '',
      fallbackDir,
    }
  }

  return {
    scope: 'owner',
    unknownCwd: false,
    matchedBy: roomRoot || '',
    handoffDir: defaults.handoffDir,
    readHint: defaults.readHint,
    registryPath: defaults.registryPath,
    handoffHint: defaults.handoffHint,
    fallbackDir,
  }
}

/** 交接文档真正写到哪：配了就用配的，没配（或屋外）就落会话自己的 .dsh/handoff。 */
export function docDirFor(bucket) {
  return String(bucket?.handoffDir || '').trim() || String(bucket?.fallbackDir || '').trim()
}
