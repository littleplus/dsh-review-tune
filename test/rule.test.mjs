import test from 'node:test'
import assert from 'node:assert/strict'

import { compilePattern, matchPattern, compileRule, matchRule } from '../lib/rule.js'

const POSIX = 'posix'
const PS = 'powershell'

/** 编译 Pattern，失败时把错误信息带进断言。 */
function patternOf(input, label) {
  const result = compilePattern(input, label)
  assert.equal(result.ok, true, result.message)
  return result.pattern
}

/** 编译规则，失败时把错误信息带进断言。 */
function ruleOf(input, label) {
  const result = compileRule(input, label)
  assert.equal(result.ok, true, result.message)
  return result.rule
}

/** 拼一个命令段。 */
function cmd(argv, env) {
  return { env: env ?? {}, argv }
}

// ────────────────────────────── compilePattern ──────────────────────────────

test('普通字符串是精确字面量，正则元字符不生效', () => {
  const linux = patternOf('linux')
  assert.equal(linux.match('linux'), true)
  assert.equal(linux.match('Linux'), false)
  assert.equal(linux.match('linux2'), false)
  assert.equal(linux.match(' linux'), false)

  const dots = patternOf('./...')
  assert.equal(dots.match('./...'), true)
  assert.equal(dots.match('./abc'), false)
  assert.equal(dots.match('...'), false)

  const aDotB = patternOf('a.b')
  assert.equal(aDotB.match('a.b'), true)
  assert.equal(aDotB.match('axb'), false)

  const anchorLike = patternOf('^x$')
  assert.equal(anchorLike.match('^x$'), true)
  assert.equal(anchorLike.match('x'), false)

  const quantifierLike = patternOf('12+3*')
  assert.equal(quantifierLike.match('12+3*'), true)
  assert.equal(quantifierLike.match('12*'), false)
})

test('空字符串是合法字面量（只匹配空串）', () => {
  const empty = patternOf('')
  assert.equal(empty.match(''), true)
  assert.equal(empty.match('x'), false)
  assert.equal(empty.raw, '')
})

test('/body/ 编译为全串锚定正则', () => {
  const digits = patternOf('/^\\d+$/')
  assert.equal(digits.match('123'), true)
  assert.equal(digits.match('123a'), false)
  assert.equal(digits.match('a123'), false)
  assert.equal(digits.match('12 3'), false)

  // 未写 ^$ 也必须全串锚定：'/test/' 不能放行 'test-evil'。
  const testOnly = patternOf('/test/')
  assert.equal(testOnly.match('test'), true)
  assert.equal(testOnly.match('test-evil'), false)
  assert.equal(testOnly.match('pretest'), false)
  assert.equal(testOnly.match('Test'), false)

  // body 里可以出现 `/`（以最后一个 `/` 为分隔）。
  const slashy = patternOf('/a/b/')
  assert.equal(slashy.match('a/b'), true)
  assert.equal(slashy.match('ab'), false)
  assert.equal(slashy.match('/a/b/'), false)

  // 正则的 `.` 仍按正则语义（与字面量写法形成对照）。
  const anyChar = patternOf('/a.b/')
  assert.equal(anyChar.match('axb'), true)
  assert.equal(anyChar.match('a.b'), true)
  assert.equal(anyChar.match('a/b'), true)
})

test('/body/i 带大小写不敏感标志，仍然全串锚定', () => {
  const testInsensitive = patternOf('/^test$/i')
  assert.equal(testInsensitive.match('test'), true)
  assert.equal(testInsensitive.match('TEST'), true)
  assert.equal(testInsensitive.match('TeSt'), true)
  assert.equal(testInsensitive.match('test2'), false)

  const fooInsensitive = patternOf('/foo/i')
  assert.equal(fooInsensitive.match('FOO'), true)
  assert.equal(fooInsensitive.match('foo'), true)
  assert.equal(fooInsensitive.match('FOObar'), false)
})

test('空正则体（// 与 //i）报配置错误', () => {
  const bare = compilePattern('//')
  assert.equal(bare.ok, false)
  assert.match(bare.message, /正则体不能为空/)

  const insensitive = compilePattern('//i')
  assert.equal(insensitive.ok, false)
  assert.match(insensitive.message, /正则体不能为空/)

  const labelled = compilePattern('//', 'rule.env.MODE')
  assert.equal(labelled.ok, false)
  assert.match(labelled.message, /^rule\.env\.MODE/)
})

test('无法编译的正则报配置错误', () => {
  const unclosed = compilePattern('/([/')
  assert.equal(unclosed.ok, false)
  assert.match(unclosed.message, /正则无法编译/)

  const trailingEscape = compilePattern('/a\\/')
  assert.equal(trailingEscape.ok, false)
  assert.match(trailingEscape.message, /正则无法编译/)

  const badRange = compilePattern('/[z-a]/')
  assert.equal(badRange.ok, false)
  assert.match(badRange.message, /正则无法编译/)
})

