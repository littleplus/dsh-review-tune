/**
 * 结构体白名单规则：Pattern 编译、规则校验归一化、单命令段严格子集匹配。
 *
 * 设计要点（与设计文档 §4 对应）：
 * - 值匹配统一走 `Pattern`：普通字符串是**精确字面量**全串匹配；只有 `/body/` 或
 *   `/body/i` 这种「以 `/` 开头且以 `/` 或 `/i` 结尾」的写法才被当作正则，并自动
 *   包裹为 `^(?:body)$` 做全串锚定。这样 `/dev/null`、`/usr/bin/go` 这类路径仍是
 *   字面量，不会被误当成 `/body/flags` 拆开。
 * - 规则对象只允许 `{ cmd, sub, shell, env, flags, args }`；旧版纯正则字符串显式
 *   报错，不再兼容（白名单是「命中即跳过评审」的显式放宽，宁可报错也不猜）。
 * - `matchRule` 是严格子集判定：命令段里出现的**任何** env、选项、位置参数都必须
 *   在规则声明的集合里，且值要命中对应 Pattern。任何不确定的情况一律返回 `false`
 *   （fail-closed → 走正常 LLM 评审）。
 *
 * 本模块零外部依赖，可被宿主与单测直接 import。
 */

/** 规则对象允许的顶层字段。 */
const RULE_KEYS = new Set(['cmd', 'sub', 'shell', 'env', 'flags', 'args'])

/** `args` 允许的字段。 */
const ARGS_KEYS = new Set(['min', 'max', 'allow'])

/** 合法的环境变量名 / 合法 shell 种类。 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const SHELL_KINDS = new Set(['posix', 'powershell'])

/** 是否是普通对象（排除 null、数组；`Object.entries` 可用即可）。 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 统一的失败返回值；成功返回值由各函数自己拼。 */
function fail(message) {
  return { ok: false, message }
}

/** 拼错误信息用的类型描述。 */
function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}

/**
 * 字符串是否是「被解释为正则」的写法：`/body/` 或 `/body/i`。
 *
 * 只认这两种精确形态，绝不把 `/usr/local/g` 这类路径当非法正则标志——纯文本上
 * 无法区分「正则 + g 标志」与「目录名 g」，误报会直接废掉一条合法规则。
 * 代价是 `/foo/g` 会被当成字面量；需要正则时只能写 `/foo/` 或 `/foo/i`。
 */
function isRegexShaped(text) {
  if (typeof text !== 'string' || !text.startsWith('/')) return false
  if (text.endsWith('/i') && text.length >= 3) return true
  return text.endsWith('/') && text.length >= 2
}

/** 数组是否全为字符串（空数组也算，交给 `compilePattern` 报「不能是空数组」）。 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * 编译单个字符串 Pattern。
 * @returns {{ ok: true, pattern: object } | { ok: false, message: string }}
 */
function compileOne(text, label) {
  if (isRegexShaped(text)) {
    const flags = text.endsWith('/i') && text.length >= 3 ? 'i' : ''
    const body = flags === 'i' ? text.slice(1, -2) : text.slice(1, -1)
    if (body === '') {
      return fail(`${label} 的正则体不能为空（"//" 与 "//i" 都是非法正则）`)
    }
    let regex
    try {
      regex = new RegExp('^(?:' + body + ')$', flags)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return fail(`${label} 正则无法编译：${text}（${detail}）`)
    }
    return {
      ok: true,
      pattern: Object.freeze({
        raw: text,
        match: (value) => typeof value === 'string' && regex.test(value),
      }),
    }
  }
  // 普通字符串：精确字面量，绝不解释 `.` `+` `$` 等字符。
  return {
    ok: true,
    pattern: Object.freeze({
      raw: text,
      match: (value) => value === text,
    }),
  }
}

/**
 * 编译一个 Pattern 字段（字符串、正则写法或非空字符串数组 OR）。
 * @param {unknown} input 配置里的原始值。
 * @param {string} label 错误信息里的位置描述，如 `rule.env.GOOS`。
 * @returns {{ ok: true, pattern: { raw: string|string[], match: (value: unknown) => boolean } } | { ok: false, message: string }}
 */
