import test from 'node:test'
import assert from 'node:assert/strict'

import { createStreamListener } from '../lib/override.js'

/** 一条 auto review 风格的请求（最后一条是待审调用）。 */
function reviewRequest(command, extra = {}) {
  return {
    purpose: 'auto-review',
    provider: 'new',
    model: 'mini',
    temperature: 0,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'ENVIRONMENT\n{}' }] },
      {
        role: 'user',
        content: [{ type: 'text', text: JSON.stringify({ kind: 'tool-call', name: 'pwsh', arguments: JSON.stringify({ command }) }) }],
      },
    ],
    ...extra,
  }
}

/** 记录改写后真正发出去的请求。 */
function fakeRuntime(efforts = ['high']) {
  const calls = []
  return {
    calls,
    async resolveModelInfo() {
      return { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } }
    },
    async *stream(options) {
      calls.push(options)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** 下游 next 的标记块，用来判断有没有走到原请求。 */
function downstream() {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' }, marker: 'next' }
  })()
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function listenerFor(config, warn = () => {}) {
  return createStreamListener({ readConfig: () => config, warn })
}

test('非目标 purpose 原样放行', async () => {
  const runtime = fakeRuntime()
  const listener = listenerFor({ autoReview: null, compact: null })
  const chunks = await collect(listener.call(runtime, { purpose: 'agent' }, () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})

test('白名单命中时合成 low+allow，且不发模型请求', async () => {
  const runtime = fakeRuntime()
  const config = {
    autoReview: {
      provider: 'new',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: [{ source: '^git status\\b', regex: /^git status\b/ }],
    },
    compact: null,
  }
  const listener = listenerFor(config)
  const chunks = await collect(listener.call(runtime, reviewRequest('git status --short'), () => downstream()))

  assert.equal(chunks.length, 3)
  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(chunks[1], {
    type: 'block-end',
    index: 0,
    block: { type: 'text', text: '{"risk":"low","decision":"allow"}' },
  })
  assert.deepEqual(chunks[2], { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(runtime.calls.length, 0)
})

test('复合命令每段都命中白名单时合成 allow，不发模型请求', async () => {
  const runtime = fakeRuntime()
  const config = {
    autoReview: {
      provider: 'new',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: [
        { source: '^cd [^;&|]+$', regex: /^cd [^;&|]+$/ },
        { source: '^go build \\./\\.\\.\\.$', regex: /^go build \.\/\.\.\.$/ },
      ],
    },
    compact: null,
  }
  const chunks = await collect(
    listenerFor(config).call(runtime, reviewRequest('cd E:\\Project\\x && go build ./...'), () => downstream()),
  )

  assert.equal(chunks[1].block.text, '{"risk":"low","decision":"allow"}')
  assert.equal(runtime.calls.length, 0)
})

test('复合命令有一段未命中时照常评审', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: {
      provider: 'new',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: [
        { source: '^cd [^;&|]+$', regex: /^cd [^;&|]+$/ },
        { source: '^go build \\./\\.\\.\\.$', regex: /^go build \.\/\.\.\.$/ },
      ],
    },
    compact: null,
  }
  await collect(
    listenerFor(config).call(runtime, reviewRequest('cd E:\\Project\\x && go build ./... && npm publish'), () => downstream()),
  )

  assert.equal(runtime.calls.length, 1)
})

test('白名单未命中时改写路由并保留其它字段', async () => {
  const runtime = fakeRuntime(['high', 'low'])
  const config = {
    autoReview: {
      provider: 'new',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: [{ source: '^git status\\b', regex: /^git status\b/ }],
    },
    compact: null,
  }
  const options = reviewRequest('rm -rf build')
  const listener = listenerFor(config)
  await collect(listener.call(runtime, options, () => downstream()))

  assert.equal(runtime.calls.length, 1)
  const sent = runtime.calls[0]
  assert.equal(sent.provider, 'new')
  assert.equal(sent.model, 'deepseek-flash')
  assert.equal(sent.reasoningEffort, 'high')
  assert.equal(sent.temperature, 0)
  assert.equal(sent.purpose, 'auto-review')
  assert.equal(sent.messages, options.messages)
  // 原请求对象不被修改。
  assert.equal(options.model, 'mini')
})

test('模型不支持配置的档位时丢弃档位并警告', async () => {
  const warnings = []
  const runtime = fakeRuntime([])
  const config = {
    autoReview: { provider: 'new', model: 'mini', reasoningEffort: 'max', whitelist: [] },
    compact: null,
  }
  const listener = listenerFor(config, (message) => warnings.push(message))
  await collect(listener.call(runtime, reviewRequest('ls'), () => downstream()))

  assert.equal(runtime.calls[0].reasoningEffort, undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /不支持思考强度 max/)
})

test('改写结果再次进入监听器时不会递归', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high', whitelist: [] },
    compact: null,
  }
  const listener = listenerFor(config)
  await collect(listener.call(runtime, reviewRequest('ls'), () => downstream()))
  const rewritten = runtime.calls[0]

  const chunks = await collect(listener.call(runtime, rewritten, () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 1)
})

test('路由已经一致时直接放行，不做无意义改写', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: { provider: 'new', model: 'mini', reasoningEffort: 'high', whitelist: [] },
    compact: null,
  }
  const options = reviewRequest('ls', { reasoningEffort: 'high' })
  const chunks = await collect(listenerFor(config).call(runtime, options, () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})

test('compact 请求同样被改写', async () => {
  const runtime = fakeRuntime(['medium'])
  const config = {
    autoReview: null,
    compact: { provider: 'new', model: 'glm-5.3', reasoningEffort: 'medium', whitelist: [] },
  }
  const options = { purpose: 'compaction', provider: 'new', model: 'mini', messages: [], maxTokens: 8000 }
  await collect(listenerFor(config).call(runtime, options, () => downstream()))

  assert.equal(runtime.calls[0].model, 'glm-5.3')
  assert.equal(runtime.calls[0].reasoningEffort, 'medium')
  assert.equal(runtime.calls[0].maxTokens, 8000)
})

test('没有配置时原样放行', async () => {
  const runtime = fakeRuntime()
  const chunks = await collect(listenerFor({ autoReview: null, compact: null }).call(runtime, reviewRequest('ls'), () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})
