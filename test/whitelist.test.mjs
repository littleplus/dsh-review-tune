import test from 'node:test'
import assert from 'node:assert/strict'

import { matchWhitelist, pendingCallOf, pendingCommandOf, shellCommandOf } from '../lib/whitelist.js'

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

test('白名单按搜索语义逐条匹配', () => {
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
