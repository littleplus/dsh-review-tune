/**
 * 面板服务：左侧栏页面与宿主之间唯一的通道。
 *
 * 四个方法：
 * - `state()`   — 快照：已存配置（含 `whitelistYaml` 与 `toolWhitelist`）、配置错误、provider/model 目录、当前生效目标、能否写回；
 * - `efforts()` — 某模型支持的思考强度档位（面板按需查询，避免一次拉全部模型）；
 * - `save()`    — 解析并严格校验 YAML 白名单、工具名清单与模型目标后写回配置；
 * - `reset()`   — 删除本插件的配置（回到 DSH 默认行为）。
 *
 * 写入一律走宿主的 `configEditor.edit(entry, change)`：它负责加锁、保留 YAML 注释、
 * 原子写文件，然后触发 Loader 热协调（本插件随之重启）。本文件从不直接碰 YAML 文件本身，
 * 只用 `yaml` 包把面板里的白名单 YAML 文本和配置对象数组互转。
 *
 * 传输用宿主自带的 Typert Remote：这里手写 wire 描述符（等同生成物）。
 * **入参必须是 strict codec**（客户端 `$mount` 只认这个），result 用 `src-json` 透传。
 */

import YAML from 'yaml'

import { toRawConfig } from './config.js'
import { strictCodec } from './codec.js'
import { compileRule } from './rule.js'
import { compileToolWhitelist } from './tool-whitelist.js'

/** 插件行的 id，同时也是 profile 里覆盖行要用的 id。 */
export const ROW_ID = 'review-tune'

/** Remote 命名空间（客户端 `ctx.get('remote.review-tune')`）。 */
export const NAMESPACE = 'review-tune'

/** 包名，用于 wire 描述符的 id 前缀。 */
const PACKAGE = 'dsh-review-tune'

/** auto review 的包名，用于在面板里提示它是否已启用。 */
const AUTO_REVIEW_PACKAGE = '@deepseek-ai/dsh-experimental-auto-review'

/** 结果用宽松 codec：`src-json` 表示「就是合法 JSON」，客户端原样透传、宿主不校验。 */
const SRC_JSON = { mode: 'src-json' }

/** 入参 codec 的类型符号（宿主与浏览器两侧必须一致）。 */
export const SYMBOLS = {
  save: `${PACKAGE}#SavePayload`,
  efforts: `${PACKAGE}#EffortsPayload`,
}

/** 是否是普通对象（排除 null 与数组）。 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 服务缺失时的统一错误文本。 */
function unavailable(what) {
  return new Error(`${what} 不可用：当前 profile 没有加载这个服务`)
}

/** 读一个必填字符串字段。 */
function readText(value, field) {
  if (typeof value !== 'string') throw new TypeError(`${field} 必须是字符串`)
  return value.trim()
}

/** 一节的目标（provider + model + effort）。 */
function readTarget(value, field) {
  if (!isRecord(value)) throw new TypeError(`${field} 必须是对象`)
  return {
    provider: readText(value.provider, `${field}.provider`),
    model: readText(value.model, `${field}.model`),
    reasoningEffort: readText(value.reasoningEffort, `${field}.reasoningEffort`),
  }
}

const savePayload = strictCodec(SYMBOLS.save, (value) => {
  if (!isRecord(value)) throw new TypeError('save 需要一个对象 { autoReview, compact, whitelist, toolWhitelist }')
  if (typeof value.whitelist !== 'string') throw new TypeError('whitelist 必须是字符串')
  if (typeof value.toolWhitelist !== 'string') throw new TypeError('toolWhitelist 必须是字符串')
  return {
    autoReview: readTarget(value.autoReview, 'autoReview'),
    compact: readTarget(value.compact, 'compact'),
    whitelist: value.whitelist,
    toolWhitelist: value.toolWhitelist,
  }
})

const effortsPayload = strictCodec(SYMBOLS.efforts, (value) => {
  if (!isRecord(value)) throw new TypeError('efforts 需要一个对象 { provider, model }')
  return {
    provider: readText(value.provider, 'provider'),
    model: readText(value.model, 'model'),
  }
})

