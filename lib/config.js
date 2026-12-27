/**
 * 配置归一化。
 *
 * Loader 行上的 config 是不可信输入（用户手写、面板写入、旧版本残留），这里把它
 * 变成运行时用的只读快照，并把所有问题收集成 `errors` 交给面板显示。
 *
 * 配置结构（DSH 0.4.0-rc.1 起）：
 * - `autoReview` 只保留白名单（`whitelist` / `toolWhitelist`）。自动审查的模型与
 *   思考强度已由 DSH 官方 `auxiliary-model`（设置行 `auxiliary-model-auto-review`）
 *   管理；本插件不再接受或改写 `provider` / `model` / `reasoningEffort`，旧字段会
 *   报配置错误并被忽略，避免与官方设置互相覆盖。
 * - `compact` 仍可覆盖 `/compact` / 自动压缩调用使用的 provider、model 与思考强度。
 *
 * 核心规则：**错误项按「未配置」处理，绝不半生效**。
 * - 整节缺失 → null（不覆盖 DSH 原有行为）。
 * - autoReview 缺失 → 两份白名单都为空；旧模型字段只报错，不影响同节白名单生效。
 * - compact 的 provider / model 必须成对出现且非空；只填一个按错误处理，整节不生效。
 * - reasoningEffort 省略或空串 → undefined（交给 adapter 默认）。
 * - whitelist 为结构体规则数组（由 `lib/rule.js` 校验）；旧版纯正则字符串或
 *   字段不合法的条目会被丢弃并记错误，其余合法规则继续生效。
 * - toolWhitelist 为精确工具名数组（由 `lib/tool-whitelist.js` 校验）；shell 工具名、
 *   正则写法或含空白的条目会被丢弃并记错误，其余合法工具名继续生效。
 */

import { compileRule } from './rule.js'
import { compileToolWhitelist } from './tool-whitelist.js'

/** autoReview 允许的字段：只有两份白名单。 */
const AUTO_REVIEW_KEYS = new Set(['whitelist', 'toolWhitelist'])

/** autoReview 里已被官方辅助模型设置取代的旧字段；出现即报错并忽略。 */
const LEGACY_REVIEW_MODEL_KEYS = new Set(['provider', 'model', 'reasoningEffort'])

/** compact 允许的字段：只有模型目标与思考强度。 */
const COMPACT_KEYS = new Set(['provider', 'model', 'reasoningEffort'])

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
 * 把 whitelist 归一化成已编译的结构体规则列表。
 * 不再兼容旧版纯正则字符串或多行字符串，遇到即记错误并丢弃。
 */
function readWhitelist(value, scope, errors) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    errors.push({
      scope,
      message: 'whitelist 必须是结构体规则数组（不再兼容旧版纯正则字符串，请改写或移除）',
    })
    return []
  }

  const rules = []
  for (let index = 0; index < value.length; index += 1) {
    const compiled = compileRule(value[index], `whitelist[${index}]`)
    if (!compiled.ok) {
      errors.push({ scope, message: compiled.message })
      continue
    }
    rules.push(compiled.rule)
  }
  return rules
}

/**
 * 把 toolWhitelist 归一化成精确工具名列表。
 * shell 工具名与非字符串条目由 `compileToolWhitelist` 报错并丢弃。
 */
function readToolWhitelist(value, scope, errors) {
  const compiled = compileToolWhitelist(value)
  for (const message of compiled.errors) errors.push({ scope, message })
  return compiled.names
}

/** 旧审查模型字段的提示：说明官方替代入口，引导用户清理残留配置。 */
function legacyReviewModelMessage(key) {
  return `${key} 已不再生效：自动审查模型改由 DSH 官方辅助模型设置（auxiliary-model-auto-review）管理，请删除该字段`
}

/**
 * 归一化 autoReview 节：只读取两份白名单；旧模型字段报错并忽略。
 * @returns 白名单配置，或 null 表示这一节未配置。
 */
function readAutoReviewSection(value, scope, errors) {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) {
    errors.push({ scope, message: `${scope} 必须是一个对象` })
    return null
  }

  for (const key of Object.keys(value)) {
    if (LEGACY_REVIEW_MODEL_KEYS.has(key)) {
      errors.push({ scope, message: legacyReviewModelMessage(key) })
      continue
    }
    if (!AUTO_REVIEW_KEYS.has(key)) errors.push({ scope, message: `未知字段 ${key}` })
  }

  return Object.freeze({
    whitelist: Object.freeze(readWhitelist(value.whitelist, scope, errors)),
    toolWhitelist: Object.freeze(readToolWhitelist(value.toolWhitelist, scope, errors)),
  })
}

/**
 * 归一化 compact 节。
 * @returns 有效配置，或 null 表示这一节不覆盖（及整节无效）。
 */
function readCompactSection(value, scope, errors) {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) {
    errors.push({ scope, message: `${scope} 必须是一个对象` })
    return null
  }

  for (const key of Object.keys(value)) {
    if (!COMPACT_KEYS.has(key)) {
      if (key === 'whitelist' || key === 'toolWhitelist') {
        errors.push({ scope, message: `compact 不支持 ${key}` })
      } else {
        errors.push({ scope, message: `未知字段 ${key}` })
      }
    }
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
  })
}

/**
 * 归一化整份配置。
 * @param {unknown} raw Loader 行上的原始 config。
 * @returns {{ autoReview: { whitelist: ReadonlyArray<object>, toolWhitelist: ReadonlyArray<string> }|null, compact: object|null, errors: Array<{scope:string,message:string}> }}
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
    autoReview: readAutoReviewSection(raw.autoReview, 'autoReview', errors),
    compact: readCompactSection(raw.compact, 'compact', errors),
    errors,
  }
}

/**
 * 把归一化结果转回可写入 Loader 的原始 config（面板保存时用）。
 * autoReview 只输出非空白名单；两份白名单都为空时整节省略（保存可清掉旧模型字段）。
 * compact 输出成对的 provider / model 与可选 reasoningEffort。
 */
export function toRawConfig({ autoReview, compact }) {
  const raw = {}
  if (autoReview !== null) {
    const section = {}
    if (autoReview.whitelist.length > 0) section.whitelist = autoReview.whitelist.map((rule) => rule.raw)
    if (autoReview.toolWhitelist.length > 0) section.toolWhitelist = autoReview.toolWhitelist.slice()
    if (Object.keys(section).length > 0) raw.autoReview = section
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
