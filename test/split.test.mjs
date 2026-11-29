import test from 'node:test'
import assert from 'node:assert/strict'

import { shellKindOf, splitCommand } from '../lib/split.js'

/** 可切分时取出段列表；不可切分直接让用例失败。 */
function segments(result) {
  assert.equal(result.ok, true, `期望可切分：${JSON.stringify(result)}`)
  return result.segments
}

/** 断言被拒绝，并且（可选）reason 一致。 */
function rejected(result, reason) {
  assert.equal(result.ok, false, `期望拒绝：${JSON.stringify(result)}`)
  if (reason !== undefined) assert.equal(result.reason, reason)
}

const posix = (command) => splitCommand(command, 'posix')
const pwsh = (command) => splitCommand(command, 'powershell')

test('工具名映射到语法种类', () => {
  assert.equal(shellKindOf('pwsh'), 'powershell')
  assert.equal(shellKindOf('powershell'), 'powershell')
  assert.equal(shellKindOf('bash'), 'posix')
  assert.equal(shellKindOf('sh'), 'posix')
  assert.equal(shellKindOf('zsh'), 'posix')
  assert.equal(shellKindOf('mcp__shell__run'), undefined)
  assert.equal(shellKindOf(undefined), undefined)
})

test('单条命令不拆分', () => {
  assert.deepEqual(segments(posix('go build ./...')), ['go build ./...'])
  assert.deepEqual(segments(pwsh('npm run build')), ['npm run build'])
})

test('&& / || / ; 在引号外按顺序拆分', () => {
  assert.deepEqual(segments(posix('cd E:\\x && go build ./...')), ['cd E:\\x', 'go build ./...'])
  assert.deepEqual(segments(posix('a || b')), ['a', 'b'])
  assert.deepEqual(segments(posix('a ; b')), ['a', 'b'])
  assert.deepEqual(segments(pwsh('cd E:\\x ; npm run build')), ['cd E:\\x', 'npm run build'])
  assert.deepEqual(segments(posix('a && b || c ; d')), ['a', 'b', 'c', 'd'])
})

test('引号内的分隔符不拆', () => {
  assert.deepEqual(segments(posix('echo "a && b"')), ['echo "a && b"'])
  assert.deepEqual(segments(posix("echo 'a; b'")), ['echo \'a; b\''])
  assert.deepEqual(segments(pwsh('Write-Host "a; b" ; go build ./...')), ['Write-Host "a; b"', 'go build ./...'])
})

test('PowerShell 的单引号双写是转义，不结束字符串', () => {
  assert.deepEqual(segments(pwsh("Write-Host 'a''b; c'")), ["Write-Host 'a''b; c'"])
})

test('PowerShell 反引号是转义符，不是命令替换', () => {
  assert.deepEqual(segments(pwsh('Write-Host "a`" ; b"')), ['Write-Host "a`" ; b"'])
  rejected(pwsh('Write-Host a`'))
})

test('POSIX 反引号是命令替换，放弃切分', () => {
  rejected(posix('echo `rm -rf /`'), 'substitution')
  rejected(posix('echo "`rm -rf /`"'), 'substitution')
})

test('管道、后台、块、命令替换都不分析', () => {
  rejected(posix('git log | head'), 'pipeline')
  rejected(pwsh('Get-ChildItem | Select-Object -First 5'), 'pipeline')
  rejected(posix('sleep 1 & rm -rf /'), 'background')
  rejected(pwsh('(a; b)'), 'block')
  rejected(pwsh('if (Test-Path x) { go build }'), 'block')
  rejected(posix('echo $(rm -rf /)'), 'substitution')
  rejected(pwsh('Write-Host $(Get-Date)'), 'substitution')
  rejected(posix('npm run build ${TARGET}'), 'block')
})

test('多行命令不分析，行尾换行不算多行', () => {
  rejected(posix('go build ./...\nrm -rf /'), 'multiline')
  rejected(pwsh('go build ./...\r\nrm -rf /'), 'multiline')
  assert.deepEqual(segments(posix('go build ./...\r\n')), ['go build ./...'])
})

test('重定向里的 & 不是分隔符', () => {
  assert.deepEqual(segments(posix('go build ./... 2>&1')), ['go build ./... 2>&1'])
  assert.deepEqual(segments(pwsh('npm run build 2>&1')), ['npm run build 2>&1'])
})

test('注释按 token 起始语义截断', () => {
  assert.deepEqual(segments(posix('go build ./... # note')), ['go build ./...'])
  assert.deepEqual(segments(posix('go build ./... ; # note')), ['go build ./...'])
  assert.deepEqual(segments(posix('echo a#b')), ['echo a#b'])
})

test('空段丢弃，全是分隔符时拒绝', () => {
  assert.deepEqual(segments(posix('a;;b')), ['a', 'b'])
  assert.deepEqual(segments(posix(';a;')), ['a'])
  rejected(posix(';;'), 'empty')
  rejected(posix('   '), 'empty')
  rejected(posix(''), 'empty')
})

test('未闭合引号与悬空转义拒绝', () => {
  rejected(posix('echo "a'), 'unclosed-quote')
  rejected(posix("echo 'a"), 'unclosed-quote')
  rejected(posix('echo a\\'), 'dangling-escape')
})

test('here-string 与停止解析标记拒绝', () => {
  rejected(pwsh('Write-Host @"a"@'), 'here-string')
  rejected(pwsh("Write-Host @'a'@"), 'here-string')
  rejected(pwsh('foo --% a; b'), 'stop-parsing')
})

test('未知语法种类拒绝', () => {
  rejected(splitCommand('go build ./...', 'cmd'))
  rejected(splitCommand(undefined, 'posix'))
})
