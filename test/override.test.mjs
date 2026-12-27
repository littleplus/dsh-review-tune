import test from 'node:test'
import assert from 'node:assert/strict'

import { compileRule } from '../lib/rule.js'
import { createStreamListener } from '../lib/override.js'

/** 编译一组结构体白名单规则。 */
function rulesOf(rawList) {
  return rawList.map((raw, index) => {
    const compiled = compileRule(raw, `rule[${index}]`)
    assert.equal(compiled.ok, true, compiled.message)
    return compiled.rule
  })
}

/** 一条 auto review 风格的请求（最后一条是待审调用）。 */
function reviewRequest(command, extra = {}) {
  return {
    purpose: 'auto-review',
    provider: 'demo',
    model: 'mini',
    temperature: 0,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'ENVIRONMENT\n{}' }] },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: JSON.stringify({ kind: 'tool-call', role: 'fact', mode: 'native', name: 'pwsh', arguments: JSON.stringify({ command }) }),
          },
        ],
      },
    ],
    ...extra,
  }
}

/** 一条任意工具名的 auto review 风格请求（用于工具名白名单）。 */
function toolRequest(name, args, extra = {}) {
  return {
    purpose: 'auto-review',
    provider: 'demo',
    model: 'mini',
    temperature: 0,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'ENVIRONMENT\n{}' }] },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: JSON.stringify({ kind: 'tool-call', role: 'fact', mode: 'native', name, arguments: JSON.stringify(args) }),
          },
        ],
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
      whitelist: rulesOf([{ cmd: 'git', sub: 'status', flags: { '--short': true } }]),
      toolWhitelist: [],
    },
    compact: null,
  }
  const listener = listenerFor(config)
  const chunks = await collect(listener.call(runtime, reviewRequest('git status --short 2>&1'), () => downstream()))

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

test('工具名白名单命中时合成 low+allow，且不发模型请求', async () => {
  const runtime = fakeRuntime()
  const config = {
    autoReview: {
      whitelist: [],
      toolWhitelist: ['read', 'glob'],
    },
    compact: null,
  }
  const chunks = await collect(listenerFor(config).call(runtime, toolRequest('read', { file_path: 'a.txt' }), () => downstream()))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '{"risk":"low","decision":"allow"}' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(runtime.calls.length, 0)
})

test('autoReview 白名单未命中时原样放行，不改写审查模型路由', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: {
      whitelist: rulesOf([{ cmd: 'git', sub: 'status' }]),
      toolWhitelist: ['read'],
    },
    compact: null,
  }
  const options = toolRequest('write', { file_path: 'a', content: 'x' })
  const chunks = await collect(listenerFor(config).call(runtime, options, () => downstream()))

  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
  assert.equal(options.provider, 'demo')
  assert.equal(options.model, 'mini')
  assert.equal(options.reasoningEffort, undefined)
})

test('工具名白名单与命令白名单同时配置时各管各的', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: {
      whitelist: rulesOf([{ cmd: 'git', sub: 'status' }]),
      toolWhitelist: ['read'],
    },
    compact: null,
  }
  const listener = listenerFor(config)

  // 工具名命中：直接 allow。
  const allowed = await collect(listener.call(runtime, toolRequest('read', {}), () => downstream()))
  assert.equal(allowed[1].block.text, '{"risk":"low","decision":"allow"}')

  // 工具名未命中，但命令规则命中：也 allow。
  const commandAllowed = await collect(listener.call(runtime, reviewRequest('git status'), () => downstream()))
  assert.equal(commandAllowed[1].block.text, '{"risk":"low","decision":"allow"}')

  // 两层都没命中：原样交给下游评审，不产生模型改写。
  const chunks = await collect(listener.call(runtime, reviewRequest('git push'), () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})

test('冻结的请求对象（模拟准备好的调用）命中白名单时也能合成 allow', async () => {
  const runtime = fakeRuntime()
  const config = {
    autoReview: {
      whitelist: rulesOf([{ cmd: 'git', sub: 'status' }]),
      toolWhitelist: [],
    },
    compact: null,
  }
  const options = reviewRequest('git status')
  Object.freeze(options)
  Object.freeze(options.messages)
  const chunks = await collect(listenerFor(config).call(runtime, options, () => downstream()))
  assert.equal(chunks[1].block.text, '{"risk":"low","decision":"allow"}')
  assert.equal(runtime.calls.length, 0)
})