export function compilePattern(input, label = 'pattern') {
  if (typeof input === 'string') return compileOne(input, label)

  if (Array.isArray(input)) {
    if (input.length === 0) return fail(`${label} 不能是空数组`)
    const patterns = []
    for (let index = 0; index < input.length; index += 1) {
      const item = input[index]
      if (typeof item !== 'string') {
        return fail(`${label}[${index}] 必须是字符串（当前是 ${describeType(item)}）`)
      }
      const compiled = compileOne(item, `${label}[${index}]`)
      if (!compiled.ok) return compiled
      patterns.push(compiled.pattern)
    }
    return {
      ok: true,
      pattern: Object.freeze({
        raw: Object.freeze(input.slice()),
        match: (value) => typeof value === 'string' && patterns.some((pattern) => pattern.match(value)),
      }),
    }
  }

  return fail(`${label} 必须是字符串或非空字符串数组（当前是 ${describeType(input)}）`)
}

/**
 * 用已编译的 Pattern 校验一个值；非字符串值一律不通过（调用方保证传字符串）。
 * @returns {boolean}
 */
export function matchPattern(pattern, value) {
  if (typeof value !== 'string') return false
  if (pattern === null || typeof pattern !== 'object' || typeof pattern.match !== 'function') return false
  return pattern.match(value) === true
}

/**
 * 校验并归一化 `cmd` / `sub` 这类「精确字面量字符串列表」。
 * @returns {{ ok: true, values: readonly string[], raw: string|readonly string[]|undefined } | { ok: false, message: string }}
 */
function compileLiteralList(value, field, label, whitespaceHint) {
  const optional = field !== 'cmd'
  if (value === undefined || value === null) {
    if (optional) return { ok: true, values: Object.freeze([]), raw: undefined }
    return fail(`${label}.${field} 必填（非空字符串或非空字符串数组）`)
  }

  const asArray = Array.isArray(value)
  if (!asArray && typeof value !== 'string') {
    return fail(`${label}.${field} 必须是字符串或非空字符串数组`)
  }
  const list = asArray ? value : [value]
  if (list.length === 0) return fail(`${label}.${field} 不能是空数组`)

  const values = []
  for (let index = 0; index < list.length; index += 1) {
    const where = asArray ? `${label}.${field}[${index}]` : `${label}.${field}`
    const item = list[index]
    if (typeof item !== 'string') return fail(`${where} 必须是字符串（当前是 ${describeType(item)}）`)
    const text = item.trim()
    if (text === '') return fail(`${where} 不能为空`)
    // 主命令与子命令必须明确枚举：不接受正则写法。
    if (isRegexShaped(text)) return fail(`${where} 不能是 / 包裹的正则写法（${text}）`)
    if (/\s/.test(text)) return fail(`${where} 含空白（${text}），${whitespaceHint}`)
    values.push(text)
  }

  const frozen = Object.freeze(values.slice())
  return { ok: true, values: frozen, raw: asArray ? frozen : values[0] }
}

/**
 * 校验 `env`：键是环境变量名，值是 Pattern。
 * @returns {{ ok: true, value?: object, raw?: object } | { ok: false, message: string }}
 */
function compileEnv(value, label) {
  if (value === undefined || value === null) return { ok: true, value: undefined, raw: undefined }
  if (!isRecord(value)) return fail(`${label}.env 必须是对象（键为环境变量名，值为 Pattern）`)

  const patterns = {}
  const raw = {}
  for (const [name, patternValue] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) {
      return fail(`${label}.env 的键 ${name} 不是合法环境变量名（需匹配 /^[A-Za-z_][A-Za-z0-9_]*$/）`)
    }
    const compiled = compilePattern(patternValue, `${label}.env.${name}`)
    if (!compiled.ok) return compiled
    patterns[name] = compiled.pattern
    raw[name] = compiled.pattern.raw
  }
  return { ok: true, value: Object.freeze(patterns), raw: Object.freeze(raw) }
}

/**
 * 校验单个选项的值，产出归一化的 flagSpec：
 * - `true` → `{ mode: 'bool' }`
 * - 字符串 / 全字符串数组 → `{ mode: 'value', pattern }`
 * - 含 `true` 且至少一个字符串的数组 → `{ mode: 'bool-or-value', pattern }`
 * @returns {{ ok: true, spec: object, raw: unknown } | { ok: false, message: string }}
 */
