// 1.15.3（CAPA-016）：工具返回值要过宿主的「无损 JSON」校验。
//
// 宿主对工具返回先 snapshotJsonValue()／walkJsonValue() 严格走一遍，不认这些值（整笔拒收，
// 模型看到 `returned invalid output: value is not lossless JSON`）：
//   * undefined / function / symbol / bigint（任何位置，包括对象属性）
//   * 非有限数（NaN、±Infinity）和 -0
//   * 非普通对象（Date / Map / Set / class 实例）
//   * 数组带额外自有属性、循环引用
// JSON.stringify 会悄悄丢 undefined 属性、把 NaN 写成 null，落盘看着干净，内存里的返回对象却会炸；
// 所以不能拿 JSON.parse(JSON.stringify(x)) 当清洗。
//
// toJsonSafe(value)：把任意值洗成只含 null / boolean / 有限数字（-0→0）/ string /
// 普通对象（原型 Object.prototype 或 null）/ 数组 的纯 JSON 值。
// 规则：对象属性里的 undefined、function、symbol 直接丢弃；数组元素里的转 null；
// Date→ISO 串（无效日期→null）；bigint→字符串；Map→对象、Set→数组（键按 String）；
// class 实例按可枚举自有属性转普通对象；循环引用→'[Circular]'。
//
// losslessViolations(value)：按同一套规则列出不合规的位置（测试／自检用；合规返回空数组）。

function isPlainObject(v) {
  if (!v || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function toJsonSafe(value, seen = new WeakSet()) {
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (t === 'bigint') return String(value)
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
  // object
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : value.toISOString()
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        const v = toJsonSafe(item, seen)
        out.push(v === undefined ? null : v)
      }
      return out
    }
    if (value instanceof Map) {
      const out = {}
      for (const [k, v] of value) {
        const sv = toJsonSafe(v, seen)
        if (sv !== undefined) out[String(k)] = sv
      }
      return out
    }
    if (value instanceof Set) {
      const out = []
      for (const item of value) {
        const sv = toJsonSafe(item, seen)
        out.push(sv === undefined ? null : sv)
      }
      return out
    }
    const out = {}
    for (const key of Object.keys(value)) {
      let sv
      try {
        sv = toJsonSafe(value[key], seen)
      } catch {
        sv = undefined
      }
      if (sv !== undefined) out[key] = sv
    }
    return out
  } finally {
    seen.delete(value)
  }
}

// 宿主 walkJsonValue 的同口径检查：返回违规位置清单（空＝合规）。
export function losslessViolations(value, path = '$', out = [], seen = new WeakSet()) {
  const bad = (why) => out.push(`${path}: ${why}`)
  if (value === null) return out
  const t = typeof value
  if (t === 'string' || t === 'boolean') return out
  if (t === 'number') {
    if (!Number.isFinite(value)) bad('non-finite number')
    else if (Object.is(value, -0)) bad('-0')
    return out
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    bad(`not a JSON value (${t})`)
    return out
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    bad(`non-plain object (${Object.prototype.toString.call(value)})`)
    return out
  }
  if (seen.has(value)) {
    bad('circular reference')
    return out
  }
  seen.add(value)
  if (Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) bad(`array has extra own property "${key}"`)
    }
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) bad(`array hole at index ${i}`)
      losslessViolations(value[i], `${path}[${i}]`, out, seen)
    }
  } else {
    for (const key of Object.keys(value)) {
      losslessViolations(value[key], `${path}.${key}`, out, seen)
    }
  }
  seen.delete(value)
  return out
}
