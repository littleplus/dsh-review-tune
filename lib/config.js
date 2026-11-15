/**
 * 配置归一化。
 *
 * Loader 行上的 config 是不可信输入（用户手写、面板写入、旧版本残留），这里把它
 * 变成运行时用的只读快照，并把所有问题收集成 `errors` 交给面板显示。
 *
 * 核心规则：**错误项按「未配置」处理，绝不半生效**。
 * - 整节缺失 → null（不覆盖 DSH 原有行为）。
 * - provider / model 必须成对出现且非空；只填一个按错误处理。
 * - reasoningEffort 省略或空串 → undefined（交给 adapter 默认）。
 * - whitelist 每条一行正则；编译失败的条目被丢弃并记错误，其余继续生效。
 */

/** 每节允许的字段；出现其它字段大概率是拼写错误，记一条错误提示但不阻断。 */
const SECTION_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'whitelist'])

/** 顶层允许的字段。 */
const ROOT_KEYS = new Set(['autoReview', 'compact'])

/** 是否是普通对象（排除 null 与数组）。 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 读取可选的字符串字段：缺失/null 视为空串，非字符串记错误。 */
function readString(value, field, scope, errors) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    errors.push({ scope, message: `${field} 必须是字符串` })
    return ''
  }
  return value.trim()
}

/**
 * 把 whitelist 归一化成 `{ source, regex }` 列表。
 * 接受字符串数组，也接受一个多行字符串（YAML 的 `|` 块写法）。
 */
function readWhitelist(value, scope, errors) {
  let lines
  if (value === undefined || value === null) return []
  if (typeof value === 'string') {
    lines = value.split(/\r?\n/)
  } else if (Array.isArray(value)) {
    lines = []
    for (const entry of value) {
      if (typeof entry !== 'string') {
        errors.push({ scope, message: 'whitelist 的每一项都必须是字符串' })
        continue
      }
      // 数组项里也可能有多行文本（面板按行拆分后一般不会，但手写配置可能）。
      lines.push(...entry.split(/\r?\n/))
    }
  } else {
    errors.push({ scope, message: 'whitelist 必须是字符串数组' })
    return []
  }

  const rules = []
  for (const line of lines) {
    const source = line.trim()
    if (source === '') continue
    try {
      rules.push({ source, regex: new RegExp(source) })
    } catch (error) {
      errors.push({
        scope,
        message: `正则无法编译：${source}（${error instanceof Error ? error.message : String(error)}）`,
      })
    }
  }
  return rules
}

/**
 * 归一化一节（autoReview / compact）。
 * @returns 有效配置，或 null 表示「这一节不覆盖」。
 */
function readSection(value, scope, errors, allowWhitelist) {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) {
    errors.push({ scope, message: `${scope} 必须是一个对象` })
    return null
  }

  for (const key of Object.keys(value)) {
    if (!SECTION_KEYS.has(key)) errors.push({ scope, message: `未知字段 ${key}` })
    if (key === 'whitelist' && !allowWhitelist) errors.push({ scope, message: 'compact 不支持 whitelist' })
  }

  const provider = readString(value.provider, 'provider', scope, errors)
  const model = readString(value.model, 'model', scope, errors)
  const reasoningEffort = readString(value.reasoningEffort, 'reasoningEffort', scope, errors)

  if (provider === '' || model === '') {
    // 成对必填：缺一个或全缺都算错误，整节不生效，避免拿半个目标去发请求。
    errors.push({ scope, message: `${scope} 需要同时填写 provider 与 model` })
    return null
  }

  return Object.freeze({
    provider,
    model,
    reasoningEffort: reasoningEffort === '' ? undefined : reasoningEffort,
    whitelist: allowWhitelist ? Object.freeze(readWhitelist(value.whitelist, scope, errors)) : Object.freeze([]),
  })
}

/**
 * 归一化整份配置。
 * @param {unknown} raw Loader 行上的原始 config。
 * @returns {{ autoReview: object|null, compact: object|null, errors: Array<{scope:string,message:string}> }}
 */
export function normalizeConfig(raw) {
  const errors = []
  if (raw === undefined || raw === null) return { autoReview: null, compact: null, errors }
  if (!isRecord(raw)) {
    errors.push({ scope: 'config', message: 'config 必须是一个对象' })
    return { autoReview: null, compact: null, errors }
  }

  for (const key of Object.keys(raw)) {
    if (!ROOT_KEYS.has(key)) errors.push({ scope: 'config', message: `未知字段 ${key}` })
  }

  return {
    autoReview: readSection(raw.autoReview, 'autoReview', errors, true),
    compact: readSection(raw.compact, 'compact', errors, false),
    errors,
  }
}

/**
 * 把归一化结果转回可写入 Loader 的原始 config（面板保存时用）。
 * 只写两节；`null` 的节直接省略。
 */
export function toRawConfig({ autoReview, compact }) {
  const raw = {}
  if (autoReview !== null) {
    raw.autoReview = {
      provider: autoReview.provider,
      model: autoReview.model,
      ...(autoReview.reasoningEffort === undefined ? {} : { reasoningEffort: autoReview.reasoningEffort }),
      ...(autoReview.whitelist.length === 0 ? {} : { whitelist: autoReview.whitelist.map((rule) => rule.source) }),
    }
  }
  if (compact !== null) {
    raw.compact = {
      provider: compact.provider,
      model: compact.model,
      ...(compact.reasoningEffort === undefined ? {} : { reasoningEffort: compact.reasoningEffort }),
    }
  }
  return raw
}