function compileFlagValue(value, label) {
  if (value === true) return { ok: true, spec: Object.freeze({ mode: 'bool' }), raw: true }

  if (typeof value === 'string' || isStringArray(value)) {
    const compiled = compilePattern(value, label)
    if (!compiled.ok) return compiled
    return {
      ok: true,
      spec: Object.freeze({ mode: 'value', pattern: compiled.pattern }),
      raw: compiled.pattern.raw,
    }
  }

  if (Array.isArray(value)) {
    // 可选值开关：必须同时声明「裸写可用」与至少一个值 Pattern。
    const rawCopy = Object.freeze(value.slice())
    if (!value.includes(true)) {
      return fail(`${label} 的数组必须包含 true 与至少一个字符串 Pattern（或改写成字符串 / 全字符串数组）`)
    }
    const rest = []
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index]
      if (item === true) continue
      if (typeof item !== 'string') return fail(`${label}[${index}] 只能是字符串或 true`)
      rest.push(item)
    }
    if (rest.length === 0) {
      return fail(`${label} 的数组必须包含至少一个字符串 Pattern（只有 true 时请直接写成 true）`)
    }
    const compiled = compilePattern(rest, label)
    if (!compiled.ok) return compiled
    return {
      ok: true,
      spec: Object.freeze({ mode: 'bool-or-value', pattern: compiled.pattern }),
      raw: rawCopy,
    }
  }

  return fail(`${label} 只能是 true、Pattern，或包含 true 与字符串 Pattern 的数组（当前是 ${describeType(value)}）`)
}

/**
 * 校验 `flags`：键必须以 `-` 开头且不含空白 / `=` / `:`；`'--'` 只能声明为 true。
 * @returns {{ ok: true, value?: object, raw?: object } | { ok: false, message: string }}
 */
function compileFlags(value, label) {
  if (value === undefined || value === null) return { ok: true, value: undefined, raw: undefined }
  if (!isRecord(value)) return fail(`${label}.flags 必须是对象（键为选项名，如 -v / --short）`)

  const specs = {}
  const raw = {}
  for (const [key, specValue] of Object.entries(value)) {
    if (!key.startsWith('-')) return fail(`${label}.flags 的键 ${key} 必须以 - 开头`)
    if (key.length < 2) return fail(`${label}.flags 的键 ${key} 长度至少为 2`)
    if (/[\s=:]/.test(key)) return fail(`${label}.flags 的键 ${key} 不能含空白、= 或 :`)

    if (key === '--') {
      if (specValue !== true) return fail(`${label}.flags 的 '--' 只能是 true（声明允许选项终结符）`)
      specs[key] = Object.freeze({ mode: 'bool', terminator: true })
      raw[key] = true
      continue
    }

    const compiled = compileFlagValue(specValue, `${label}.flags['${key}']`)
    if (!compiled.ok) return compiled
    specs[key] = compiled.spec
    raw[key] = compiled.raw
  }
  return { ok: true, value: Object.freeze(specs), raw: Object.freeze(raw) }
}

/** 非负安全整数（args.min / args.max）。 */
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * 校验 `args`：仅允许 min / max / allow；allow 必填。
 * @returns {{ ok: true, value?: object, raw?: object } | { ok: false, message: string }}
 */
function compileArgs(value, label) {
  if (value === undefined || value === null) return { ok: true, value: undefined, raw: undefined }
  if (!isRecord(value)) return fail(`${label}.args 必须是对象，仅允许 min / max / allow 字段`)

  for (const key of Object.keys(value)) {
    if (!ARGS_KEYS.has(key)) return fail(`${label}.args 含未知字段 ${key}，仅允许 min / max / allow`)
  }
  if (value.allow === undefined || value.allow === null) {
    return fail(`${label}.args.allow 必填（每个位置参数都必须命中的 Pattern）`)
  }
  const allow = compilePattern(value.allow, `${label}.args.allow`)
  if (!allow.ok) return allow

  // 省略即 0（min）/ 不限（max）；显式 null 视作未配置，与其它可选字段一致。
  let min = 0
  if (value.min !== undefined && value.min !== null) {
    if (!isCount(value.min)) return fail(`${label}.args.min 必须是非负安全整数`)
    min = value.min
  }
  let max
  if (value.max !== undefined && value.max !== null) {
    if (!isCount(value.max)) return fail(`${label}.args.max 必须是非负安全整数`)
    max = value.max
    if (max < min) return fail(`${label}.args.max（${max}）不能小于 min（${min}）`)
  }

  const normalized = {
    min,
    ...(max === undefined ? {} : { max }),
    allow: allow.pattern,
  }
  const raw = {
    ...(value.min === undefined || value.min === null ? {} : { min }),
    ...(value.max === undefined || value.max === null ? {} : { max }),
    allow: allow.pattern.raw,
  }
  return { ok: true, value: Object.freeze(normalized), raw: Object.freeze(raw) }
}

