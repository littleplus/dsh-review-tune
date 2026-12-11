/**
 * 工具名白名单：只按工具名精确匹配，命中即让 auto review 直接合成 allow。
 *
 * 边界（初版刻意收窄）：
 * - 配置是纯字符串数组，逐项 trim 后**区分大小写**精确比较；
 * - 不支持 `/正则/`、通配符，也不看参数——写进白名单等于放行该工具的所有调用；
 * - 已知 shell 工具（pwsh / powershell / bash / sh / zsh / shell）禁止出现：
 *   shell 命令的安全边界由 `whitelist` 的结构体命令规则负责，按名放行整类 shell
 *   等于绕过命令解析，因此配置归一化与运行时匹配两处都拒绝。
 *
 * 本模块零外部依赖；任何拿不准的输入都返回 false，方向永远是「交回 LLM 评审」。
 */

import { shellKindOf } from './parse.js'

/** 拼错误信息用的类型描述。 */
function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}

/**
 * 校验并归一化工具名数组。
 *
 * 与 `whitelist` 规则的处理保持一致：**逐项报错但保留合法项**，由调用方决定
 * 是否把 errors 暴露给用户（宿主配置记录为配置错误，面板保存直接拒绝）。
 *
 * @param {unknown} input 配置里的原始值（期望字符串数组）。
 * @param {string} label 错误信息里的位置描述。
 * @returns {{ names: ReadonlyArray<string>, errors: string[] }}
 */
export function compileToolWhitelist(input, label = 'toolWhitelist') {
  const names = []
  const errors = []
  if (input === undefined || input === null) return { names: Object.freeze(names), errors }

  if (!Array.isArray(input)) {
    errors.push(`${label} 必须是工具名数组（每项一个精确工具名）`)
    return { names: Object.freeze(names), errors }
  }

  // 去重但不报错：重复项对语义没有影响，静默合并成一条。
  const seen = new Set()
  for (let index = 0; index < input.length; index += 1) {
    const where = `${label}[${index}]`
    const item = input[index]
    if (typeof item !== 'string') {
      errors.push(`${where} 必须是字符串（当前是 ${describeType(item)}）`)
      continue
    }
    const text = item.trim()
    if (text === '') {
      errors.push(`${where} 不能为空`)
      continue
    }
    // 工具名不可能含空白；这通常是把多个工具写进了一行。
    if (/\s/.test(text)) {
      errors.push(`${where} 含空白（${text}），每个工具名单独一行`)
      continue
    }
    // 工具名不会以 `/` 开头；出现即视为误用了命令规则的 /正则/ 写法。
    if (text.startsWith('/')) {
      errors.push(`${where} 只支持精确工具名，不支持 /正则/ 写法（${text}）`)
      continue
    }
    if (shellKindOf(text) !== undefined) {
      errors.push(`${where} 不能是 shell 工具（${text}）：shell 命令请写进 whitelist 命令规则`)
      continue
    }
    if (seen.has(text)) continue
    seen.add(text)
    names.push(text)
  }

  return { names: Object.freeze(names), errors }
}

/**
 * 判断一次调用是否命中工具名白名单。
 *
 * 运行期再拦一次 shell 工具（配置层已经拒绝）：即使调用方绕过 `compileToolWhitelist`
 * 直接构造了含 `pwsh`/`bash` 的列表，也绝不按名放行 shell。
 *
 * @param {ReadonlyArray<string>} names 已归一化的工具名列表。
 * @param {string} toolName 待审调用的工具名。
 * @returns {boolean}
 */
export function matchToolWhitelist(names, toolName) {
  if (!Array.isArray(names) || names.length === 0) return false
  if (typeof toolName !== 'string' || toolName === '') return false
  if (shellKindOf(toolName) !== undefined) return false
  return names.includes(toolName)
}