/** 在 configEditor 的条目里找本插件那一行。 */
function findEntry(editor) {
  try {
    const entries = editor.entries()
    if (!Array.isArray(entries)) return undefined
    return entries.find((entry) => entry?.options?.id === ROW_ID)
  } catch {
    return undefined
  }
}

/** 没建立可编辑行时直接给用户抄的配置片段。 */
function exampleSnippet() {
  return [
    `- id: ${ROW_ID}`,
    '  config:',
    '    autoReview:',
    '      provider: <provider>',
    '      model: <model>',
    '      reasoningEffort: high',
    '      whitelist:',
    '        - cmd: [cd, Set-Location]',
    '          args:',
    '            min: 1',
    '            max: 1',
    "            allow: '/^[^;&|<>]+$/'",
    '        - cmd: go',
    '          sub: test',
    '          env:',
    "            CGO_ENABLED: ['0', '1']",
    '          flags:',
    '            -v: true',
    "            -count: '/^\\d+$/'",
    '          args:',
    '            allow:',
    "              - './...'",
    '      toolWhitelist:',
    '        - read',
    '        - glob',
    '        - grep',
    '    compact:',
    '      provider: <provider>',
    '      model: <model>',
    '      reasoningEffort: medium',
  ].join('\n')
}

/** 判断 auto review 插件是否在组合里（面板只做提示，不影响功能）。 */
function autoReviewEnabled(ctx) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) return false
  try {
    return editor.entries().some((entry) => {
      const options = entry?.options ?? {}
      return options.name === AUTO_REVIEW_PACKAGE || options.id === 'auto-review' || options.id === 'include:auto-review'
    })
  } catch {
    return false
  }
}

/** 列出 provider 与其模型（模型列表失败时保留 provider 并带一条说明）。 */
async function providerCatalog(llm) {
  const catalog = []
  for (const provider of llm.listProviders()) {
    const entry = { id: provider.id, name: provider.name ?? provider.id, models: [], error: null }
    try {
      for (const model of await llm.listModels(provider.id)) {
        entry.models.push({ id: model.id, name: model.name ?? model.id })
      }
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
    }
    catalog.push(entry)
  }
  return catalog
}

/**
 * 当前生效的 provider/model/effort：取最近一个活跃 agent 的请求头。
 * 面板首次打开、还没有配置时用它预填。
 */
function effectiveTarget(ctx) {
  const agents = ctx.get('agents')
  if (agents === undefined || typeof agents.list !== 'function') return null
  const list = agents.list()
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const agent = list[index]
    const header = agent?.session?.requestHeader?.()
    const config = header?.config ?? agent?.options
    if (!isRecord(config)) continue
    if (typeof config.provider !== 'string' || config.provider === '') continue
    if (typeof config.model !== 'string' || config.model === '') continue
    // adapterDefaults.reasoningEffort 为 true 表示档位来自适配器默认值，不是用户选择。
    const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort
    return {
      provider: config.provider,
      model: config.model,
      reasoningEffort: typeof effort === 'string' ? effort : '',
    }
  }
  return null
}

/**
 * 把已编译规则列表格式化成面板编辑框显示的 YAML 字符串。
 * `lineWidth: 0` 防止长正则被自动折行破坏可读性。
 */
export function formatWhitelistYaml(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return ''
  return YAML.stringify(
    rules.map((rule) => rule.raw),
    { lineWidth: 0 },
  ).trimEnd()
}

/**
 * 解析并严格校验面板提交的白名单 YAML 文本；任一条错误直接抛异常阻止落盘。
 * @param {string} whitelistText 面板编辑框里的 YAML 文本。
 * @param {string} scope 错误前缀。
 * @returns {ReadonlyArray<object>}
 */