/**
 * 校验并归一化一条结构体规则。
 *
 * 返回的 `rule.raw` 是**干净的纯对象**（只含用户配置过的字段、保留原值的
 * string/array 形态），可直接用于 `toRawConfig()` 与面板 YAML 序列化；
 * `rule` 上的 `cmd` / `sub` 统一归一化成只读字符串数组，`env` / `flags` / `args`
 * 是编译后的匹配结构（未配置的字段直接不出现）。
 *
 * @param {unknown} input 配置里的原始规则。
 * @param {string} label 错误信息里的位置描述，如 `whitelist[0]`。
 * @returns {{ ok: true, rule: object } | { ok: false, message: string }}
 */
export function compileRule(input, label = 'rule') {
  if (!isRecord(input)) {
    return fail(`${label} 必须是结构体规则对象（不再兼容纯正则字符串，请改写或移除）`)
  }

  for (const key of Object.keys(input)) {
    if (!RULE_KEYS.has(key)) {
      return fail(`${label} 含未知字段 ${key}，允许的字段为 cmd / sub / shell / env / flags / args`)
    }
  }

  const raw = {}

  const cmd = compileLiteralList(input.cmd, 'cmd', label, '主命令不能含空白，请将子命令写到 sub 字段')
  if (!cmd.ok) return cmd
  raw.cmd = cmd.raw

  const sub = compileLiteralList(input.sub, 'sub', label, '子命令不能含空白')
  if (!sub.ok) return sub
  if (sub.raw !== undefined) raw.sub = sub.raw

  let shell
  const rawShell = input.shell
  if (rawShell !== undefined && rawShell !== null) {
    if (typeof rawShell !== 'string' || !SHELL_KINDS.has(rawShell)) {
      return fail(`${label}.shell 只能是 'posix' 或 'powershell'（当前是 ${describeType(rawShell)}）`)
    }
    shell = rawShell
    raw.shell = rawShell
  }

  const env = compileEnv(input.env, label)
  if (!env.ok) return env
  if (env.raw !== undefined) raw.env = env.raw

  const flags = compileFlags(input.flags, label)
  if (!flags.ok) return flags
  if (flags.raw !== undefined) raw.flags = flags.raw

  const args = compileArgs(input.args, label)
  if (!args.ok) return args
  if (args.raw !== undefined) raw.args = args.raw

  const rule = {
    raw: Object.freeze(raw),
    cmd: cmd.values,
    sub: sub.values,
    ...(shell === undefined ? {} : { shell }),
    ...(env.value === undefined ? {} : { env: env.value }),
    ...(flags.value === undefined ? {} : { flags: flags.value }),
    ...(args.value === undefined ? {} : { args: args.value }),
  }
  return { ok: true, rule: Object.freeze(rule) }
}

/**
 * 在对象里查找键；`ci` 为 true 时大小写不敏感（PowerShell 语义）。
 * 返回命中的实际键名，找不到返回 undefined。
 */
function findKey(record, name, ci) {
  if (record === undefined || record === null) return undefined
  if (!ci) return Object.prototype.hasOwnProperty.call(record, name) ? name : undefined
  const needle = name.toLowerCase()
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === needle) return key
  }
  return undefined
}

/** 按 `ci` 比较两个字符串 token。 */
function equalToken(left, right, ci) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  return ci ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 拆出内联选项的键与值：
 * - 优先取首个 `=`（`-flag=val`）；
 * - PowerShell 下若没有 `=`，或首个 `:` 在 `=` 之前，则取首个 `:`（`-Param:Val`）。
 * @returns {{ key: string, value: string } | null}
 */
function splitInlineFlag(token, allowColon) {
  const eq = token.indexOf('=')
  const colon = allowColon ? token.indexOf(':') : -1
  let at = -1
  if (eq >= 0 && (colon < 0 || eq < colon)) at = eq
  else if (colon >= 0) at = colon
  if (at <= 0) return null
  return { key: token.slice(0, at), value: token.slice(at + 1) }
}

/**
 * 判定单条已编译规则是否严格命中一个命令段（设计文档 §4.3 的 6 步）。
 *
 * @param {object} rule `compileRule` 产出的规则。
 * @param {{ env: Record<string, string>, argv: string[] }} parsedCmd 命令段。
 * @param {'posix'|'powershell'} shellKind 命令语法种类。
 * @returns {boolean}
 */
