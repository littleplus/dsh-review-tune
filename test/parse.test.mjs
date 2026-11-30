/**
 * lib/parse.js 单元测试
 *
 * 覆盖 7 组边界：
 *   1. shellKindOf 归一
 *   2. 单条命令 / 空白 / CRLF / 多行 / 空命令
 *   3. 段分隔符与管道（含空段判定）
 *   4. 引号与转义（POSIX / PowerShell）
 *   5. 重定向白名单矩阵（核心安全边界）
 *   6. env 提取与跨段传播
 *   7. 高危语法拒绝面
 *
 * 运行：node test/parse.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseCommand, shellKindOf } from '../lib/parse.js'

const posix = (command) => parseCommand(command, 'posix')
const pwsh = (command) => parseCommand(command, 'powershell')

/** 断言解析成功，返回命令列表。 */
function parseOk(result) {
  assert.equal(result.ok, true, `期望解析成功：${JSON.stringify(result)}`)
  return result.commands
}

/** 断言解析被拒绝，且 reason 精确匹配。 */
function parseRejected(result, reason) {
  assert.equal(result.ok, false, `期望被拒绝：${JSON.stringify(result)}`)
  assert.equal(result.reason, reason)
}

/** 单条命令时取 argv。 */
function argvOf(result) {
  const commands = parseOk(result)
  assert.equal(commands.length, 1, `期望恰好 1 条命令：${JSON.stringify(commands)}`)
  return commands[0].argv
}

/** 单条命令时取 env。 */
function envOf(result) {
  const commands = parseOk(result)
  assert.equal(commands.length, 1, `期望恰好 1 条命令：${JSON.stringify(commands)}`)
  return commands[0].env
}

/** 取所有段的 argv。 */
function argvsOf(result) {
  return parseOk(result).map((command) => command.argv)
}

// ---------------------------------------------------------------------------
// 1. shellKindOf 映射
// ---------------------------------------------------------------------------

test('shellKindOf：bash/sh/zsh/shell -> posix', () => {
  for (const name of ['bash', 'sh', 'zsh', 'shell']) {
    assert.equal(shellKindOf(name), 'posix', name)
  }
})

test('shellKindOf：pwsh/powershell -> powershell', () => {
  for (const name of ['pwsh', 'powershell']) {
    assert.equal(shellKindOf(name), 'powershell', name)
  }
})

test('shellKindOf：未知工具名与 undefined -> undefined', () => {
  for (const name of ['mcp__shell__run', undefined, null, '', 'cmd', 'BASH', 'PowerShell']) {
    assert.equal(shellKindOf(name), undefined, String(name))
  }
})

// ---------------------------------------------------------------------------
// 2. 基本解析：单条命令 / 空白 / CRLF / 多行 / 空命令
// ---------------------------------------------------------------------------

test('单条命令解析为单个 command', () => {
  assert.deepEqual(parseOk(posix('go build ./...')), [{ env: {}, argv: ['go', 'build', './...'] }])
  assert.deepEqual(parseOk(pwsh('npm run build')), [{ env: {}, argv: ['npm', 'run', 'build'] }])
})

test('首尾空白（空格 / 制表符）被吞掉', () => {
  assert.deepEqual(argvOf(posix('   go build ./...   ')), ['go', 'build', './...'])
  assert.deepEqual(argvOf(posix('\tgo build ./...\t')), ['go', 'build', './...'])
  assert.deepEqual(argvOf(pwsh('  go build ./...  ')), ['go', 'build', './...'])
})

test('行尾 CRLF 被吞掉，不算多行', () => {
  assert.deepEqual(argvOf(posix('go build ./...\r\n')), ['go', 'build', './...'])
  assert.deepEqual(argvOf(posix('go build ./...\r\n\r\n')), ['go', 'build', './...'])
  assert.deepEqual(argvOf(pwsh('go build ./...\r\n')), ['go', 'build', './...'])
  // 行尾换行 + 空白也能被 trim 掉
  assert.deepEqual(argvOf(posix('go build ./...\r\n   ')), ['go', 'build', './...'])
})

test('多行命令拒绝（multiline）', () => {
  parseRejected(posix('go build ./...\nrm -rf /'), 'multiline')
  parseRejected(posix('rm -rf /\r\nrm -rf /'), 'multiline')
  parseRejected(pwsh('go build ./...\r\nrm -rf /'), 'multiline')
  parseRejected(pwsh('go build ./...\nrm -rf /'), 'multiline')
})