export function parseWhitelistYaml(whitelistText, scope = 'autoReview') {
  if (typeof whitelistText !== 'string' || whitelistText.trim() === '') return Object.freeze([])

  let parsed
  try {
    parsed = YAML.parse(whitelistText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${scope}：白名单 YAML 语法错误（${detail}）`)
  }

  // 纯注释文档解析结果为 null/undefined，视为空规则列表。
  if (parsed === null || parsed === undefined) return Object.freeze([])

  if (!Array.isArray(parsed)) {
    throw new Error(`${scope}：白名单顶层必须是规则数组（以 "- cmd: ..." 开头）`)
  }

  const rules = []
  for (let index = 0; index < parsed.length; index += 1) {
    const compiled = compileRule(parsed[index], `whitelist[${index}]`)
    if (!compiled.ok) throw new Error(`${scope}：${compiled.message}`)
    rules.push(compiled.rule)
  }
  return Object.freeze(rules)
}

/**
 * 解析并严格校验面板提交的工具名清单（每行一个名称）。
 * 任一行不合法直接抛异常阻止落盘；空文本视为空列表。
 * @param {string} text 面板编辑框里的文本。
 * @param {string} scope 错误前缀。
 * @returns {ReadonlyArray<string>}
 */
export function parseToolWhitelistText(text, scope = 'autoReview') {
  if (typeof text !== 'string' || text.trim() === '') return Object.freeze([])

  const listed = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')

  const compiled = compileToolWhitelist(listed, 'toolWhitelist')
  if (compiled.errors.length > 0) throw new Error(`${scope}：${compiled.errors[0]}`)
  return compiled.names
}

/** 把内部配置节转成面板可读的形状。 */
function sectionView(section) {
  if (section === null) return null
  return {
    provider: section.provider,
    model: section.model,
    reasoningEffort: section.reasoningEffort ?? '',
    whitelistYaml: formatWhitelistYaml(section.whitelist),
    toolWhitelist: section.toolWhitelist.slice(),
  }
}

/**
 * 校验并归一化面板提交的一节。
 * @param {object} llm LLM 服务（校验 provider/model/档位）。
 * @param {{ provider: string, model: string, reasoningEffort: string }} value 面板提交的一节。
 * @param {string} scope 错误信息里的节名。
 * @param {string|undefined} whitelistText 只有 autoReview 会传白名单 YAML 原文。
 * @param {string|undefined} toolWhitelistText 只有 autoReview 会传工具名清单原文。
 * @returns 内部配置节（provider/model 必填）。
 */
async function validateSection(llm, value, scope, whitelistText, toolWhitelistText) {
  if (value.provider === '') throw new Error(`${scope}：请选择 provider`)
  if (value.model === '') throw new Error(`${scope}：请选择 model`)

  const providers = llm.listProviders().map((provider) => provider.id)
  if (!providers.includes(value.provider)) throw new Error(`${scope}：provider ${value.provider} 未注册`)

  let models
  try {
    models = (await llm.listModels(value.provider)).map((model) => model.id)
  } catch (error) {
    throw new Error(`${scope}：读取 ${value.provider} 的模型列表失败（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (!models.includes(value.model)) throw new Error(`${scope}：model ${value.model} 不在 ${value.provider} 的模型列表里`)

  let reasoningEffort
  if (value.reasoningEffort !== '') {
    const info = await llm.resolveModelInfo(value.provider, value.model)
    const efforts = (info?.reasoning?.efforts ?? []).map((effort) => effort.id)
    if (!efforts.includes(value.reasoningEffort)) {
      throw new Error(`${scope}：${value.provider}/${value.model} 不支持思考强度 ${value.reasoningEffort}`)
    }
    reasoningEffort = value.reasoningEffort
  }

  const rules = typeof whitelistText === 'string' ? parseWhitelistYaml(whitelistText, scope) : Object.freeze([])
  const toolNames = typeof toolWhitelistText === 'string' ? parseToolWhitelistText(toolWhitelistText, scope) : Object.freeze([])

  return Object.freeze({
    provider: value.provider,
    model: value.model,
    reasoningEffort,
    whitelist: rules,
    toolWhitelist: toolNames,
  })
}

/**
 * 建面板服务对象。不继承宿主 Service：只要把对象 `provide` 到命名空间上，并带上
 * `typertRemote` 绑定，Gateway 就能按 `{service, namespace}` 找到它。
 *
 * @param {object} ctx 插件上下文。
 * @param {{ autoReview: object|null, compact: object|null, errors: Array<object> }} state 当前归一化配置。
 */
export function createPanelService(ctx, state) {
  const service = {
    /** 读快照。 */
    async state() {
      const editor = ctx.get('configEditor')
      const entry = editor === undefined ? undefined : findEntry(editor)
      let patchPath = null
      try {
        patchPath = editor?.documentPath ?? null
      } catch {
        patchPath = null
      }
      return {
        config: {
          autoReview: sectionView(state.autoReview),
          compact: sectionView(state.compact),
        },
        errors: state.errors,
        providers: await providerCatalog(ctx.llm),
        effective: effectiveTarget(ctx),
        autoReviewEnabled: autoReviewEnabled(ctx),
        editable: entry !== undefined,
        rowId: ROW_ID,
        patchPath,
        snippet: exampleSnippet(),
      }
    },

    /** 某模型支持的思考强度档位。 */
    async efforts(payload) {
      const info = await ctx.llm.resolveModelInfo(payload.provider, payload.model)
      return {
        efforts: (info?.reasoning?.efforts ?? []).map((effort) => ({ id: effort.id, name: effort.name })),
        defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : '',
      }
    },

    /** 校验并写回配置。 */
    async save(payload) {
      const editor = ctx.get('configEditor')
      if (editor === undefined) throw unavailable('configEditor')

      const autoReview = await validateSection(ctx.llm, payload.autoReview, 'autoReview', payload.whitelist, payload.toolWhitelist)
      const compact = await validateSection(ctx.llm, payload.compact, 'compact', undefined, undefined)
      const raw = toRawConfig({ autoReview, compact })

      // 校验可能是异步的（读模型列表）；重新取一次 entry，避免期间发生重载后 entry 失效。
      const entry = findEntry(editor)
      if (entry === undefined) {
        throw new Error(`没有找到可编辑的插件行：profile 的 cordis.patch.yml 里需要有一行 \`- id: ${ROW_ID}\`（bundle 会插入它，重启一次即可恢复）`)
      }

      await editor.edit(entry, (current, inherited) => {
        const base = isRecord(current) ? current : isRecord(inherited) ? inherited : {}
        return { ...base, ...raw }
      })
      return { saved: true }
    },

    /** 删除本插件的配置，回到 DSH 默认行为。 */
    async reset() {
      const editor = ctx.get('configEditor')
      if (editor === undefined) throw unavailable('configEditor')
      const entry = findEntry(editor)
      if (entry === undefined) throw new Error(`没有找到可编辑的插件行：profile 的 cordis.patch.yml 里需要有一行 \`- id: ${ROW_ID}\``)
      await editor.edit(entry, () => ({}))
      return { reset: true }
    },
  }

  // Gateway 校验：typertRemote.service 必须就是被 provide 的那个对象本身。
  service.typertRemote = Object.freeze({ service, serviceKey: NAMESPACE, namespace: NAMESPACE })
  return service
}

/** 注册给 `ctx.typert` 的 wire 描述符（等同生成物，手写）。 */
export const MANIFEST = {
  package: PACKAGE,
  face: 'host',
  schemas: [],
  invocations: [
    {
      id: `${PACKAGE}#${NAMESPACE}/state`,
      service: NAMESPACE,
      namespace: NAMESPACE,
      method: 'state',
      invocation: { kind: 'direct' },
      parameters: [],
      result: SRC_JSON,
    },
    {
      id: `${PACKAGE}#${NAMESPACE}/efforts`,
      service: NAMESPACE,
      namespace: NAMESPACE,
      method: 'efforts',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'payload', wire: 'payload', source: 'json', codec: effortsPayload }],
      result: SRC_JSON,
    },
    {
      id: `${PACKAGE}#${NAMESPACE}/save`,
      service: NAMESPACE,
      namespace: NAMESPACE,
      method: 'save',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'payload', wire: 'payload', source: 'json', codec: savePayload }],
      result: SRC_JSON,
    },
    {
      id: `${PACKAGE}#${NAMESPACE}/reset`,
      service: NAMESPACE,
      namespace: NAMESPACE,
      method: 'reset',
      invocation: { kind: 'direct' },
      parameters: [],
      result: SRC_JSON,
    },
  ],
  // 与 typert 生成物保持同形：本插件没有额外的 model 侧服务/事件/对象。
  model: { services: [], events: [], objects: [] },
}