test('路径形态的字符串保持字面量，不被误判成正则', () => {
  // 末尾是 `null` / `go` / `g`，都不满足「以 / 或 /i 结尾」，按字面量处理。
  const devNull = patternOf('/dev/null')
  assert.equal(devNull.match('/dev/null'), true)
  assert.equal(devNull.match('dev/null'), false)
  assert.equal(devNull.match('/dev/null2'), false)

  const goBin = patternOf('/usr/bin/go')
  assert.equal(goBin.match('/usr/bin/go'), true)
  assert.equal(goBin.match('/usr/bin/gO'), false)

  // `/usr/local/g` 与 `/foo/g` 都不能被当成「非法 g 标志」而误报。
  const pathG = patternOf('/usr/local/g')
  assert.equal(pathG.match('/usr/local/g'), true)

  const fooG = patternOf('/foo/g')
  assert.equal(fooG.match('/foo/g'), true)
  assert.equal(fooG.match('foo'), false)

  // 末尾 /i 才算正则：`/dev/null/i` 是 body `dev/null` + i 标志。
  const devNullI = patternOf('/dev/null/i')
  assert.equal(devNullI.match('dev/null'), true)
  assert.equal(devNullI.match('DEV/NULL'), true)
  assert.equal(devNullI.match('/dev/null'), false)
})

test('恰好以 / 或 /i 结尾的字面量需改写成正则转义（spec 4.1）', () => {
  // '/tmp/' 被解析成正则 body `tmp`，只匹配 `tmp`；要匹配字面量 '/tmp/' 得写 '/\\/tmp\\//'。
  const tmpSlash = patternOf('/tmp/')
  assert.equal(tmpSlash.match('tmp'), true)
  assert.equal(tmpSlash.match('/tmp/'), false)

  const tmpEscaped = patternOf('/^\\/tmp\\/$/')
  assert.equal(tmpEscaped.match('/tmp/'), true)
  assert.equal(tmpEscaped.match('tmp'), false)
})

test('非空字符串数组是多模式 OR', () => {
  const osPattern = patternOf(['linux', '/^darwin$/'])
  assert.equal(osPattern.match('linux'), true)
  assert.equal(osPattern.match('darwin'), true)
  assert.equal(osPattern.match('Darwin'), false)
  assert.equal(osPattern.match('linux2'), false)
  assert.equal(osPattern.match('win32'), false)
  assert.deepEqual(osPattern.raw, ['linux', '/^darwin$/'])
  assert.equal(Object.isFrozen(osPattern.raw), true)

  const oneOfSet = patternOf(['v1', 'v2', 'v3'])
  assert.equal(oneOfSet.match('v2'), true)
  assert.equal(oneOfSet.match('v4'), false)
  assert.equal(oneOfSet.match('V2'), false)
})

test('非法 Pattern 输入被拒绝', () => {
  for (const bad of [123, null, undefined, true, {}]) {
    const result = compilePattern(bad)
    assert.equal(result.ok, false)
    assert.match(result.message, /必须是字符串或非空字符串数组/)
  }

  const emptyArray = compilePattern([])
  assert.equal(emptyArray.ok, false)
  assert.match(emptyArray.message, /不能是空数组/)

  const mixedArray = compilePattern(['a', 2])
  assert.equal(mixedArray.ok, false)
  assert.match(mixedArray.message, /\[1\] 必须是字符串/)

  const badInner = compilePattern(['a', '//'])
  assert.equal(badInner.ok, false)
  assert.match(badInner.message, /pattern\[1\]/)
})

test('编译后的 Pattern 是不可变对象', () => {
  const pattern = patternOf('x')
  assert.equal(Object.isFrozen(pattern), true)
  assert.equal(pattern.raw, 'x')
  // 正则无 g 标志，重复 match 不受 lastIndex 影响。
  const digits = patternOf('/^\\d+$/')
  assert.equal(digits.match('1'), true)
  assert.equal(digits.match('1'), true)
})

test('matchPattern 要求字符串值，非法输入一律 false', () => {
  const pattern = patternOf('x')
  assert.equal(matchPattern(pattern), false)
  assert.equal(matchPattern(null, 'x'), false)
  assert.equal(matchPattern({}, 'x'), false)
  assert.equal(matchPattern(pattern, 'X'), false)
  assert.equal(matchPattern(patternOf('/^x$/i'), 'X'), true)
})

// ─────────────────────────────── compileRule ───────────────────────────────

test('最小规则只保留 cmd，可选字段一律省略', () => {
  const rule = ruleOf({ cmd: 'git' })
  assert.deepEqual(rule.cmd, ['git'])
  assert.deepEqual(rule.sub, [])
  assert.equal(rule.shell, undefined)
  assert.equal(rule.env, undefined)
  assert.equal(rule.flags, undefined)
  assert.equal(rule.args, undefined)
  assert.deepEqual(rule.raw, { cmd: 'git' })
  assert.equal(Object.isFrozen(rule), true)
  assert.equal(Object.isFrozen(rule.raw), true)
  assert.equal(Object.isFrozen(rule.cmd), true)
  assert.deepEqual(JSON.parse(JSON.stringify(rule.raw)), rule.raw)
})