test('空命令与纯注释拒绝（empty）', () => {
  for (const raw of ['', '   ', ' \t ', '\r\n', '\t\r\n']) {
    parseRejected(posix(raw), 'empty')
    parseRejected(pwsh(raw), 'empty')
  }
  parseRejected(posix('# just a comment'), 'empty')
  parseRejected(pwsh('# just a comment'), 'empty')
  parseRejected(posix('   # indented comment'), 'empty')
})

// ---------------------------------------------------------------------------
// 3. 段分隔符与管道
// ---------------------------------------------------------------------------

test('&& / || / ; / | 在引号外切分为多条命令', () => {
  assert.deepEqual(argvsOf(posix('go build && go test')), [['go', 'build'], ['go', 'test']])
  assert.deepEqual(argvsOf(posix('a || b')), [['a'], ['b']])
  assert.deepEqual(argvsOf(posix('a ; b')), [['a'], ['b']])
  assert.deepEqual(argvsOf(posix('a | b')), [['a'], ['b']])
  assert.deepEqual(argvsOf(posix('a && b || c ; d')), [['a'], ['b'], ['c'], ['d']])
  assert.deepEqual(argvsOf(pwsh('cd E:\\Project\\x ; npm run build')), [
    ['cd', 'E:\\Project\\x'],
    ['npm', 'run', 'build'],
  ])
})

test('POSIX 支持 |&，PowerShell 拒绝 |&（invalid-operator）', () => {
  assert.deepEqual(argvsOf(posix('a |& b')), [['a'], ['b']])
  parseRejected(pwsh('a |& b'), 'invalid-operator')
  parseRejected(pwsh('|&'), 'invalid-operator')
  parseRejected(pwsh('go build |& go test'), 'invalid-operator')
})

test('行尾单个 ; 允许，其它行尾运算符拒绝（empty-segment）', () => {
  assert.deepEqual(argvsOf(posix('go build ;')), [['go', 'build']])
  assert.deepEqual(argvsOf(posix('go build;')), [['go', 'build']])
  assert.deepEqual(argvsOf(posix('a && b;')), [['a'], ['b']])
  assert.deepEqual(argvsOf(pwsh('go build ;')), [['go', 'build']])
  assert.deepEqual(argvsOf(pwsh('go build;')), [['go', 'build']])
  for (const op of ['|', '|&', '&&', '||']) {
    parseRejected(posix(`a ${op}`), 'empty-segment')
  }
  for (const op of ['|', '&&', '||']) {
    parseRejected(pwsh(`a ${op}`), 'empty-segment')
  }
})

test('行首分隔符 / 连续分隔符 / 空管道段拒绝（empty-segment）', () => {
  for (const command of ['; go build', '&& go build', '|| go build', '| go build']) {
    parseRejected(posix(command), 'empty-segment')
  }
  parseRejected(posix('a ;; b'), 'empty-segment')
  parseRejected(posix('a ; ; b'), 'empty-segment')
  parseRejected(posix('a | | b'), 'empty-segment')
  parseRejected(posix('a && && b'), 'empty-segment')
  parseRejected(pwsh('a ;; b'), 'empty-segment')
})

test('只有重定向没有命令拒绝（empty-segment）', () => {
  parseRejected(posix('2>&1'), 'empty-segment')
  parseRejected(pwsh('2>&1'), 'empty-segment')
  parseRejected(posix('>/dev/null'), 'empty-segment')
  parseRejected(posix('&>/dev/null'), 'empty-segment')
  parseRejected(pwsh('>$null'), 'empty-segment')
  parseRejected(posix('2>&1 ;'), 'empty-segment')
})

// ---------------------------------------------------------------------------
// 4. 引号与转义
// ---------------------------------------------------------------------------

test('POSIX 单引号内容为纯字面量', () => {
  assert.deepEqual(argvOf(posix("echo 'a b; c'")), ['echo', 'a b; c'])
  // 单引号内的 $ / \ / 反引号都不触发拒绝
  assert.deepEqual(argvOf(posix("echo 'a $HOME'")), ['echo', 'a $HOME'])
  assert.deepEqual(argvOf(posix("echo 'a \\ b'")), ['echo', 'a \\ b'])
  assert.deepEqual(argvOf(posix("echo 'a `id`'")), ['echo', 'a `id`'])
})

