import test from 'node:test'
import assert from 'node:assert/strict'

import { compileRule } from '../lib/rule.js'
import { matchCommand, pendingCallOf, pendingCommandOf, pendingShellCommandOf, shellCommandOf } from '../lib/whitelist.js'

/** 造一条 auto review 风格的待审调用消息。 */
function reviewRequest(entry) {
  return {
    purpose: 'auto-review',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'ENVIRONMENT\n{"cwd":"E:\\\\x"}' }] },
      { role: 'user', content: [{ type: 'text', text: JSON.stringify(entry) }] },
    ],
  }
}

/** 编译一组结构体规则；任意一条失败直接让用例报错。 */
function rulesOf(rawList) {
  return rawList.map((raw, index) => {
    const compiled = compileRule(raw, `rule[${index}]`)
    assert.equal(compiled.ok, true, `编译规则失败：${compiled.message}`)
    return compiled.rule
  })
}

const SAMPLE_RULES = rulesOf([
  { cmd: ['cd', 'Set-Location'], args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
  {
    cmd: 'go',
    sub: 'test',
    env: { CGO_ENABLED: ['0', '1'], GOOS: ['linux', 'windows', 'darwin'] },
    flags: { '-v': true, '-count': '/^\\d+$/', '-run': '/^[A-Za-z0-9_/^$.*+|?()-]+$/' },
    args: { min: 0, max: 4, allow: ['./...', '/^\\.\\/[A-Za-z0-9_./-]+$/'] },
  },
  {
    cmd: 'go',
    sub: 'build',
    env: { CGO_ENABLED: ['0', '1'], GOOS: ['linux', 'windows'] },
    args: { min: 1, max: 1, allow: './...' },
  },
  {
    cmd: 'git',
    sub: 'status',
    flags: { '-C': '/^[^;&|<>]+$/', '-s': true, '--short': true, '--porcelain': [true, 'v1', 'v2'] },
  },
  {
    cmd: 'git',
    sub: 'log',
    flags: { '-n': '/^\\d+$/', '--oneline': true },
  },
  {
    cmd: 'Select-Object',
    shell: 'powershell',
    flags: { '-First': '/^\\d+$/', '-Last': '/^\\d+$/' },
  },
  {
    cmd: 'grep',
    shell: 'posix',
    flags: { '-i': true, '-E': true },
    args: { min: 1, max: 2, allow: '/^[A-Za-z0-9_.-]+$/' },
  },
])

test('shell 命令取自参数的 command 字段', () => {
  assert.equal(shellCommandOf('pwsh', '{"command":"git status","description":"x"}'), 'git status')
  assert.equal(shellCommandOf('bash', { command: 'ls -la' }), 'ls -la')
})

test('非 shell 工具不产生命令文本', () => {
  assert.equal(shellCommandOf('read', '{"file_path":"a.txt"}'), undefined)
  assert.equal(shellCommandOf('write', { file_path: 'a', content: 'x' }), undefined)
})

test('带 command 字段的第三方工具也能提取命令文本', () => {
  assert.equal(shellCommandOf('mcp__shell__run', '{"command":"npm test"}'), 'npm test')
})

test('shell 工具允许裸字符串参数', () => {
  assert.equal(shellCommandOf('bash', 'echo hi'), 'echo hi')
  assert.equal(shellCommandOf('powershell', 'git status'), 'git status')
})

test('空 command 不匹配', () => {
  assert.equal(shellCommandOf('pwsh', '{"command":"   "}'), undefined)
})

test('从评审请求的最后一条消息取出待审调用', () => {
  const options = reviewRequest({ kind: 'tool-call', name: 'pwsh', arguments: '{"command":"git diff"}' })
  const pending = pendingCallOf(options)
  assert.deepEqual(pending, { name: 'pwsh', arguments: '{"command":"git diff"}' })
  assert.equal(pendingCommandOf(options), 'git diff')
})

test('最后一条不是 tool-call 时放弃白名单', () => {
  assert.equal(pendingCallOf(reviewRequest({ kind: 'user-message', role: 'user' })), undefined)
})

test('非法 JSON 或结构不符时返回 undefined', () => {
  assert.equal(pendingCallOf({ messages: [{ role: 'user', content: [{ type: 'text', text: 'not json' }] }] }), undefined)
  assert.equal(pendingCallOf({ messages: [] }), undefined)
  assert.equal(pendingCallOf({}), undefined)
  assert.equal(pendingCallOf({ messages: [{ role: 'assistant', content: [] }] }), undefined)
})

test('PTC 内部调用同样能取到命令', () => {
  const options = reviewRequest({ kind: 'tool-call', mode: 'ptc-inner', name: 'bash', arguments: { command: 'pwd' } })
  assert.equal(pendingCommandOf(options), 'pwd')
})

test('待审调用同时给出工具名与命令文本', () => {
  const options = reviewRequest({ kind: 'tool-call', name: 'pwsh', arguments: '{"command":"git diff"}' })
  assert.deepEqual(pendingShellCommandOf(options), { name: 'pwsh', command: 'git diff' })
  assert.equal(pendingShellCommandOf(reviewRequest({ kind: 'tool-call', name: 'read', arguments: '{"file_path":"a"}' })), undefined)
  assert.equal(pendingShellCommandOf({ messages: [] }), undefined)
})

test('复合命令与管道每段都命中结构体规则时放行', () => {
  assert.equal(
    matchCommand(SAMPLE_RULES, { name: 'pwsh', command: 'cd E:\\Project\\x && go test -v -count=1 ./...' }),
    true,
  )
  assert.equal(
    matchCommand(SAMPLE_RULES, { name: 'pwsh', command: 'git log --oneline -n 20 | Select-Object -First 5' }),
    true,
  )
  assert.equal(
    matchCommand(SAMPLE_RULES, { name: 'bash', command: 'CGO_ENABLED=0 GOOS=linux go test ./pkg/foo -v -run "^TestFoo$" |& grep FAIL' }),
    true,
  )
  assert.equal(
    matchCommand(SAMPLE_RULES, { name: 'pwsh', command: "$env:CGO_ENABLED='0'; $env:GOOS='windows'; go build ./..." }),
    true,
  )
})

test('参数乱序与 sub/flags 交错可命中，但未知选项或未知 env 一律拦截', () => {
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git -C /repo status -s --porcelain=v1' }), true)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status --exec=sh' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'LD_PRELOAD=/tmp/x.so go test ./...' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'pwsh', command: "$env:PATH='C:\\evil'; go build ./..." }), false)
})

test('无害重定向按 shell 隔离放行，写文件与输入重定向一律拦截', () => {
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status 2>&1 >/dev/null' }), true)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'pwsh', command: 'git status 2>&1 >$null' }), true)
  // POSIX 禁止 >$null（普通变量可重定义）
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status >$null' }), false)
  // PowerShell 禁止带引号的 '$null' 与 NUL
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'pwsh', command: "git status >'$null'" }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'pwsh', command: 'git status >NUL' }), false)
  // 写文件与输入重定向一律拦截
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status > leak.txt' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'pwsh', command: 'git status >> leak.txt' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status < /etc/passwd' }), false)
})

test('管道下游未命中或危险语法一律拦截', () => {
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status | sh' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status && rm -rf /' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git log |' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status\necho x' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: 'git status $(id)' }), false)
})

test('不认识的 shell 工具直接 fail-closed，不再回退整串匹配', () => {
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'mcp__shell__run', command: 'git status' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'cmd', command: 'git status' }), false)
})

test('空规则或空命令不命中', () => {
  assert.equal(matchCommand([], { name: 'bash', command: 'git status' }), false)
  assert.equal(matchCommand(SAMPLE_RULES, { name: 'bash', command: '' }), false)
})
