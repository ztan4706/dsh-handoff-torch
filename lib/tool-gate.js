// 注册前的工具闸门：本机已经有人提供这个工具了，就不要重复注册。
//
// 为什么需要：同名工具在宿主里重复注册会**直接报错**
// （`ctx.tools.register` 的契约：duplicates within one layer fail），而两台机器装的插件不一样——
// 有的环境装了别的小插件，已经提供 `session_archive` / `session_rename`；
// 另一些环境没有。dsh-torch 把这两个工具并了进来，于是两边都装就会撞。
//
// 判据是「接口耦合得上」，分两层：
//   require  我们**一定会传**的字段：得存在、类型对、而且要是对面的必填项 ——
//            不然我们按自己的用法传过去会被拒，那是更坏的「以为有、其实不通」。
//   accept   我们**可能会传**的字段：存在且类型对即可（对面不要求它，但得收得下）。
//
// 三种结论：
//   register        没有同名工具，正常注册
//   skip-compatible 有，而且接口覆盖我们需要的字段 → 不注册，用对面那份
//   skip-conflict   有，但接口对不上 → 也不能注册（会撞），但必须大声告诉人

function describe(def) {
  return { name: String(def?.name || ''), hasOutput: Boolean(def?.output) }
}

function fieldsOf(def) {
  const props = def?.parameters?.properties
  const required = def?.parameters?.required
  return {
    props: props && typeof props === 'object' ? props : {},
    required: Array.isArray(required) ? required.map(String) : [],
  }
}

/**
 * @param {object} tools 宿主 tools 服务（`ctx.tools`）
 * @param {{name: string, require?: Record<string,string>, accept?: Record<string,string>}} spec
 */
export function inspectExistingTool(tools, spec) {
  const name = String(spec?.name || '')
  if (!name) return { action: 'register', detail: '没有工具名，直接注册' }
  if (!tools || typeof tools.get !== 'function') {
    return { action: 'register', detail: '宿主没有 tools.get，查不到谁注册过，直接注册' }
  }
  let def
  try {
    def = tools.get(name)
  } catch (err) {
    return { action: 'register', detail: `tools.get 抛错（${err?.message || err}），按「没有」处理` }
  }
  if (!def) return { action: 'register', detail: '本机没有同名工具' }

  const { props, required } = fieldsOf(def)
  const mismatch = []

  for (const [key, wantType] of Object.entries(spec.require || {})) {
    const got = props[key]
    if (!got) {
      mismatch.push(`${key}（对面没有这个字段）`)
      continue
    }
    if (wantType && got.type && got.type !== wantType) {
      mismatch.push(`${key}（类型 ${got.type}，我们要 ${wantType}）`)
      continue
    }
    if (!required.includes(key)) mismatch.push(`${key}（对面不是必填）`)
  }

  for (const [key, wantType] of Object.entries(spec.accept || {})) {
    const got = props[key]
    if (!got) {
      mismatch.push(`${key}（对面没有这个字段，我们传了会被拒）`)
      continue
    }
    if (wantType && got.type && got.type !== wantType) {
      mismatch.push(`${key}（类型 ${got.type}，我们要 ${wantType}）`)
    }
  }

  const need = [...Object.keys(spec.require || {}), ...Object.keys(spec.accept || {})]
  if (mismatch.length) {
    return {
      action: 'skip-conflict',
      detail: `同名工具已存在，但接口对不上：${mismatch.join('；')}`,
      existing: describe(def),
    }
  }
  return {
    action: 'skip-compatible',
    detail: `同名工具已存在，接口覆盖我们要用的字段（${need.join('、') || '无需参数'}）`,
    existing: describe(def),
  }
}