test('POSIX 双引号只解 \\" \\\\ \\$ \\` 四种转义', () => {
  assert.deepEqual(argvOf(posix('echo "a\\"b"')), ['echo', 'a"b'])
  assert.deepEqual(argvOf(posix('echo "a\\\\b"')), ['echo', 'a\\b'])
  assert.deepEqual(argvOf(posix('echo "a\\$b"')), ['echo', 'a$b'])
  assert.deepEqual(argvOf(posix('echo "a\\`b"')), ['echo', 'a`b'])
})

test('POSIX 双引号内其它 \\x 原样保留（两字符）', () => {
  assert.deepEqual(argvOf(posix('echo "a\\qb"')), ['echo', 'a\\qb'])
  assert.deepEqual(argvOf(posix('echo "a\\nb"')), ['echo', 'a\\nb'])
  assert.deepEqual(argvOf(posix('echo "a\\ b"')), ['echo', 'a\\ b'])
})

test('POSIX 引号外反斜杠转义下一字符', () => {
  assert.deepEqual(argvOf(posix('echo a\\ b')), ['echo', 'a b'])
  assert.deepEqual(argvOf(posix('echo \\"quoted\\"')), ['echo', '"quoted"'])
})

test('POSIX 未闭合引号与悬空转义拒绝', () => {
  parseRejected(posix('echo "a'), 'unclosed-quote')
  parseRejected(posix("echo 'a"), 'unclosed-quote')
  parseRejected(posix('echo a\\'), 'dangling-escape')
  parseRejected(posix('echo "a\\'), 'dangling-escape')
})

test('POSIX 双引号内末尾 $ 不误判为变量展开', () => {
  assert.deepEqual(argvOf(posix('echo "^TestFoo$"')), ['echo', '^TestFoo$'])
  assert.deepEqual(argvOf(posix('echo "price$"')), ['echo', 'price$'])
  assert.deepEqual(argvOf(posix('echo $')), ['echo', '$'])
})

test('PowerShell 单引号内 "" 双写是字面量单引号', () => {
  assert.deepEqual(argvOf(pwsh("Write-Host 'it''s; fine'")), ['Write-Host', "it's; fine"])
  parseRejected(pwsh("Write-Host 'it''s"), 'unclosed-quote')
  parseRejected(pwsh("Write-Host 'a"), 'unclosed-quote')
})

test('PowerShell 反引号转义，$ 被转义后不再算变量展开', () => {
  assert.deepEqual(argvOf(pwsh('Write-Host "a`"b"')), ['Write-Host', 'a"b'])
  assert.deepEqual(argvOf(pwsh('Write-Host a`b')), ['Write-Host', 'ab'])
  assert.deepEqual(argvOf(pwsh('Write-Host `$x')), ['Write-Host', '$x'])
  parseRejected(pwsh('Write-Host "a'), 'unclosed-quote')
  parseRejected(pwsh('Write-Host a`'), 'dangling-escape')
  parseRejected(pwsh('Write-Host "a`'), 'dangling-escape')
})

test('PowerShell 反斜杠是普通路径字符，不是转义符', () => {
  assert.deepEqual(argvOf(pwsh('cd E:\\Project\\x')), ['cd', 'E:\\Project\\x'])
  assert.deepEqual(argvOf(pwsh('cd "E:\\Project\\x"')), ['cd', 'E:\\Project\\x'])
  assert.deepEqual(argvOf(pwsh('C:\\tools\\go.exe version')), ['C:\\tools\\go.exe', 'version'])
})

test('PowerShell 双引号内末尾 $ 不误判为变量展开', () => {
  assert.deepEqual(argvOf(pwsh('Write-Host "^TestFoo$"')), ['Write-Host', '^TestFoo$'])
  assert.deepEqual(argvOf(pwsh('echo "a$"')), ['echo', 'a$'])
})

// ---------------------------------------------------------------------------
// 5. 重定向矩阵（核心安全边界）
// ---------------------------------------------------------------------------