test('完整规则归一化，raw 保留原值形态可回写 YAML', () => {
  const input = {
    cmd: [' go ', 'gotip'],
    sub: 'test',
    shell: 'posix',
    env: { CGO_ENABLED: ['0', '1'], GOOS: 'linux' },
    flags: {
      '-v': true,
      '-count': '/^\\d+$/',
      '-run': ['a', 'b'],
      '--porcelain': [true, 'v1', 'v2'],
      '--': true,
    },
    args: { min: 1, max: 2, allow: ['./...', '/^\\.\\/[A-Za-z0-9_./-]+$/'] },
  }
  const rule = ruleOf(input)
  assert.deepEqual(rule.cmd, ['go', 'gotip'])
  assert.deepEqual(rule.sub, ['test'])
  assert.equal(rule.shell, 'posix')
  assert.equal(rule.env.CGO_ENABLED.match('1'), true)
  assert.equal(rule.env.CGO_ENABLED.match('2'), false)
  assert.equal(rule.env.GOOS.match('linux'), true)
  assert.equal(rule.env.GOOS.match('windows'), false)
  assert.equal(rule.flags['-v'].mode, 'bool')
  assert.equal(rule.flags['-count'].mode, 'value')
  assert.equal(rule.flags['-count'].pattern.match('3'), true)
  assert.equal(rule.flags['-run'].mode, 'value')
  assert.equal(rule.flags['--porcelain'].mode, 'bool-or-value')
  assert.equal(rule.flags['--porcelain'].pattern.match('v2'), true)
  assert.equal(rule.flags['--'].mode, 'bool')
  assert.equal(rule.args.min, 1)
  assert.equal(rule.args.max, 2)
  assert.equal(rule.args.allow.match('./pkg/x'), true)
  assert.equal(rule.args.allow.match('pkg/x'), false)

  assert.deepEqual(rule.raw, {
    cmd: ['go', 'gotip'],
    sub: 'test',
    shell: 'posix',
    env: { CGO_ENABLED: ['0', '1'], GOOS: 'linux' },
    flags: {
      '-v': true,
      '-count': '/^\\d+$/',
      '-run': ['a', 'b'],
      '--porcelain': [true, 'v1', 'v2'],
      '--': true,
    },
    args: { min: 1, max: 2, allow: ['./...', '/^\\.\\/[A-Za-z0-9_./-]+$/'] },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(rule.raw)), rule.raw)
})

test('非对象规则（含旧版纯正则字符串）显式报错', () => {
  for (const bad of ['^git status\\b', null, [], 42, true]) {
    const result = compileRule(bad)
    assert.equal(result.ok, false)
    assert.match(result.message, /必须是结构体规则对象/)
    assert.match(result.message, /不再兼容纯正则字符串/)
  }
  const labelled = compileRule('^ls\\b', 'whitelist[2]')
  assert.equal(labelled.ok, false)
  assert.match(labelled.message, /^whitelist\[2\]/)
})

test('未知顶层字段报错', () => {
  const unknown = compileRule({ cmd: 'git', regex: '^git' })
  assert.equal(unknown.ok, false)
  assert.match(unknown.message, /未知字段 regex/)

  const wrongCase = compileRule({ cmd: 'git', Cmd: 'git' })
  assert.equal(wrongCase.ok, false)
  assert.match(wrongCase.message, /未知字段 Cmd/)
})

test('cmd 校验：必填、非空、无空白、禁止正则', () => {
  for (const bad of [{}, { cmd: null }, { cmd: undefined }]) {
    const result = compileRule(bad)
    assert.equal(result.ok, false)
    assert.match(result.message, /cmd 必填/)
  }

  for (const value of ['', '   ']) {
    const result = compileRule({ cmd: value })
    assert.equal(result.ok, false)
    assert.match(result.message, /cmd 不能为空/)
  }

  const emptyArray = compileRule({ cmd: [] })
  assert.equal(emptyArray.ok, false)
  assert.match(emptyArray.message, /不能是空数组/)

  const blankEntry = compileRule({ cmd: ['git', ' '] })
  assert.equal(blankEntry.ok, false)
  assert.match(blankEntry.message, /cmd\[1\] 不能为空/)

  const spaced = compileRule({ cmd: 'git status' })
  assert.equal(spaced.ok, false)
  assert.match(spaced.message, /主命令不能含空白，请将子命令写到 sub 字段/)

  const regexCmd = compileRule({ cmd: '/git/' })
  assert.equal(regexCmd.ok, false)
  assert.match(regexCmd.message, /不能是 \/ 包裹的正则/)

  const nonString = compileRule({ cmd: ['go', 1] })
  assert.equal(nonString.ok, false)
  assert.match(nonString.message, /cmd\[1\] 必须是字符串/)

  const notList = compileRule({ cmd: 123 })
  assert.equal(notList.ok, false)
  assert.match(notList.message, /必须是字符串或非空字符串数组/)

  // 绝对路径命令是合法字面量（末尾不是 `/` 或 `/i`）。
  const absolute = ruleOf({ cmd: '/usr/bin/git' })
  assert.deepEqual(absolute.cmd, ['/usr/bin/git'])
  assert.deepEqual(absolute.raw, { cmd: '/usr/bin/git' })
})

