/**
 * 白名单：从 auto review 的评审请求里认出「待审调用」，取出 shell 命令文本，
 * 经保守词法解析与结构体规则逐段匹配。
 *
 * 匹配语义：
 * - 先看工具名白名单（`toolWhitelist`）：工具名精确命中即放行，不解析参数；
 *   已知 shell 工具名永远不按名放行。
 * - 再看命令白名单：仅已知 shell（pwsh/powershell/bash/sh/zsh/shell）可进入；其它
 *   工具（包括未知 shell 封装）不参与命令规则，返回 false（fail-closed，交由 LLM 评审）。
 * - 单行命令按 `&&` / `||` / `;` / `|`（POSIX 另含 `|&`）解析成多个 `{ env, argv }`
 *   命令段，同时按 shell 隔离校验重定向（仅剥离无文件写入重定向，写文件与输入重定向
 *   一律拒绝）——**段间 AND、段内 OR**，每段都必须命中至少一条结构体规则。
 *
 * 为什么从评审请求里认，而不是从 `tools/pre-execute` 里认：白名单只需要短路
 * **LLM 评审本身**，不需要也不应该短路整条 pre-execute 链。auto review 决定
 * 何时发起评审（Auto 模式、非 run_code 外层、PTC 内部调用），我们只在它的
 * 请求到达 LLM 前看一眼，命中就合成一个 allow 结果。
 *
 * 评审请求的消息格式（见 dsh-experimental-auto-review 的 `reviewMessages`）：
 * 每条历史是一个 JSON 文本的 user 消息，**最后一条是待审调用**，形如
 * `{"kind":"tool-call","role":"fact","mode":"native","name":"pwsh","arguments":"{...}"}`。
 * 该格式是上游实现细节：解析失败一律放弃白名单、退回正常评审（安全方向）。
 */

import { parseCommand, shellKindOf } from './parse.js'
import { matchRule } from './rule.js'
import { matchToolWhitelist } from './tool-whitelist.js'

/** 把 JSON 字符串或对象统一成对象；解析失败返回 undefined。 */
function asRecord(value) {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'object') return Array.isArray(value) ? undefined : value
  if (typeof value !== 'string') return undefined
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 取出一次调用的 shell 命令文本。
 * @param {string} name 工具名。
 * @param {unknown} argumentsValue 工具参数（对象或 JSON 字符串）。
 * @returns {string|undefined} 命令文本；不是 shell 命令时返回 undefined。
 */
export function shellCommandOf(name, argumentsValue) {
  const args = asRecord(argumentsValue)
  if (args !== undefined) {
    // 参数是对象：只认 `command` 字段；空白命令不算命中（避免误放行空操作）。
    return typeof args.command === 'string' && args.command.trim() !== '' ? args.command : undefined
  }
  // 少数工具直接把命令作为裸字符串参数传入（非 JSON 对象时才走这里）。
  if (shellKindOf(name) !== undefined && typeof argumentsValue === 'string' && argumentsValue.trim() !== '') {
    return argumentsValue
  }
  return undefined
}

/**
 * 从评审请求里取出待审调用。
 *
 * 只认上游 `reviewMessages()` 的精确形态：最后一条 user 消息**恰好一个 text 块**，
 * 内容为 `{ kind:'tool-call', role:'fact', mode:'native'|'ptc-inner', name, arguments }`
 * 的 JSON 对象，且 `arguments` 是字符串。任何偏离（多块、非 text 块、错误 role/mode、
 * 缺字段、非字符串名或参数）都返回 undefined —— 宁可放弃白名单，也不从不受支持的
 * 消息形状里推断「待审调用」。这是白名单的 fail-closed 边界。
 *
 * @param {{ messages?: unknown }} options LLM 请求。
 * @returns {{ name: string, arguments: string }|undefined}
 */
export function pendingCallOf(options) {
  const messages = options?.messages
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const last = messages[messages.length - 1]
  if (last === null || typeof last !== 'object' || last.role !== 'user' || !Array.isArray(last.content)) return undefined
  if (last.content.length !== 1) return undefined
  const block = last.content[0]
  if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return undefined
  const entry = asRecord(block.text)
  if (entry === undefined || entry.kind !== 'tool-call' || entry.role !== 'fact') return undefined
  if (entry.mode !== 'native' && entry.mode !== 'ptc-inner') return undefined
  if (typeof entry.name !== 'string' || entry.name === '') return undefined
  if (typeof entry.arguments !== 'string') return undefined
  return { name: entry.name, arguments: entry.arguments }
}

/**
 * 待审调用的命令文本与工具名（不是 shell 命令时 undefined）。
 * @param {{ messages?: unknown }} options LLM 请求。
 * @returns {{ name: string, command: string }|undefined}
 */
export function pendingShellCommandOf(options) {
  const pending = pendingCallOf(options)
  if (pending === undefined) return undefined
  const command = shellCommandOf(pending.name, pending.arguments)
  if (command === undefined) return undefined
  return { name: pending.name, command }
}

/**
 * 待审调用的 shell 命令文本（不是 shell 命令时 undefined）。
 * @param {{ messages?: unknown }} options LLM 请求。
 */
export function pendingCommandOf(options) {
  return pendingShellCommandOf(options)?.command
}

/**
 * 判断一次待审命令是否整体命中白名单。
 *
 * 已知 shell（pwsh/powershell/bash/sh/zsh/shell）先经 `parseCommand` 拆段并过滤
 * 重定向与 env，再按 **段间 AND、段内 OR** 用结构体规则严格子集匹配；不认识的
 * 工具或解析失败一律返回 false（fail-closed，交由 LLM 评审）。
 *
 * @param {ReadonlyArray<object>} rules `compileRule` 产出的已编译规则数组。
 * @param {{ name: string, command: string }} pending 待审调用。
 * @returns {boolean}
 */
export function matchCommand(rules, pending) {
  if (!Array.isArray(rules) || rules.length === 0) return false
  if (pending === null || typeof pending !== 'object') return false
  const { name, command } = pending
  if (typeof command !== 'string' || command === '') return false

  const shellKind = shellKindOf(name)
  if (shellKind === undefined) return false

  const parsed = parseCommand(command, shellKind)
  if (!parsed.ok) return false

  return parsed.commands.every((cmd) => rules.some((rule) => matchRule(rule, cmd, shellKind)))
}

/**
 * 判断 auto review 的待审调用是否整体命中白名单。
 *
 * 顺序：工具名白名单优先（不解析参数）→ shell 命令白名单。两层都为空、评审请求里
 * 取不到待审调用、或任何一层解析失败时返回 false，交回正常评审。
 *
 * @param {{ whitelist?: ReadonlyArray<object>, toolWhitelist?: ReadonlyArray<string> }} target 配置节。
 * @param {{ messages?: unknown }} options LLM 请求。
 * @returns {boolean}
 */
export function matchesWhitelist(target, options) {
  if (target === null || typeof target !== 'object') return false
  const toolNames = Array.isArray(target.toolWhitelist) ? target.toolWhitelist : []
  const rules = Array.isArray(target.whitelist) ? target.whitelist : []
  if (toolNames.length === 0 && rules.length === 0) return false

  const pending = pendingCallOf(options)
  if (pending === undefined) return false

  if (matchToolWhitelist(toolNames, pending.name)) return true
  if (rules.length === 0) return false

  const command = shellCommandOf(pending.name, pending.arguments)
  if (command === undefined) return false
  return matchCommand(rules, { name: pending.name, command })
}