test('POSIX 放行并剥离无害重定向', () => {
  const harmless = [
    '2>&1',
    '1>&2',
    '>&2',
    '2>&-',
    '>/dev/null',
    '2>/dev/null',
    '> /dev/null',
    '>>/dev/null',
    '>|/dev/null',
    '&>/dev/null',
    '&>>/dev/null',
  ]
  for (const redirect of harmless) {
    assert.deepEqual(argvOf(posix(`go build ${redirect}`)), ['go', 'build'], redirect)
  }
})

test('POSIX 紧贴 fd 的普通词保留为参数（foo2>/dev/null）', () => {
  assert.deepEqual(argvOf(posix('git status foo2>/dev/null')), ['git', 'status', 'foo2'])
  assert.deepEqual(argvOf(posix('foo2>/dev/null')), ['foo2'])
})

test('POSIX 段首 / 段中重定向剥离后不影响 argv 顺序', () => {
  assert.deepEqual(argvOf(posix('2>&1 git status')), ['git', 'status'])
  assert.deepEqual(argvOf(posix('git 2>/dev/null status')), ['git', 'status'])
  assert.deepEqual(argvOf(posix('>/dev/null git status')), ['git', 'status'])
  assert.deepEqual(parseOk(posix('go build >/dev/null && go test 2>&1')), [
    { env: {}, argv: ['go', 'build'] },
    { env: {}, argv: ['go', 'test'] },
  ])
})

test('POSIX 非法输出重定向一律拒绝（redirect-output）', () => {
  const unsafe = [
    'git status > leak.txt',
    'git status >> leak.txt',
    'git status >$null', // 变量可重定义，不能当作 /dev/null
    'git status >NUL',
    'git status >/dev/null2',
    'git status 2>& 1',
    'git status 2>&file',
    'git status 2&>/dev/null',
    'git status >&$x',
    'git status > /etc/passwd',
    'git status >| leak.txt',
    'git status &> leak.txt',
  ]
  for (const command of unsafe) {
    parseRejected(posix(command), 'redirect-output')
  }
})

test('PowerShell 放行并剥离无害重定向', () => {
  const harmless = [
    '2>&1',
    '3>&1',
    '*>&1',
    '>$null',
    '2>$null',
    '*>$null',
    '2> $null',
    '>>$null',
    '>$NULL', // 大小写不敏感
  ]
  for (const redirect of harmless) {
    assert.deepEqual(argvOf(pwsh(`go build ${redirect}`)), ['go', 'build'], redirect)
  }
})

test('PowerShell 段中重定向剥离', () => {
  assert.deepEqual(argvOf(pwsh('go build 2>&1')), ['go', 'build'])
  assert.deepEqual(parseOk(pwsh('go build >$null; go test 2>&1')), [
    { env: {}, argv: ['go', 'build'] },
    { env: {}, argv: ['go', 'test'] },
  ])
})

test('PowerShell 非法输出重定向一律拒绝（redirect-output）', () => {
  const unsafe = [
    'git status > leak.txt',
    "git status >'$null'",
    'git status >"$null"',
    'git status >`$null',
    'git status >$null.txt',
    'git status >NUL',
    'git status >nul',
    'git status 1>&2',
    'git status >&1',
    'git status 2>&3',
    'git status 2>& 1',
    'git status >> leak.txt',
  ]
  for (const command of unsafe) {
    parseRejected(pwsh(command), 'redirect-output')
  }
})

test('两种 shell 一律拒绝输入重定向（redirect-not-allowed）', () => {
  const unsafe = ['< file', '<<EOF', '<<<x', '<(cmd)', '<>file', '<# comment #>']
  for (const shell of [posix, pwsh]) {
    for (const command of unsafe) {
      parseRejected(shell(command), 'redirect-not-allowed')
    }
  }
})

// ---------------------------------------------------------------------------
// 6. env 提取与传播
// ---------------------------------------------------------------------------

test('POSIX 段首连续 K=V 进 env，其余进 argv', () => {
  assert.deepEqual(parseOk(posix('FOO=1 BAR=2 go build')), [
    { env: { FOO: '1', BAR: '2' }, argv: ['go', 'build'] },
  ])
  assert.deepEqual(parseOk(posix('FOO="a b" go run .')), [
    { env: { FOO: 'a b' }, argv: ['go', 'run', '.'] },
  ])
  assert.deepEqual(parseOk(posix("BAR='x y' go test")), [
    { env: { BAR: 'x y' }, argv: ['go', 'test'] },
  ])
  assert.deepEqual(envOf(posix('FOO="a=b" go build')), { FOO: 'a=b' })
})