test('sub 校验：可选、精确字面量、按顺序保留', () => {
  const single = ruleOf({ cmd: 'git', sub: 'status' })
  assert.deepEqual(single.sub, ['status'])
  assert.deepEqual(single.raw, { cmd: 'git', sub: 'status' })

  const multi = ruleOf({ cmd: 'git', sub: ['remote', 'add'] })
  assert.deepEqual(multi.sub, ['remote', 'add'])
  assert.equal(Object.isFrozen(multi.sub), true)

  const blank = ruleOf({ cmd: 'git', sub: null })
  assert.deepEqual(blank.sub, [])
  assert.deepEqual(blank.raw, { cmd: 'git' })

  const emptyArray = compileRule({ cmd: 'git', sub: [] })
  assert.equal(emptyArray.ok, false)
  assert.match(emptyArray.message, /不能是空数组/)

  const spaced = compileRule({ cmd: 'git', sub: 're mote' })
  assert.equal(spaced.ok, false)
  assert.match(spaced.message, /子命令不能含空白/)

  const regexSub = compileRule({ cmd: 'git', sub: '/stat.+/' })
  assert.equal(regexSub.ok, false)
  assert.match(regexSub.message, /不能是 \/ 包裹的正则/)

  const notString = compileRule({ cmd: 'git', sub: 5 })
  assert.equal(notString.ok, false)
  assert.match(notString.message, /必须是字符串或非空字符串数组/)
})

test('shell 只允许 posix / powershell', () => {
  assert.equal(ruleOf({ cmd: 'ls', shell: 'posix' }).shell, 'posix')
  assert.equal(ruleOf({ cmd: 'ls', shell: 'powershell' }).shell, 'powershell')
  assert.equal(ruleOf({ cmd: 'ls', shell: null }).shell, undefined)
  assert.deepEqual(ruleOf({ cmd: 'ls', shell: null }).raw, { cmd: 'ls' })

  for (const bad of ['bash', 'pwsh', 'POSIX', 1, true]) {
    const result = compileRule({ cmd: 'ls', shell: bad })
    assert.equal(result.ok, false)
    assert.match(result.message, /shell 只能是 'posix' 或 'powershell'/)
  }
})

test('env 校验：合法变量名 + Pattern 值', () => {
  const rule = ruleOf({ cmd: 'go', env: { CGO_ENABLED: ['0', '1'], GOOS: '/^(linux|windows)$/' } })
  assert.equal(rule.env.CGO_ENABLED.match('0'), true)
  assert.equal(rule.env.CGO_ENABLED.match('2'), false)
  assert.equal(rule.env.GOOS.match('linux'), true)
  assert.equal(rule.env.GOOS.match('darwin'), false)
  assert.deepEqual(rule.raw.env, { CGO_ENABLED: ['0', '1'], GOOS: '/^(linux|windows)$/' })
  assert.equal(Object.isFrozen(rule.env), true)
  assert.equal(Object.isFrozen(rule.raw.env), true)

  const empty = ruleOf({ cmd: 'go', env: {} })
  assert.deepEqual(empty.env, {})
  assert.deepEqual(empty.raw, { cmd: 'go', env: {} })

  assert.equal(ruleOf({ cmd: 'go', env: null }).env, undefined)

  for (const key of ['1ABC', 'A-B', 'A B', 'A=B', '']) {
    const result = compileRule({ cmd: 'go', env: { [key]: '1' } })
    assert.equal(result.ok, false)
    assert.match(result.message, /不是合法环境变量名/)
  }

  const badValue = compileRule({ cmd: 'go', env: { FOO: 123 } })
  assert.equal(badValue.ok, false)
  assert.match(badValue.message, /必须是字符串或非空字符串数组/)

  const emptyArray = compileRule({ cmd: 'go', env: { FOO: [] } })
  assert.equal(emptyArray.ok, false)
  assert.match(emptyArray.message, /不能是空数组/)

  const notObject = compileRule({ cmd: 'go', env: 'FOO=1' })
  assert.equal(notObject.ok, false)
  assert.match(notObject.message, /env 必须是对象/)
})

test('flags：布尔开关 / 必带值 / 可选值三种模式', () => {
  const rule = ruleOf({
    cmd: 'git',
    flags: { '-v': true, '--short': true, '-count': '/^\\d+$/', '-run': ['a', 'b'], '--porcelain': [true, 'v1', 'v2'] },
  })
  assert.equal(rule.flags['-v'].mode, 'bool')
  assert.equal(rule.flags['--short'].mode, 'bool')
  assert.equal(rule.flags['-count'].mode, 'value')
  assert.equal(rule.flags['-count'].pattern.match('12'), true)
  assert.equal(rule.flags['-count'].pattern.match('x'), false)
  assert.equal(rule.flags['-run'].mode, 'value')
  assert.equal(rule.flags['-run'].pattern.match('b'), true)
  assert.equal(rule.flags['--porcelain'].mode, 'bool-or-value')
  assert.equal(rule.flags['--porcelain'].pattern.match('v1'), true)
  assert.equal(rule.flags['--porcelain'].pattern.match('v3'), false)
  assert.deepEqual(rule.raw.flags, {
    '-v': true,
    '--short': true,
    '-count': '/^\\d+$/',
    '-run': ['a', 'b'],
    '--porcelain': [true, 'v1', 'v2'],
  })

  assert.equal(ruleOf({ cmd: 'git', flags: null }).flags, undefined)
  assert.deepEqual(ruleOf({ cmd: 'git', flags: {} }).raw, { cmd: 'git', flags: {} })
})

