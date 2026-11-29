import test from 'node:test'
import assert from 'node:assert/strict'

import { apply as hostApply } from '../index.js'
import { MANIFEST, NAMESPACE } from '../lib/panel-service.js'

/** 造一个够用的宿主 ctx 桩，只实现本插件用到的接口。 */
function hostContext() {
  const listeners = {}
  const provided = {}
  const warnings = []
  return {
    listeners,
    provided,
    warnings,
    ctx: {
      // 真实宿主里 `inject = ['llm']` 会把它注入到 ctx.llm。
      llm: {
        listProviders: () => [],
        listModels: async () => [],
        resolveModelInfo: async () => ({}),
      },
      get: (name) => (name === 'logger' ? { warn: (message) => warnings.push(message) } : undefined),
      on: (name, listener) => {
        listeners[name] = listener
        return () => {}
      },
      effect: (fn) => fn(),
      provide: (name, value) => {
        provided[name] = value
      },
      inject: (names, callback) => {
        assert.deepEqual(names, ['typert'])
        callback({ effect: (fn) => fn(), typert: { register: () => () => {} } })
      },
    },
  }
}

test('宿主 apply 注册 llm/stream 监听器与面板服务', () => {
  const { ctx, listeners, provided } = hostContext()
  hostApply(ctx, {
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high', whitelist: ['^git status$'] },
  })

  assert.equal(typeof listeners['llm/stream'], 'function')
  const service = provided[NAMESPACE]
  assert.ok(service !== null && typeof service === 'object')
  for (const method of ['state', 'efforts', 'save', 'reset']) {
    assert.equal(typeof service[method], 'function', `缺少 ${method}`)
  }
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, NAMESPACE)
})

test('白名单里含分隔符的旧规则在加载时 warn', () => {
  const { ctx, warnings } = hostContext()
  hostApply(ctx, { autoReview: { provider: 'new', model: 'deepseek-flash', whitelist: ['^cd x && go build$'] } })

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /按子命令匹配后不会再生效/)
  assert.match(warnings[0], /\^cd x && go build\$/)
})

test('没有 configEditor 时面板读写给出明确错误', async () => {
  const { ctx, provided } = hostContext()
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  await assert.rejects(() => service.save({ autoReview: {}, compact: {}, whitelist: '' }), /configEditor 不可用/)
  await assert.rejects(() => service.reset(), /configEditor 不可用/)

  // state() 不依赖 configEditor，仍能返回只读快照。
  const state = await service.state()
  assert.equal(state.editable, false)
  assert.equal(state.config.autoReview, null)
  assert.deepEqual(state.providers, [])
  assert.equal(typeof state.snippet, 'string')
})

test('保存会校验并写回两节配置', async () => {
  const { ctx, provided } = hostContext()
  const written = []
  const editor = {
    documentPath: 'C:/profile/cordis.patch.yml',
    entries: () => [{ options: { id: 'review-tune', config: {} } }],
    edit: async (entry, change) => {
      written.push(change(entry.options.config, {}))
    },
  }
  ctx.get = (name) => (name === 'configEditor' ? editor : name === 'logger' ? { warn() {} } : undefined)
  ctx.llm = {
    listProviders: () => [{ id: 'new', name: 'New' }],
    listModels: async () => [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'high' }] } }),
  }
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  // 白名单有非法正则时整体拒绝，不落盘。
  await assert.rejects(
    () =>
      service.save({
        autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high' },
        compact: { provider: 'new', model: 'deepseek-flash', reasoningEffort: '' },
        whitelist: '^git status$\n\n[bad',
      }),
    /正则无法编译/,
  )
  assert.equal(written.length, 0)

  await service.save({
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high' },
    compact: { provider: 'new', model: 'deepseek-flash', reasoningEffort: '' },
    whitelist: '^git status$',
  })
  assert.deepEqual(written.at(-1), {
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high', whitelist: ['^git status$'] },
    compact: { provider: 'new', model: 'deepseek-flash' },
  })

  // 默认档位（空串）不写入 reasoningEffort。
  await service.save({
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: '' },
    compact: { provider: 'new', model: 'deepseek-flash', reasoningEffort: '' },
    whitelist: '',
  })
  assert.deepEqual(written.at(-1), {
    autoReview: { provider: 'new', model: 'deepseek-flash' },
    compact: { provider: 'new', model: 'deepseek-flash' },
  })
})

test('恢复默认写回空配置', async () => {
  const { ctx, provided } = hostContext()
  const written = []
  const editor = {
    documentPath: 'C:/profile/cordis.patch.yml',
    entries: () => [{ options: { id: 'review-tune', config: {} } }],
    edit: async (entry, change) => {
      written.push(change(entry.options.config, {}))
    },
  }
  ctx.get = (name) => (name === 'configEditor' ? editor : name === 'logger' ? { warn() {} } : undefined)
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  await service.reset()
  assert.deepEqual(written, [{}])
})

test('宿主 MANIFEST 与面板方法一一对应', () => {
  const methods = MANIFEST.invocations.map((invocation) => invocation.method).sort()
  assert.deepEqual(methods, ['efforts', 'reset', 'save', 'state'])
  for (const invocation of MANIFEST.invocations) {
    assert.equal(invocation.service, NAMESPACE)
    assert.equal(invocation.namespace, NAMESPACE)
  }
})

test('客户端描述符与宿主 MANIFEST 完全一致', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(config) {
        loaded = config
      },
    },
  }
  const reactStub = {
    createElement: () => null,
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  await import('../client.js')
  assert.equal(loaded.id, 'dsh-review-tune')

  const plugin = loaded.factory(() => reactStub)
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote'])

  let contribution
  const registrations = []
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    remote: {
      $mount: (value) => {
        contribution = value
        return Promise.resolve()
      },
    },
    get: () => undefined,
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)

  const hostIds = MANIFEST.invocations.map((invocation) => invocation.id).sort()
  const clientIds = contribution.descriptors.map((descriptor) => descriptor.id).sort()
  assert.deepEqual(clientIds, hostIds)

  const hostMethods = MANIFEST.invocations.map((invocation) => invocation.method).sort()
  const clientMethods = contribution.descriptors.map((descriptor) => descriptor.method).sort()
  assert.deepEqual(clientMethods, hostMethods)

  // 每个入参都必须有 strict codec：客户端的 $mount 只认这个。
  for (const descriptor of contribution.descriptors) {
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
  }

  assert.deepEqual(
    registrations.map((entry) => entry.options.name),
    ['sidebar.panellist', 'main'],
  )
  assert.equal(registrations[0].options.id, 'review-tune')
  assert.equal(registrations[1].options.key, 'review-tune')
})