test('复合命令与管道每段都命中白名单时合成 allow，不发模型请求', async () => {
  const runtime = fakeRuntime()
  const config = {
    autoReview: {
      whitelist: rulesOf([
        { cmd: 'cd', args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
        { cmd: 'go', sub: 'build', args: { min: 1, max: 1, allow: './...' } },
        { cmd: 'Select-Object', shell: 'powershell', flags: { '-First': '/^\\d+$/' } },
      ]),
      toolWhitelist: [],
    },
    compact: null,
  }
  const chunks = await collect(
    listenerFor(config).call(runtime, reviewRequest('cd E:\\Project\\x && go build ./... | Select-Object -First 5'), () => downstream()),
  )

  assert.equal(chunks[1].block.text, '{"risk":"low","decision":"allow"}')
  assert.equal(runtime.calls.length, 0)
})

test('写文件重定向或有一段未命中时照常评审', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: {
      whitelist: rulesOf([
        { cmd: 'cd', args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
        { cmd: 'go', sub: 'build', args: { min: 1, max: 1, allow: './...' } },
      ]),
      toolWhitelist: [],
    },
    compact: null,
  }
  const chunks1 = await collect(
    listenerFor(config).call(runtime, reviewRequest('cd E:\\Project\\x && go build ./... > out.log'), () => downstream()),
  )
  const chunks2 = await collect(
    listenerFor(config).call(runtime, reviewRequest('cd E:\\Project\\x && go build ./... && npm publish'), () => downstream()),
  )
  assert.equal(chunks1[0].marker, 'next')
  assert.equal(chunks2[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})

test('compact 请求仍被改写，并保留其它字段', async () => {
  const runtime = fakeRuntime(['medium'])
  const config = {
    autoReview: null,
    compact: { provider: 'demo', model: 'other-model', reasoningEffort: 'medium' },
  }
  const options = { purpose: 'compaction', provider: 'demo', model: 'mini', messages: [], maxTokens: 8000, temperature: 0, sessionId: 's1' }
  await collect(listenerFor(config).call(runtime, options, () => downstream()))

  assert.equal(runtime.calls.length, 1)
  const sent = runtime.calls[0]
  assert.equal(sent.provider, 'demo')
  assert.equal(sent.model, 'other-model')
  assert.equal(sent.reasoningEffort, 'medium')
  assert.equal(sent.maxTokens, 8000)
  assert.equal(sent.temperature, 0)
  assert.equal(sent.sessionId, 's1')
  assert.equal(sent.purpose, 'compaction')
  assert.equal(sent.messages, options.messages)
  // 原请求对象不被修改。
  assert.equal(options.model, 'mini')
})

test('compact 配置的档位不被模型支持时丢弃档位并警告', async () => {
  const warnings = []
  const runtime = fakeRuntime([])
  const config = {
    autoReview: null,
    compact: { provider: 'demo', model: 'other-model', reasoningEffort: 'max' },
  }
  const listener = listenerFor(config, (message) => warnings.push(message))
  await collect(listener.call(runtime, { purpose: 'compaction', provider: 'demo', model: 'mini', messages: [] }, () => downstream()))

  assert.equal(runtime.calls.length, 1)
  assert.equal(runtime.calls[0].model, 'other-model')
  assert.equal(runtime.calls[0].reasoningEffort, undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /不支持思考强度 max/)
})

test('compact 改写结果再次进入监听器时不会递归', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: null,
    compact: { provider: 'demo', model: 'other-model', reasoningEffort: 'high' },
  }
  const listener = listenerFor(config)
  await collect(listener.call(runtime, { purpose: 'compaction', provider: 'demo', model: 'mini', messages: [] }, () => downstream()))
  const rewritten = runtime.calls[0]

  const chunks = await collect(listener.call(runtime, rewritten, () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 1)
})

test('compact 路由已经一致时直接放行，不做无意义改写', async () => {
  const runtime = fakeRuntime(['high'])
  const config = {
    autoReview: null,
    compact: { provider: 'demo', model: 'mini', reasoningEffort: 'high' },
  }
  const options = { purpose: 'compaction', provider: 'demo', model: 'mini', reasoningEffort: 'high', messages: [] }
  const chunks = await collect(listenerFor(config).call(runtime, options, () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})

test('没有配置时原样放行', async () => {
  const runtime = fakeRuntime()
  const chunks = await collect(listenerFor({ autoReview: null, compact: null }).call(runtime, reviewRequest('ls'), () => downstream()))
  assert.equal(chunks[0].marker, 'next')
  assert.equal(runtime.calls.length, 0)
})