test('POSIX 同名 env 后者覆盖前者', () => {
  assert.deepEqual(parseOk(posix('FOO=1 FOO=2 go build')), [
    { env: { FOO: '2' }, argv: ['go', 'build'] },
  ])
})

test('POSIX env 只取段首：中间含 = 的词仍是参数', () => {
  assert.deepEqual(parseOk(posix('git -c a=b status')), [
    { env: {}, argv: ['git', '-c', 'a=b', 'status'] },
  ])
  assert.deepEqual(parseOk(posix('go build FOO=1')), [
    { env: {}, argv: ['go', 'build', 'FOO=1'] },
  ])
})

test('POSIX 整词被引号包住的 K=V 不算 env', () => {
  assert.deepEqual(parseOk(posix("'FOO=1' cmd")), [
    { env: {}, argv: ['FOO=1', 'cmd'] },
  ])
})

test('POSIX 纯赋值段拒绝（assignment-only）', () => {
  parseRejected(posix('FOO=1'), 'assignment-only')
  parseRejected(posix('FOO=1 BAR=2'), 'assignment-only')
  parseRejected(posix('go build && FOO=1'), 'assignment-only')
})

test('POSIX env 不跨段泄漏', () => {
  assert.deepEqual(parseOk(posix('FOO=1 go build && go test')), [
    { env: { FOO: '1' }, argv: ['go', 'build'] },
    { env: {}, argv: ['go', 'test'] },
  ])
})

test('PowerShell 单 token 赋值：$env:NAME=VALUE', () => {
  // PowerShell 的赋值是独立语句段，因此用 ; 与后续命令分隔
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED=0; go build')), [
    { env: { CGO_ENABLED: '0' }, argv: ['go', 'build'] },
  ])
  assert.deepEqual(parseOk(pwsh("$env:GOOS='linux'; go build")), [
    { env: { GOOS: 'linux' }, argv: ['go', 'build'] },
  ])
  assert.deepEqual(parseOk(pwsh('$env:A="x"; go build')), [
    { env: { A: 'x' }, argv: ['go', 'build'] },
  ])
})

test('PowerShell 三 token 赋值：$env:NAME = VALUE', () => {
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED = 0; go build')), [
    { env: { CGO_ENABLED: '0' }, argv: ['go', 'build'] },
  ])
})

test('PowerShell 两 token 赋值：$env:NAME= VALUE 与 $env:NAME =VALUE', () => {
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED= 0; go build')), [
    { env: { CGO_ENABLED: '0' }, argv: ['go', 'build'] },
  ])
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED =0; go build')), [
    { env: { CGO_ENABLED: '0' }, argv: ['go', 'build'] },
  ])
})

test('PowerShell env 跨后续多段传播', () => {
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED=0; $env:GOOS=linux; go build')), [
    { env: { CGO_ENABLED: '0', GOOS: 'linux' }, argv: ['go', 'build'] },
  ])
  assert.deepEqual(parseOk(pwsh('$env:A=1; go build; go test')), [
    { env: { A: '1' }, argv: ['go', 'build'] },
    { env: { A: '1' }, argv: ['go', 'test'] },
  ])
  assert.deepEqual(parseOk(pwsh('$env:CGO_ENABLED=0; go test 2>&1')), [
    { env: { CGO_ENABLED: '0' }, argv: ['go', 'test'] },
  ])
})

test('PowerShell env 名大小写不敏感，后者覆盖前者', () => {
  assert.deepEqual(parseOk(pwsh("$env:goos='linux'; $env:GOOS='windows'; go build")), [
    { env: { GOOS: 'windows' }, argv: ['go', 'build'] },
  ])
})

test('PowerShell 赋值段紧邻管道拒绝（invalid-env-assign）', () => {
  parseRejected(pwsh('$env:A=1 | go build'), 'invalid-env-assign')
  parseRejected(pwsh('go build | $env:A=1; go build'), 'invalid-env-assign')
})

test('PowerShell 赋值段携带重定向拒绝（invalid-env-assign）', () => {
  parseRejected(pwsh('$env:A=1 2>&1; go build'), 'invalid-env-assign')
  parseRejected(pwsh('$env:A=1 >$null; go build'), 'invalid-env-assign')
})