test('flags 键校验：以 - 开头、长度 >= 2、不含空白 = :', () => {
  const noDash = compileRule({ cmd: 'git', flags: { v: true } })
  assert.equal(noDash.ok, false)
  assert.match(noDash.message, /必须以 - 开头/)

  const tooShort = compileRule({ cmd: 'git', flags: { '-': true } })
  assert.equal(tooShort.ok, false)
  assert.match(tooShort.message, /长度至少为 2/)

  const spaced = compileRule({ cmd: 'git', flags: { '-a b': true } })
  assert.equal(spaced.ok, false)
  assert.match(spaced.message, /不能含空白、= 或 :/)

  const withEq = compileRule({ cmd: 'git', flags: { '-a=b': true } })
  assert.equal(withEq.ok, false)
  assert.match(withEq.message, /不能含空白、= 或 :/)

  const withColon = compileRule({ cmd: 'git', flags: { '-a:b': true } })
  assert.equal(withColon.ok, false)
  assert.match(withColon.message, /不能含空白、= 或 :/)

  const notObject = compileRule({ cmd: 'git', flags: '-' })
  assert.equal(notObject.ok, false)
  assert.match(notObject.message, /flags 必须是对象/)
})

test("flags 的 '--' 只能是 true（声明允许选项终结符）", () => {
  const declared = ruleOf({ cmd: 'git', flags: { '--': true } })
  assert.equal(declared.flags['--'].mode, 'bool')
  assert.deepEqual(declared.raw.flags, { '--': true })

  for (const bad of ['x', false, [true], ['a'], { a: 1 }]) {
    const result = compileRule({ cmd: 'git', flags: { '--': bad } })
    assert.equal(result.ok, false)
    assert.match(result.message, /'--' 只能是 true/)
  }
})

test('flags 值校验：空数组 / 纯 true 数组 / 混入非字符串 / false 全部拒绝', () => {
  const empty = compileRule({ cmd: 'git', flags: { '-x': [] } })
  assert.equal(empty.ok, false)
  assert.match(empty.message, /不能是空数组/)

  const onlyTrue = compileRule({ cmd: 'git', flags: { '-x': [true] } })
  assert.equal(onlyTrue.ok, false)
  assert.match(onlyTrue.message, /至少一个字符串 Pattern/)

  const mixed = compileRule({ cmd: 'git', flags: { '-x': [true, 1] } })
  assert.equal(mixed.ok, false)
  assert.match(mixed.message, /只能是字符串或 true/)

  const noTrue = compileRule({ cmd: 'git', flags: { '-x': [1, 2] } })
  assert.equal(noTrue.ok, false)
  assert.match(noTrue.message, /必须包含 true 与至少一个字符串 Pattern/)

  for (const bad of [false, null, 42, {}]) {
    const result = compileRule({ cmd: 'git', flags: { '-x': bad } })
    assert.equal(result.ok, false)
    assert.match(result.message, /只能是 true、Pattern/)
  }

  // 可选值数组里的非法正则同样报错。
  const badRegex = compileRule({ cmd: 'git', flags: { '-x': [true, '//'] } })
  assert.equal(badRegex.ok, false)
  assert.match(badRegex.message, /正则体不能为空/)
})

test('args 校验：仅 min / max / allow，allow 必填，min <= max', () => {
  const minimal = ruleOf({ cmd: 'cd', args: { allow: '/^[^;&|<>]+$/' } })
  assert.equal(minimal.args.min, 0)
  assert.equal(minimal.args.max, undefined)
  assert.equal(minimal.args.allow.match('src'), true)
  assert.equal(minimal.args.allow.match('a;b'), false)
  assert.deepEqual(minimal.raw.args, { allow: '/^[^;&|<>]+$/' })

  const bounded = ruleOf({ cmd: 'cd', args: { min: 1, max: 1, allow: './x' } })
  assert.equal(bounded.args.min, 1)
  assert.equal(bounded.args.max, 1)
  assert.deepEqual(bounded.raw.args, { min: 1, max: 1, allow: './x' })

  const maxOnly = ruleOf({ cmd: 'ls', args: { max: 3, allow: '/^[a-z]+$/' } })
  assert.equal(maxOnly.args.min, 0)
  assert.equal(maxOnly.args.max, 3)
  assert.deepEqual(maxOnly.raw.args, { max: 3, allow: '/^[a-z]+$/' })

  const nullMin = ruleOf({ cmd: 'ls', args: { min: null, max: null, allow: 'a' } })
  assert.equal(nullMin.args.min, 0)
  assert.deepEqual(nullMin.raw.args, { allow: 'a' })

  assert.equal(ruleOf({ cmd: 'ls', args: null }).args, undefined)
  assert.deepEqual(ruleOf({ cmd: 'ls', args: null }).raw, { cmd: 'ls' })

  const reversed = compileRule({ cmd: 'cd', args: { min: 2, max: 1, allow: 'a' } })
  assert.equal(reversed.ok, false)
  assert.match(reversed.message, /不能小于 min/)

  for (const badCount of [-1, 1.5, NaN, Infinity, '1']) {
    const result = compileRule({ cmd: 'cd', args: { min: badCount, allow: 'a' } })
    assert.equal(result.ok, false)
    assert.match(result.message, /非负安全整数/)
  }

  const unknownKey = compileRule({ cmd: 'cd', args: { extra: 1, allow: 'a' } })
  assert.equal(unknownKey.ok, false)
  assert.match(unknownKey.message, /args 含未知字段 extra/)

  for (const badArgs of [{}, { min: 1, max: 1 }, { allow: null }]) {
    const result = compileRule({ cmd: 'cd', args: badArgs })
    assert.equal(result.ok, false)
    assert.match(result.message, /args\.allow 必填/)
  }

  const badAllow = compileRule({ cmd: 'cd', args: { allow: 3 } })
  assert.equal(badAllow.ok, false)
  assert.match(badAllow.message, /必须是字符串或非空字符串数组/)

  const notObject = compileRule({ cmd: 'cd', args: 'x' })
  assert.equal(notObject.ok, false)
  assert.match(notObject.message, /args 必须是对象/)
})

