import test from 'node:test'
import assert from 'node:assert/strict'

import { matchCommand, matchWhitelist, pendingCallOf, pendingCommandOf, pendingShellCommandOf, shellCommandOf } from '../lib/whitelist.js'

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

test('shell 命令取自参数的 command 字段', () => {
  assert.equal(shellCommandOf('pwsh', '{"command":"git status","description":"x"}'), 'git status')
  assert.equal(shellCommandOf('bash', { command: 'ls -la' }), 'ls -la')
})

test('非 shell 工具不产生命令文本', () => {
  assert.equal(shellCommandOf('read', '{"file_path":"a.txt"}'), undefined)
  assert.equal(shellCommandOf('write', { file_path: 'a', content: 'x' }), undefined)
})

test('带 command 字段的第三方工具也算 shell 命令', () => {
  assert.equal(shellCommandOf('mcp__shell__run', '{"command":"npm test"}'), 'npm test')
})

test('shell 工具允许裸字符串参数', () => {
  assert.equal(shellCommandOf('bash', 'echo hi'), 'echo hi')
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

test('matchWhitelist 保持整串搜索语义（未知 shell 的回退路径）', () => {
  const rules = [
    { source: '^git status\\b', regex: /^git status\b/ },
    { source: 'npm test', regex: /npm test/ },
  ]
  assert.equal(matchWhitelist(rules, 'git status --short'), 0)
  assert.equal(matchWhitelist(rules, 'cd x && npm test -- --watch'), 1)
  assert.equal(matchWhitelist(rules, 'rm -rf /'), -1)
  assert.equal(matchWhitelist(rules, undefined), -1)
  assert.equal(matchWhitelist([], 'git status'), -1)
})

test('待审调用同时给出工具名与命令文本', () => {
  const options = reviewRequest({ kind: 'tool-call', name: 'pwsh', arguments: '{"command":"git diff"}' })
  assert.deepEqual(pendingShellCommandOf(options), { name: 'pwsh', command: 'git diff' })
  assert.equal(pendingShellCommandOf(reviewRequest({ kind: 'tool-call', name: 'read', arguments: '{"file_path":"a"}' })), undefined)
  assert.equal(pendingShellCommandOf({ messages: [] }), undefined)
})

/** 把源码列表编成规则，方便用例直接写正则源。 */
function compile(sources) {
  return sources.map((source) => ({ source, regex: new RegExp(source) }))
}

test('复合命令按子命令 AND 匹配：每段都命中才白名单', () => {
  const rules = compile(['^cd [^;&|]+$', '^go build \\./\\.\\.\\.$', '^npm run build$'])
  assert.equal(matchCommand(rules, { name: 'pwsh', command: 'cd E:\\Project\\x && go build ./...' }), true)
  assert.equal(matchCommand(rules, { name: 'bash', command: 'cd /tmp ; npm run build' }), true)
  assert.equal(matchCommand(rules, { name: 'pwsh', command: 'cd E:\\Project\\x && go test ./...' }), false)
})

test('前缀规则不再放行链式命令', () => {
  const rules = compile(['^git status\\b'])
  assert.equal(matchCommand(rules, { name: 'bash', command: 'git status --short' }), true)
  assert.equal(matchCommand(rules, { name: 'bash', command: 'git status && del /s /q C:\\temp' }), false)
  assert.equal(matchCommand(rules, { name: 'bash', command: 'git status; rm -rf /' }), false)
})

test('不可切分的命令即使整串命中也不白名单', () => {
  const rules = compile(['^git status'])
  assert.equal(matchCommand(rules, { name: 'bash', command: 'git status | sh' }), false)
  assert.equal(matchCommand(rules, { name: 'bash', command: 'git status\necho x' }), false)
})

test('不认识的 shell 工具退回整串匹配', () => {
  const rules = compile(['^npm run build$'])
  assert.equal(matchCommand(rules, { name: 'mcp__shell__run', command: 'npm run build' }), true)
  assert.equal(matchCommand(rules, { name: 'mcp__shell__run', command: 'cd x && npm run build' }), false)
})

test('空规则或空命令不命中', () => {
  assert.equal(matchCommand([], { name: 'bash', command: 'git status' }), false)
  assert.equal(matchCommand(compile(['.*']), { name: 'bash', command: '' }), false)
})
