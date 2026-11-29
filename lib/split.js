/**
 * 保守的 shell 命令切分：只把「单行 + `&&` / `||` / `;`」拆成子命令，供白名单
 * 做「每段都要命中」的 AND 判定。
 *
 * 为什么只做这个子集：白名单是显式放宽（命中即跳过 LLM 评审），切分器每多认一种
 * 语法就多一份误判面。凡是无法确定语义的写法——管道、命令替换、子 shell、括号与
 * 花括号块、多行、here-string、`--%`——一律返回 `ok: false`，由调用方退回正常
 * 评审。失败方向始终是「多评审」，不是「多放行」。
 *
 * 语法按工具名区分：pwsh 的反引号是转义符、`\` 是普通字符；bash 的反引号是命令
 * 替换、`\` 是转义符。两者混用会把引号边界读错，所以必须分开。
 */

/** POSIX 系 shell：bash / sh / zsh / 通用 shell。 */
const POSIX_TOOLS = new Set(['bash', 'sh', 'zsh', 'shell'])

/** PowerShell 系：pwsh 工具，以及个别宿主把它叫 powershell 的情况。 */
const POWER_SHELL_TOOLS = new Set(['pwsh', 'powershell'])

/** 注释起始判定：`#` 只有出现在 token 开头才是注释（两种 shell 语义一致）。 */
const TOKEN_START_BEFORE_HASH = /[\s;|&([{]/

/**
 * 工具名 → 切分用的语法种类；不认识的工具返回 undefined（调用方退回整串匹配）。
 * @param {string} name 工具名。
 * @returns {'posix'|'powershell'|undefined}
 */
export function shellKindOf(name) {
  if (typeof name !== 'string') return undefined
  if (POSIX_TOOLS.has(name)) return 'posix'
  if (POWER_SHELL_TOOLS.has(name)) return 'powershell'
  return undefined
}

/**
 * 把一条单行命令拆成子命令。
 *
 * 返回 `segments` 时，调用方应要求每个子命令都命中白名单（段间 AND）；返回
 * `ok: false` 时表示这条命令不在可分析范围内，白名单必须放弃。
 *
 * @param {string} command 原始命令文本。
 * @param {'posix'|'powershell'} shellKind 语法种类。
 * @returns {{ ok: true, segments: string[] } | { ok: false, reason: string }}
 */
export function splitCommand(command, shellKind) {
  if (typeof command !== 'string') return { ok: false, reason: 'not-a-string' }
  if (shellKind !== 'posix' && shellKind !== 'powershell') return { ok: false, reason: 'unknown-shell' }

  // 行尾换行不算多行；中间出现换行就放弃切分（多行脚本不分析）。
  let text = command.replace(/[\r\n]+$/, '').trim()
  if (text === '') return { ok: false, reason: 'empty' }
  if (/[\r\n]/.test(text)) return { ok: false, reason: 'multiline' }

  const posix = shellKind === 'posix'
  /** @type {string[]} */
  const segments = []
  let start = 0
  let quote = '' // '' | "'" | '"'
  let i = 0

  /** 把 [start, end) 记为一段，并把起点移到分隔符之后；空段丢弃。 */
  const pushSegment = (end, width) => {
    const segment = text.slice(start, end).trim()
    if (segment !== '') segments.push(segment)
    start = end + width
  }

  while (i < text.length) {
    const ch = text[i]

    // 单引号：内部一律字面量，两种 shell 都不会执行任何东西。
    if (quote === "'") {
      if (ch === "'") {
        // PowerShell 用 '' 表示一个字面量单引号；bash 里按转义处理也不会拆错边界。
        if (!posix && text[i + 1] === "'") {
          i += 2
          continue
        }
        quote = ''
      }
      i += 1
      continue
    }

    // 双引号：两种 shell 都会在内部执行命令替换，遇到就放弃。
    if (quote === '"') {
      if (posix && ch === '\\') {
        if (i + 1 >= text.length) return { ok: false, reason: 'dangling-escape' }
        i += 2
        continue
      }
      if (!posix && ch === '`') {
        if (i + 1 >= text.length) return { ok: false, reason: 'dangling-escape' }
        i += 2
        continue
      }
      if (ch === '$' && text[i + 1] === '(') return { ok: false, reason: 'substitution' }
      if (posix && ch === '`') return { ok: false, reason: 'substitution' }
      if (ch === '"') quote = ''
      i += 1
      continue
    }

    // ── 引号外 ──
    if (ch === "'" || ch === '"') {
      quote = ch
      i += 1
      continue
    }
    if (posix && ch === '\\') {
      if (i + 1 >= text.length) return { ok: false, reason: 'dangling-escape' }
      i += 2
      continue
    }
    // PowerShell 的反引号是转义符，不是命令替换。
    if (!posix && ch === '`') {
      if (i + 1 >= text.length) return { ok: false, reason: 'dangling-escape' }
      i += 2
      continue
    }
    // POSIX 的反引号是命令替换，内部命令同样会执行。
    if (posix && ch === '`') return { ok: false, reason: 'substitution' }
    if (ch === '$' && text[i + 1] === '(') return { ok: false, reason: 'substitution' }
    // here-string 必须跨行，单行里出现即视为非法输入，不做分析。
    if (!posix && ch === '@' && (text[i + 1] === '"' || text[i + 1] === "'")) {
      return { ok: false, reason: 'here-string' }
    }
    // PowerShell 的停止解析标记：其后全部是字面量参数，不能再按分隔符切。
    if (!posix && text.startsWith('--%', i)) return { ok: false, reason: 'stop-parsing' }
    // 括号 / 花括号 / 方括号：子 shell、脚本块、类型字面量、数组……都不分析。
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      return { ok: false, reason: 'block' }
    }
    if (ch === '|') {
      if (text[i + 1] === '|') {
        pushSegment(i, 2)
        i += 2
        continue
      }
      return { ok: false, reason: 'pipeline' }
    }
    if (ch === '&') {
      if (text[i + 1] === '&') {
        pushSegment(i, 2)
        i += 2
        continue
      }
      // `2>&1` / `>&2` 这类重定向里的 & 不是分隔符。
      if (text[i - 1] === '>') {
        i += 1
        continue
      }
      return { ok: false, reason: 'background' }
    }
    if (ch === ';') {
      pushSegment(i, 1)
      i += 1
      continue
    }
    // 注释：剩下的内容不执行，直接截断。
    if (ch === '#' && (i === 0 || TOKEN_START_BEFORE_HASH.test(text[i - 1]))) {
      text = text.slice(0, i)
      break
    }
    i += 1
  }

  if (quote !== '') return { ok: false, reason: 'unclosed-quote' }

  const tail = text.slice(start).trim()
  if (tail !== '') segments.push(tail)

  if (segments.length === 0) return { ok: false, reason: 'empty' }
  return { ok: true, segments }
}