test('错误信息带调用方给的 label 前缀', () => {
  const result = compileRule({ cmd: 'git status' }, 'whitelist[2]')
  assert.equal(result.ok, false)
  assert.match(result.message, /^whitelist\[2\]\.cmd/)
})

// ─────────────────────────────── matchRule ───────────────────────────────

test('基础匹配：cmd / sub / 位置参数严格子集', () => {
  const rule = ruleOf({ cmd: 'git', sub: 'status' })
  assert.equal(matchRule(rule, cmd(['git', 'status']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', 'status', 'x']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', 'status', '-s']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['gitx', 'status']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', 'stat']), POSIX), false)

  const withFlag = ruleOf({ cmd: 'git', sub: 'status', flags: { '-s': true, '--short': true } })
  assert.equal(matchRule(withFlag, cmd(['git', 'status', '-s']), POSIX), true)
  assert.equal(matchRule(withFlag, cmd(['git', '-s', 'status']), POSIX), true)
  assert.equal(matchRule(withFlag, cmd(['git', 'status', '--short', '-s']), POSIX), true)
  assert.equal(matchRule(withFlag, cmd(['git', 'status', '-x']), POSIX), false)
})

test('shell 过滤：规则限定的 shell 不匹配时直接 false', () => {
  const psOnly = ruleOf({
    cmd: 'Select-Object',
    shell: 'powershell',
    flags: { '-First': '/^\\d+$/' },
  })
  assert.equal(matchRule(psOnly, cmd(['Select-Object', '-First:1']), PS), true)
  assert.equal(matchRule(psOnly, cmd(['Select-Object', 'x']), POSIX), false)

  const posixOnly = ruleOf({ cmd: 'ls', shell: 'posix', args: { allow: '/^.+$/' } })
  assert.equal(matchRule(posixOnly, cmd(['ls', 'x']), POSIX), true)
  assert.equal(matchRule(posixOnly, cmd(['ls', 'x']), PS), false)
})

test('大小写语义：PowerShell 的 cmd / sub 大小写不敏感，POSIX 敏感', () => {
  const anyShell = ruleOf({ cmd: 'Select-Object', sub: 'Foo', args: { allow: '/^.+$/' } })
  assert.equal(matchRule(anyShell, cmd(['select-object', 'foo', 'bar']), PS), true)
  assert.equal(matchRule(anyShell, cmd(['select-object', 'foo', 'bar']), POSIX), false)
  assert.equal(matchRule(anyShell, cmd(['Select-Object', 'Foo', 'bar']), POSIX), true)
})

test('env 严格子集：未声明的变量、值不命中、规则未配 env 都拒绝', () => {
  const rule = ruleOf({
    cmd: 'go',
    sub: 'test',
    env: { CGO_ENABLED: ['0', '1'], GOOS: ['linux', 'windows'] },
  })
  assert.equal(matchRule(rule, cmd(['go', 'test']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test'], { CGO_ENABLED: '0' }), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test'], { CGO_ENABLED: '0', GOOS: 'linux' }), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test'], { CGO_ENABLED: '2' }), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test'], { CGO_ENABLED: '0', LD_PRELOAD: '/tmp/x.so' }), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test'], { LD_PRELOAD: '/tmp/x.so' }), POSIX), false)

  const noEnvRule = ruleOf({ cmd: 'ls' })
  assert.equal(matchRule(noEnvRule, cmd(['ls']), POSIX), true)
  assert.equal(matchRule(noEnvRule, cmd(['ls'], { FOO: '1' }), POSIX), false)

  const emptyEnvRule = ruleOf({ cmd: 'ls', env: {} })
  assert.equal(matchRule(emptyEnvRule, cmd(['ls']), POSIX), true)
  assert.equal(matchRule(emptyEnvRule, cmd(['ls'], { FOO: '1' }), POSIX), false)
})

test('env 键名大小写：PowerShell 不敏感，POSIX 敏感；值始终按 Pattern 决定', () => {
  const rule = ruleOf({ cmd: 'go', env: { Path: '/^.*$/', MODE: 'Debug' } })
  assert.equal(matchRule(rule, cmd(['go'], { PATH: 'C:\\' }), PS), true)
  assert.equal(matchRule(rule, cmd(['go'], { PATH: 'C:\\' }), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go'], { path: 'x' }), PS), true)
  assert.equal(matchRule(rule, cmd(['go'], { Path: 'x' }), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go'], { MODE: 'Debug' }), PS), true)
  assert.equal(matchRule(rule, cmd(['go'], { MODE: 'debug' }), PS), false)
})

test('必带值选项：-flag val / -flag=val，缺值或不匹配都拒绝', () => {
  const rule = ruleOf({
    cmd: 'go',
    sub: 'test',
    flags: { '-count': '/^\\d+$/', '-run': ['/Test.*/', '/Bench.*/'] },
    args: { allow: './...' },
  })
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count', '1', './...']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count=1', './...']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', './...', '-count', '2']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count', 'x']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count=']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count=-1']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-run', 'TestFoo', './...']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-run=BenchX', './...']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-run=Other', './...']), POSIX), false)
  // 未知选项绝不回落到 args。
  assert.equal(matchRule(rule, cmd(['go', 'test', '-exec', 'sh', './...']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-exec=sh', './...']), POSIX), false)
})

test('纯布尔开关禁止传值', () => {
  const rule = ruleOf({ cmd: 'go', sub: 'test', flags: { '-v': true, '--verbose': true } })
  assert.equal(matchRule(rule, cmd(['go', 'test', '-v']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-v=1']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '--verbose=true']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-v', '1']), POSIX), false)
})

test('可选值开关：[true, v1, v2] 裸写不吞下一个 token', () => {
  const rule = ruleOf({ cmd: 'git', sub: 'status', flags: { '--porcelain': [true, 'v1', 'v2'] } })
  assert.equal(matchRule(rule, cmd(['git', 'status', '--porcelain']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', 'status', '--porcelain=v1']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', 'status', '--porcelain=v9']), POSIX), false)

  // 裸写不吞下一个 token：'v1' 落进位置参数，由 args 决定是否允许。
  const withArgs = ruleOf({
    cmd: 'git',
    sub: 'status',
    flags: { '--porcelain': [true, 'v1', 'v2'] },
    args: { allow: '/^(v1|v2)$/' },
  })
  assert.equal(matchRule(withArgs, cmd(['git', 'status', '--porcelain', 'v1']), POSIX), true)
  assert.equal(matchRule(withArgs, cmd(['git', 'status', '--porcelain', 'v9']), POSIX), false)

  // 未声明 args 时，裸写后多出的位置参数直接拒绝。
  const noArgs = ruleOf({ cmd: 'git', sub: 'status', flags: { '--porcelain': [true, 'v1'] } })
  assert.equal(matchRule(noArgs, cmd(['git', 'status', '--porcelain', 'v1']), POSIX), false)
})

test('PowerShell 内联 k:v，POSIX 只认 k=v；选项名按 shell 决定大小写', () => {
  const psRule = ruleOf({ cmd: 'Select-Object', shell: 'powershell', flags: { '-First': '/^\\d+$/' } })
  assert.equal(matchRule(psRule, cmd(['Select-Object', '-First', '5']), PS), true)
  assert.equal(matchRule(psRule, cmd(['Select-Object', '-First:5']), PS), true)
  assert.equal(matchRule(psRule, cmd(['Select-Object', '-first:5']), PS), true)
  assert.equal(matchRule(psRule, cmd(['Select-Object', '-First:abc']), PS), false)
  assert.equal(matchRule(psRule, cmd(['Select-Object', '-First:']), PS), false)

  const posixRule = ruleOf({ cmd: 'Select-Object', flags: { '-First': '/^\\d+$/' } })
  assert.equal(matchRule(posixRule, cmd(['Select-Object', '-First=5']), POSIX), true)
  assert.equal(matchRule(posixRule, cmd(['Select-Object', '-First:5']), POSIX), false)
  assert.equal(matchRule(posixRule, cmd(['Select-Object', '-first=5']), POSIX), false)
  // 同一条规则在 PowerShell 下选项名大小写不敏感。
  assert.equal(matchRule(posixRule, cmd(['Select-Object', '-first=5']), PS), true)
})

test('sub 与 flags 可任意交错，位置参数在 sub 之后按序取', () => {
  const rule = ruleOf({
    cmd: 'git',
    sub: ['remote', 'add'],
    flags: { '-v': true },
    args: { allow: '/^.+$/' },
  })
  assert.equal(matchRule(rule, cmd(['git', 'remote', 'add', 'origin']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', '-v', 'remote', 'add', 'origin']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', 'remote', '-v', 'add', 'origin']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', 'remote', 'add', '-v']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', 'remote', 'rm', 'origin']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', 'remote']), POSIX), false)
})

test("'--' 选项终结符：仅当 flags 声明 '--': true 时允许", () => {
  const declared = ruleOf({
    cmd: 'git',
    sub: 'status',
    flags: { '--': true },
    args: { allow: '/^-[a-z]+$/' },
  })
  assert.equal(matchRule(declared, cmd(['git', 'status', '--', '-s']), POSIX), true)
  assert.equal(matchRule(declared, cmd(['git', 'status', '--', '-s', '-v']), POSIX), true)
  assert.equal(matchRule(declared, cmd(['git', 'status', '--', '--weird']), POSIX), false)
  // '--' 之前的未知选项仍被拦截。
  assert.equal(matchRule(declared, cmd(['git', 'status', '-s', '--', '-v']), POSIX), false)

  const undeclared = ruleOf({ cmd: 'git', sub: 'status', args: { allow: '/^-[a-z]+$/' } })
  assert.equal(matchRule(undeclared, cmd(['git', 'status', '--', '-s']), POSIX), false)
})

test("单独的 '-' 是位置参数，-x 仍是未知选项", () => {
  const rule = ruleOf({ cmd: 'cat', args: { allow: '/^-?$/' } })
  assert.equal(matchRule(rule, cmd(['cat', '-']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['cat', '-x']), POSIX), false)

  const noArgs = ruleOf({ cmd: 'cat' })
  assert.equal(matchRule(noArgs, cmd(['cat', '-']), POSIX), false)
})

test('必带值选项会吞掉下一个 token（即使它看起来像选项）', () => {
  const rule = ruleOf({ cmd: 'git', sub: 'status', flags: { '-C': '/^[^;&|<>]+$/' } })
  assert.equal(matchRule(rule, cmd(['git', '-C', '/repo', 'status']), POSIX), true)
  // 'status' 被 -C 当成值消费掉，剩下的位置参数无法满足 sub。
  assert.equal(matchRule(rule, cmd(['git', '-C', 'status']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', '-C', 'a;b', 'status']), POSIX), false)
})

test('重复的布尔开关允许出现多次', () => {
  const rule = ruleOf({ cmd: 'git', sub: 'status', flags: { '-s': true } })
  assert.equal(matchRule(rule, cmd(['git', 'status', '-s', '-s']), POSIX), true)
})

test('args 数量与内容严格子集', () => {
  const cdRule = ruleOf({ cmd: ['cd', 'Set-Location'], args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } })
  assert.equal(matchRule(cdRule, cmd(['cd', 'src']), POSIX), true)
  assert.equal(matchRule(cdRule, cmd(['Set-Location', 'src']), PS), true)
  assert.equal(matchRule(cdRule, cmd(['set-location', 'src']), PS), true)
  assert.equal(matchRule(cdRule, cmd(['set-location', 'src']), POSIX), false)
  assert.equal(matchRule(cdRule, cmd(['cd']), POSIX), false)
  assert.equal(matchRule(cdRule, cmd(['cd', 'a', 'b']), POSIX), false)
  assert.equal(matchRule(cdRule, cmd(['cd', 'a;b']), POSIX), false)

  const lsRule = ruleOf({ cmd: 'ls', args: { allow: '/^[a-z]+$/' } })
  assert.equal(matchRule(lsRule, cmd(['ls']), POSIX), true)
  assert.equal(matchRule(lsRule, cmd(['ls', 'a', 'b', 'c']), POSIX), true)
  assert.equal(matchRule(lsRule, cmd(['ls', 'A']), POSIX), false)

  const maxRule = ruleOf({ cmd: 'ls', args: { max: 1, allow: '/^[a-z]+$/' } })
  assert.equal(matchRule(maxRule, cmd(['ls', 'a']), POSIX), true)
  assert.equal(matchRule(maxRule, cmd(['ls', 'a', 'b']), POSIX), false)

  const minRule = ruleOf({ cmd: 'ls', args: { min: 2, allow: '/^[a-z]+$/' } })
  assert.equal(matchRule(minRule, cmd(['ls', 'a']), POSIX), false)
  assert.equal(matchRule(minRule, cmd(['ls', 'a', 'b']), POSIX), true)
})

test('宽松 args 也不会放过未知选项', () => {
  const rule = ruleOf({ cmd: 'git', args: { allow: '/.*/' } })
  assert.equal(matchRule(rule, cmd(['git', 'anything']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['git', '--exec=sh']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', '-x']), POSIX), false)
})

test('设计文档 §4.2 的 go test 规则端到端命中', () => {
  const rule = ruleOf({
    cmd: 'go',
    sub: 'test',
    env: { CGO_ENABLED: ['0', '1'], GOOS: ['linux', 'windows', 'darwin'] },
    flags: { '-v': true, '-count': '/^\\d+$/', '-run': '/^[A-Za-z0-9_/^$.*+|?()-]+$/' },
    args: { allow: ['./...', '/^\\.\\/[A-Za-z0-9_./-]+$/'] },
  })
  assert.equal(
    matchRule(
      rule,
      cmd(['go', 'test', '-v', '-count=1', '-run=Test.*', './...'], { CGO_ENABLED: '0', GOOS: 'linux' }),
      POSIX,
    ),
    true,
  )
  assert.equal(matchRule(rule, cmd(['go', 'test', '-run', 'TestFoo', './pkg/x'], { CGO_ENABLED: '1' }), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-count', '2', '-run=Bench', './...']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-exec', 'sh', './...']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'build', './...']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', '-run', 'Test;rm', './...']), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', './...'], { GOOS: 'plan9' }), POSIX), false)
  assert.equal(matchRule(rule, cmd(['go', 'test', './internal/../x']), POSIX), true)
  assert.equal(matchRule(rule, cmd(['go', 'test', 'x/./...']), POSIX), false)
})

test('形状不对的入参一律 fail-closed 返回 false', () => {
  const rule = ruleOf({ cmd: 'git', sub: 'status' })
  assert.equal(matchRule(null, cmd(['git', 'status']), POSIX), false)
  assert.equal(matchRule(rule, null, POSIX), false)
  assert.equal(matchRule(rule, { env: {}, argv: [] }, POSIX), false)
  assert.equal(matchRule(rule, { env: {}, argv: 'git status' }, POSIX), false)
  assert.equal(matchRule(rule, cmd(['git', 'status']), 'bash'), false)
  assert.equal(matchRule(rule, cmd(['git', 'status']), undefined), false)
  assert.equal(matchRule(rule, cmd([1, 'status']), POSIX), false)
  // 未限定 shell 的规则在两种 shell 下都适用；限定 posix 的规则在 PowerShell 下被过滤。
  assert.equal(matchRule(rule, cmd(['git', 'status']), 'powershell'), true)
  assert.equal(matchRule(ruleOf({ cmd: 'git', sub: 'status', shell: 'posix' }), cmd(['git', 'status']), PS), false)
})