export function matchRule(rule, parsedCmd, shellKind) {
  // 输入门禁：任何形状不对的情况都 fail-closed。
  if (!isRecord(rule)) return false
  if (!SHELL_KINDS.has(shellKind)) return false
  if (!isRecord(parsedCmd)) return false
  const { argv } = parsedCmd
  if (!Array.isArray(argv) || argv.length === 0) return false
  const env = isRecord(parsedCmd.env) ? parsedCmd.env : {}

  const ci = shellKind === 'powershell'

  // 1. shell 过滤：规则限定了 shell 时必须在对应 shell 下才生效。
  if (rule.shell !== undefined && rule.shell !== shellKind) return false

  // 2. 主命令精确匹配（PowerShell 下大小写不敏感）。
  const cmdList = Array.isArray(rule.cmd) ? rule.cmd : [rule.cmd]
  if (!cmdList.some((entry) => equalToken(argv[0], entry, ci))) return false

  // 3. env 严格子集：段里出现的每个 env 都必须在规则里声明且命中 Pattern。
  const envEntries = Object.entries(env)
  if (envEntries.length > 0) {
    if (!isRecord(rule.env)) return false
    for (const [name, value] of envEntries) {
      const key = findKey(rule.env, name, ci)
      if (key === undefined) return false
      if (!matchPattern(rule.env[key], value)) return false
    }
  }

  // 4. argv[1..] 顺序无关拆解：选项可任意穿插在位置参数与子命令之间。
  const flags = isRecord(rule.flags) ? rule.flags : undefined
  const allowTerminator = flags !== undefined && Object.prototype.hasOwnProperty.call(flags, '--')
  const positionals = []
  let afterDoubleDash = false
  let i = 1
  while (i < argv.length) {
    const tok = argv[i]
    if (typeof tok !== 'string') return false

    if (afterDoubleDash) {
      positionals.push(tok)
      i += 1
      continue
    }

    // `--` 选项终结符：只有规则显式声明了 '--': true 才允许。
    if (tok === '--') {
      if (!allowTerminator) return false
      afterDoubleDash = true
      i += 1
      continue
    }

    // 4.1 完整 token 命中选项名。
    const fullKey = flags === undefined ? undefined : findKey(flags, tok, ci)
    if (fullKey !== undefined) {
      const spec = flags[fullKey]
      if (spec.mode === 'bool' || spec.mode === 'bool-or-value') {
        // bool 与 bool-or-value 裸写都不吞下一个 token（消除歧义）。
        i += 1
        continue
      }
      // mode === 'value'：必须消费下一个 token 并命中 Pattern。
      if (i + 1 >= argv.length) return false
      if (!matchPattern(spec.pattern, argv[i + 1])) return false
      i += 2
      continue
    }

    // 4.2 内联值写法 `k=v`（PowerShell 额外支持 `k:v`）。
    if (flags !== undefined) {
      const inline = splitInlineFlag(tok, ci)
      if (inline !== null) {
        const inlineKey = findKey(flags, inline.key, ci)
        if (inlineKey !== undefined) {
          const spec = flags[inlineKey]
          // 纯布尔开关禁止传值。
          if (spec.mode === 'bool') return false
          if (!matchPattern(spec.pattern, inline.value)) return false
          i += 1
          continue
        }
      }
    }

    // 4.3 未命中规则的 `-` 开头 token 直接拒绝（绝不回落到 args）。
    // 单独的 '-' 是位置参数占位（是否允许由 args.allow 决定）。
    if (tok.length > 1 && tok.startsWith('-')) return false

    // 4.4 其余进位置参数。
    positionals.push(tok)
    i += 1
  }

  // 5. sub 必选子命令按顺序精确匹配 positionals 前缀。
  const subList = Array.isArray(rule.sub) ? rule.sub : rule.sub === undefined ? [] : [rule.sub]
  let restArgs
  if (subList.length > 0) {
    if (positionals.length < subList.length) return false
    for (let k = 0; k < subList.length; k += 1) {
      if (!equalToken(positionals[k], subList[k], ci)) return false
    }
    restArgs = positionals.slice(subList.length)
  } else {
    restArgs = positionals
  }

  // 6. args 严格子集：未配 args 时不允许任何额外位置参数。
  if (rule.args === undefined) return restArgs.length === 0
  const min = rule.args.min === undefined ? 0 : rule.args.min
  if (!(restArgs.length >= min)) return false
  if (rule.args.max !== undefined && restArgs.length > rule.args.max) return false
  return restArgs.every((arg) => matchPattern(rule.args.allow, arg))
}
