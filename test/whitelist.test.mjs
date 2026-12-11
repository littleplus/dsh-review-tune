import test from 'node:test'
import assert from 'node:assert/strict'

import { compileRule } from '../lib/rule.js'
import {
  matchCommand,
  matchesWhitelist,
  pendingCallOf,
  pendingCommandOf,
  pendingShellCommandOf,
  shellCommandOf,
} from '../lib/whitelist.js'

/** 造一条 auto review 风格的待审调用消息（待审条目默认补全上游的 role/mode）。 */
function reviewRequest(entry) {
  const value = entry?.kind === 'tool-call' ? { role: 'fact', mode: 'native', ...entry } : entry
  return {
    purpose: 'auto-review',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'ENVIRONMENT\n{"cwd":"E:\\\\x"}' }] },
      { role: 'user', content: [{ type: 'text', text: JSON.stringify(value) }] },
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

test('待审调用只接受上游精确形态（单文本块 + fact + native/ptc-inner + 字符串参数）', () => {
  const base = { kind: 'tool-call', role: 'fact', mode: 'native', name: 'read', arguments: '{}' }
  const optionsFor = (value, content) => ({
    messages: [{ role: 'user', content: content ?? [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }],
  })
  const without = (key) => {
    const copy = { ...base }
    delete copy[key]
    return copy
  }

  assert.deepEqual(pendingCallOf(optionsFor(base)), { name: 'read', arguments: '{}' })
  // 最后一条消息必须恰好一个内容块。
  assert.equal(
    pendingCallOf(optionsFor(base, [{ type: 'text', text: JSON.stringify(base) }, { type: 'text', text: 'extra' }])),
    undefined,
  )
  assert.equal(pendingCallOf(optionsFor(base, [{ type: 'reasoning', text: JSON.stringify(base) }])), undefined)
  // 内部字段必须齐全且取值合法。
  assert.equal(pendingCallOf(optionsFor({ ...base, role: 'user' })), undefined)
  assert.equal(pendingCallOf(optionsFor({ ...base, mode: 'other' })), undefined)
  assert.equal(pendingCallOf(optionsFor(without('role'))), undefined)
  assert.equal(pendingCallOf(optionsFor(without('mode'))), undefined)
  assert.equal(pendingCallOf(optionsFor(without('arguments'))), undefined)
  assert.equal(pendingCallOf(optionsFor({ ...base, arguments: { command: 'pwd' } })), undefined)
  assert.equal(pendingCallOf(optionsFor({ ...base, name: 42 })), undefined)
})

test('PTC 内部调用同样能取到命令', () => {
  const options = reviewRequest({ kind: 'tool-call', mode: 'ptc-inner', name: 'bash', arguments: '{"command":"pwd"}' })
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

test('工具名白名单精确命中非 shell 工具，大小写敏感', () => {
  const target = { whitelist: [], toolWhitelist: ['read', 'glob', 'mcp__openviking__read'] }
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'read', arguments: '{"file_path":"a.txt"}' })), true)
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'glob', arguments: '{"pattern":"*.js"}' })), true)
  assert.equal(
    matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'mcp__openviking__read', arguments: '{"uri":"viking://x"}' })),
    true,
  )
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'Read', arguments: '{"file_path":"a.txt"}' })), false)
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'write', arguments: '{}' })), false)
})

test('工具名白名单不检查参数，也不要求命令规则', () => {
  const target = { whitelist: [], toolWhitelist: ['write'] }
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'write', arguments: '{"file_path":"a","content":"x"}' })), true)
  // 参数缺失或不是 JSON 都无所谓：只看工具名。
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'write', arguments: 'not json' })), true)
})

test('PTC 内部调用同样按工具名命中', () => {
  const target = { whitelist: [], toolWhitelist: ['grep'] }
  const options = reviewRequest({ kind: 'tool-call', mode: 'ptc-inner', name: 'grep', arguments: '{"pattern":"x"}' })
  assert.equal(matchesWhitelist(target, options), true)
})

test('工具名白名单不命中时回落到命令规则', () => {
  const target = { toolWhitelist: ['read'], whitelist: SAMPLE_RULES }
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'pwsh', arguments: '{"command":"git status"}' })), true)
  assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name: 'pwsh', arguments: '{"command":"rm -rf build"}' })), false)
})

test('shell 工具名即使混进列表也不按名放行（运行期兜底）', () => {
  const target = { whitelist: [], toolWhitelist: ['bash', 'pwsh', 'powershell', 'sh', 'zsh', 'shell'] }
  for (const name of ['bash', 'pwsh', 'powershell', 'sh', 'zsh', 'shell']) {
    assert.equal(matchesWhitelist(target, reviewRequest({ kind: 'tool-call', name, arguments: '{"command":"git status"}' })), false, name)
  }
})

test('两份白名单都为空、取不到待审调用或参数形状不对时不命中', () => {
  const options = reviewRequest({ kind: 'tool-call', name: 'read', arguments: '{}' })
  assert.equal(matchesWhitelist({ whitelist: [], toolWhitelist: [] }, options), false)
  assert.equal(matchesWhitelist({ toolWhitelist: ['read'] }, { messages: [] }), false)
  assert.equal(matchesWhitelist({ toolWhitelist: ['read'] }, {}), false)
  assert.equal(matchesWhitelist({ toolWhitelist: ['read'], whitelist: SAMPLE_RULES }, reviewRequest({ kind: 'user-message' })), false)
})