test('PowerShell 末尾孤立赋值拒绝（assignment-only）', () => {
  parseRejected(pwsh('go build; $env:A=1'), 'assignment-only')
  parseRejected(pwsh('$env:A=1'), 'assignment-only')
})

test('PowerShell 赋值右侧出现变量展开拒绝（variable-expansion）', () => {
  parseRejected(pwsh('$env:A=$env:B; go build'), 'variable-expansion')
})

// ---------------------------------------------------------------------------
// 7. 高危语法拒绝面
// ---------------------------------------------------------------------------

test('命令替换拒绝（substitution）', () => {
  parseRejected(posix('echo $(id)'), 'substitution')
  parseRejected(posix('echo "$(id)"'), 'substitution')
  parseRejected(posix('echo `id`'), 'substitution')
  parseRejected(pwsh('echo $(id)'), 'substitution')
  parseRejected(pwsh('echo "$(id)"'), 'substitution')
})

test('POSIX 变量展开拒绝（variable-expansion）', () => {
  parseRejected(posix('echo $HOME'), 'variable-expansion')
  parseRejected(posix('echo "$HOME"'), 'variable-expansion')
  parseRejected(posix("echo $'a'"), 'variable-expansion')
  parseRejected(posix('echo $?'), 'variable-expansion')
  parseRejected(posix('echo a$b'), 'variable-expansion')
})

test('PowerShell 变量展开拒绝（variable-expansion）', () => {
  parseRejected(pwsh('echo $env:SECRET'), 'variable-expansion')
  parseRejected(pwsh('echo $null'), 'variable-expansion')
  parseRejected(pwsh('cd $dir'), 'variable-expansion')
  parseRejected(pwsh('echo "$dir"'), 'variable-expansion')
  parseRejected(pwsh('echo a$b'), 'variable-expansion')
})

test('块语法拒绝（block）', () => {
  for (const shell of [posix, pwsh]) {
    for (const command of ['(a)', '{a}', '[a]', 'echo (a)', 'echo {a}', 'echo [a]']) {
      parseRejected(shell(command), 'block')
    }
  }
})

test('单个 &（后台 / 调用运算符）拒绝（background）', () => {
  parseRejected(posix('sleep 1 & echo'), 'background')
  parseRejected(posix('go build &'), 'background')
  parseRejected(pwsh('a & b'), 'background')
  // && 仍然合法
  assert.deepEqual(argvsOf(posix('a&&b')), [['a'], ['b']])
})

test('PowerShell here-string 拒绝（here-string）', () => {
  parseRejected(pwsh('Write-Host @"a"@'), 'here-string')
  parseRejected(pwsh("Write-Host @'a'@"), 'here-string')
})

test('PowerShell --% 停止解析拒绝（stop-parsing），--%foo 不误拒', () => {
  parseRejected(pwsh('foo --% a; b'), 'stop-parsing')
  parseRejected(pwsh('go --%'), 'stop-parsing')
  assert.deepEqual(argvOf(pwsh('go --%foo')), ['go', '--%foo'])
})

test('注释按 token 起始截断，a#b 作为普通参数保留', () => {
  assert.deepEqual(argvOf(posix('go build ./... # note')), ['go', 'build', './...'])
  assert.deepEqual(argvOf(posix('go build ; # note')), ['go', 'build'])
  assert.deepEqual(argvOf(posix('echo a#b')), ['echo', 'a#b'])
  assert.deepEqual(argvOf(pwsh('go build # note')), ['go', 'build'])
  assert.deepEqual(argvOf(pwsh('go build ; # note')), ['go', 'build'])
  assert.deepEqual(argvOf(pwsh('Write-Host a#b')), ['Write-Host', 'a#b'])
})

// ---------------------------------------------------------------------------
// 入口参数校验
// ---------------------------------------------------------------------------

test('入口参数校验：非字符串 / 未知 shell', () => {
  parseRejected(parseCommand(undefined, 'posix'), 'not-a-string')
  parseRejected(parseCommand(null, 'posix'), 'not-a-string')
  parseRejected(parseCommand(42, 'posix'), 'not-a-string')
  parseRejected(parseCommand('go build', 'cmd'), 'unknown-shell')
  parseRejected(parseCommand('go build'), 'unknown-shell')
})
