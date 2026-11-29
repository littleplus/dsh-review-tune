/**
 * 白名单：从 auto review 的评审请求里认出「待审调用」，取出 shell 命令文本，
 * 按子命令逐段匹配用户配置的正则。
 *
 * 匹配语义（2026-11-30 起）：已知 shell 的命令先按 `&&` / `||` / `;` 切分成
 * 子命令（见 `split.js`），**段间 AND、段内 OR**——每段都要被某条规则命中才
 * 短路评审。这样 `cd X && go build ./...` 可以复用两条单命令规则，而
 * `git status && rm -rf ...` 不会因为前缀规则被整体放行。切分器不认识的写法
 * （管道、命令替换、括号块、多行……）直接不命中，失败方向是「多评审」。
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

import { shellKindOf, splitCommand } from './split.js'

/** 以「执行命令」为语义的工具名。其它工具只有参数里带 `command` 字段才算。 */
const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'shell', 'sh', 'zsh'])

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
  if (SHELL_TOOL_NAMES.has(name) && typeof argumentsValue === 'string' && argumentsValue.trim() !== '') {
    return argumentsValue
  }
  return undefined
}

/**
 * 从评审请求里取出待审调用。
 * @param {{ messages?: unknown }} options LLM 请求。
 * @returns {{ name: string, arguments: unknown }|undefined}
 */
export function pendingCallOf(options) {
  const messages = options?.messages
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const last = messages[messages.length - 1]
  if (last === null || typeof last !== 'object' || last.role !== 'user' || !Array.isArray(last.content)) return undefined
  const text = last.content.find((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  if (text === undefined) return undefined
  const entry = asRecord(text.text)
  if (entry === undefined || entry.kind !== 'tool-call') return undefined
  if (typeof entry.name !== 'string' || entry.name === '') return undefined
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
 * 逐条匹配白名单（整串搜索语义，用于不认识 shell 的工具，保持旧行为）。
 * @param {ReadonlyArray<{ source: string, regex: RegExp }>} rules 已编译的规则。
 * @param {string|undefined} command 命令文本。
 * @returns {number} 命中的规则下标；未命中返回 -1。
 */
export function matchWhitelist(rules, command) {
  if (typeof command !== 'string' || command === '' || rules.length === 0) return -1
  for (let index = 0; index < rules.length; index += 1) {
    // 正则按 JS 搜索语义（非整串锚定）；用户要整串匹配就自己写 ^...$。
    if (rules[index].regex.test(command)) return index
  }
  return -1
}

/**
 * 判断一次待审命令是否整体命中白名单。
 *
 * 已知 shell（pwsh/bash/...）按 `&&` / `||` / `;` 切分后逐段匹配：**段间 AND**
 * （每段都要被某条规则命中），**段内 OR**（任一规则命中即可）。这样
 * `cd X && go build ./...` 只要两段各自有规则就能免评审，而
 * `git status && rm -rf ...` 不会因为前缀规则被整体放行。
 *
 * 切分不可用（管道、命令替换、括号块、多行……）时不命中——失败方向是「多评审」。
 * 不认识的工具退回旧的整串匹配，保持第三方工具（如 MCP 的 shell 封装）行为不变。
 *
 * @param {ReadonlyArray<{ source: string, regex: RegExp }>} rules 已编译的规则。
 * @param {{ name: string, command: string }} pending 待审调用。
 * @returns {boolean}
 */
export function matchCommand(rules, pending) {
  if (rules.length === 0) return false
  const { name, command } = pending
  if (typeof command !== 'string' || command === '') return false

  const shellKind = shellKindOf(name)
  if (shellKind === undefined) return matchWhitelist(rules, command) >= 0

  const split = splitCommand(command, shellKind)
  if (!split.ok) return false
  return split.segments.every((segment) => rules.some((rule) => rule.regex.test(segment)))
}

