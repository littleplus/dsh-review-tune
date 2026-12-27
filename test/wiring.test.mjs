import test from 'node:test'
import assert from 'node:assert/strict'

import { apply as hostApply } from '../index.js'
import { MANIFEST, NAMESPACE, formatWhitelistYaml, parseWhitelistYaml } from '../lib/panel-service.js'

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

test('宿主 apply 注册 llm/stream 监听器与面板服务，并在 state 返回白名单视图', async () => {
  const { ctx, listeners, provided, warnings } = hostContext()
  hostApply(ctx, {
    autoReview: {
      whitelist: [{ cmd: 'git', sub: 'status', flags: { '-s': true } }],
      toolWhitelist: ['read', 'glob'],
    },
  })

  assert.equal(warnings.length, 0)
  assert.equal(typeof listeners['llm/stream'], 'function')
  const service = provided[NAMESPACE]
  assert.ok(service !== null && typeof service === 'object')
  for (const method of ['state', 'efforts', 'save', 'reset']) {
    assert.equal(typeof service[method], 'function', `缺少 ${method}`)
  }
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, NAMESPACE)

  const snap = await service.state()
  assert.equal(typeof snap.config.autoReview.whitelistYaml, 'string')
  assert.match(snap.config.autoReview.whitelistYaml, /cmd: git/)
  assert.match(snap.config.autoReview.whitelistYaml, /sub: status/)
  assert.deepEqual(snap.config.autoReview.toolWhitelist, ['read', 'glob'])
  assert.equal(snap.config.autoReview.provider, undefined)
  assert.equal(snap.config.autoReview.model, undefined)
  assert.equal(snap.config.autoReview.reasoningEffort, undefined)
})

test('旧审查模型字段在加载时触发配置错误告警并暴露给面板，白名单继续生效', async () => {
  const { ctx, provided, warnings } = hostContext()
  hostApply(ctx, {
    autoReview: {
      provider: 'demo',
      model: 'fast-model',
      reasoningEffort: 'high',
      whitelist: [{ cmd: 'git', sub: 'status' }],
      toolWhitelist: ['read'],
    },
  })

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /不再生效/)
  assert.match(warnings[0], /auxiliary-model-auto-review/)

  const snap = await provided[NAMESPACE].state()
  assert.equal(snap.errors.length, 3)
  for (const error of snap.errors) {
    assert.equal(error.scope, 'autoReview')
    assert.match(error.message, /不再生效/)
  }
  assert.match(snap.config.autoReview.whitelistYaml, /cmd: git/)
  assert.deepEqual(snap.config.autoReview.toolWhitelist, ['read'])
  assert.equal(snap.config.autoReview.provider, undefined)
})

test('旧版正则白名单在加载时触发配置错误告警并暴露给面板', async () => {
  const { ctx, provided, warnings } = hostContext()
  hostApply(ctx, {
    autoReview: { whitelist: ['^cd x && go build$'] },
  })

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /不再兼容纯正则字符串/)

  const snap = await provided[NAMESPACE].state()
  assert.equal(snap.errors.length, 1)
  assert.match(snap.errors[0].message, /whitelist\[0\].*不再兼容纯正则字符串/)
  assert.equal(snap.config.autoReview.whitelistYaml, '')
})

test('没有 configEditor 时面板读写给出明确错误', async () => {
  const { ctx, provided } = hostContext()
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  await assert.rejects(() => service.save({ compact: {}, whitelist: '', toolWhitelist: '' }), /configEditor 不可用/)
  await assert.rejects(() => service.reset(), /configEditor 不可用/)

  // state() 不依赖 configEditor，仍能返回只读快照。
  const state = await service.state()
  assert.equal(state.editable, false)
  assert.equal(state.config.autoReview, null)
  assert.deepEqual(state.providers, [])
  assert.equal(typeof state.snippet, 'string')
  assert.match(state.snippet, /cmd: go/)
  assert.match(state.snippet, /toolWhitelist:/)
  // 快照片段不再带旧审查模型字段。
  assert.doesNotMatch(state.snippet, /autoReview:\n\s+(provider|model|reasoningEffort):/)
})

test('保存会解析并严格校验白名单再写回压缩配置与白名单', async () => {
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
    listProviders: () => [{ id: 'demo', name: 'Demo' }],
    listModels: async () => [{ id: 'fast-model', name: 'fast-model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'high' }] } }),
  }
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  // 每次只改一个字段，其余用固定基线。
  const payload = (patch) => ({
    compact: { provider: 'demo', model: 'fast-model', reasoningEffort: '' },
    whitelist: '',
    toolWhitelist: '',
    ...patch,
  })

  // YAML 语法错误拒绝保存。
  await assert.rejects(() => service.save(payload({ whitelist: '- cmd: [unclosed' })), /白名单 YAML 语法错误/)
  // 顶层非数组拒绝保存。
  await assert.rejects(() => service.save(payload({ whitelist: 'cmd: git' })), /白名单顶层必须是规则数组/)
  // 旧正则字符串拒绝保存。
  await assert.rejects(() => service.save(payload({ whitelist: "- '^git status$'" })), /不再兼容纯正则字符串/)
  // 规则内非法正则拒绝保存。
  await assert.rejects(() => service.save(payload({ whitelist: "- cmd: git\n  args:\n    allow: '/([/'" })), /正则无法编译/)
  // 工具名清单里的 shell 工具、正则写法与一行多个名称都拒绝保存。
  await assert.rejects(() => service.save(payload({ toolWhitelist: 'read\nbash\n' })), /不能是 shell 工具/)
  await assert.rejects(() => service.save(payload({ toolWhitelist: '/^read/i\n' })), /只支持精确工具名/)
  await assert.rejects(() => service.save(payload({ toolWhitelist: 'read glob\n' })), /含空白/)
  // compact 目标仍必须合法。
  await assert.rejects(() => service.save(payload({ compact: { provider: '', model: 'fast-model', reasoningEffort: '' } })), /请选择 provider/)
  await assert.rejects(() => service.save(payload({ compact: { provider: 'demo', model: 'missing', reasoningEffort: '' } })), /不在 demo 的模型列表里/)
  await assert.rejects(() => service.save(payload({ compact: { provider: 'demo', model: 'fast-model', reasoningEffort: 'max' } })), /不支持思考强度 max/)
  assert.equal(written.length, 0)

  const validYaml = [
    '- cmd: git',
    '  sub: status',
    '  flags:',
    '    -s: true',
    "- cmd: [cd, Set-Location]",
    '  args:',
    '    min: 1',
    '    max: 1',
    "    allow: '/^[^;&|<>]+$/'"
  ].join('\n')

  // 工具名清单：逐行 trim、忽略空行、去重后落盘。
  await service.save(payload({ whitelist: validYaml, toolWhitelist: ' read \n\n glob \nread\n' }))
  assert.deepEqual(written.at(-1), {
    autoReview: {
      whitelist: [
        { cmd: 'git', sub: 'status', flags: { '-s': true } },
        { cmd: ['cd', 'Set-Location'], args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
      ],
      toolWhitelist: ['read', 'glob'],
    },
    compact: { provider: 'demo', model: 'fast-model' },
  })

  // 纯注释 YAML 与空文本均不写 autoReview 字段，默认档位不写 reasoningEffort。
  await service.save(
    payload({
      whitelist: '# 暂不启用白名单\n',
      toolWhitelist: '\n  \n',
    }),
  )
  assert.deepEqual(written.at(-1), {
    compact: { provider: 'demo', model: 'fast-model' },
  })
})

test('保存空清单会整体替换已存在的白名单、工具名单与旧审查模型字段', async () => {
  const { ctx, provided } = hostContext()
  const written = []
  const editor = {
    documentPath: 'C:/profile/cordis.patch.yml',
    entries: () => [
      {
        options: {
          id: 'review-tune',
          config: {
            autoReview: {
              provider: 'old',
              model: 'old',
              reasoningEffort: 'low',
              whitelist: [{ cmd: 'git', sub: 'status' }],
              toolWhitelist: ['write'],
            },
            compact: { provider: 'old', model: 'old', reasoningEffort: 'low' },
          },
        },
      },
    ],
    edit: async (entry, change) => {
      written.push(change(entry.options.config, {}))
    },
  }
  ctx.get = (name) => (name === 'configEditor' ? editor : name === 'logger' ? { warn() {} } : undefined)
  ctx.llm = {
    listProviders: () => [{ id: 'demo', name: 'Demo' }],
    listModels: async () => [{ id: 'fast-model', name: 'fast-model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
  }
  hostApply(ctx, undefined)
  const service = provided[NAMESPACE]

  await service.save({
    compact: { provider: 'demo', model: 'fast-model', reasoningEffort: '' },
    whitelist: '',
    toolWhitelist: '',
  })

  // 旧的 whitelist / toolWhitelist / 审查模型字段都被整份替换掉，不做字段级合并。
  assert.deepEqual(written.at(-1), {
    compact: { provider: 'demo', model: 'fast-model' },
  })
})

test('YAML 序列化与反序列化往返不折断长正则', () => {
  const longRegex = '/^[A-Za-z0-9_./:-]+(?:-[A-Za-z0-9_./:-]+){0,20}$/'
  const parsed = parseWhitelistYaml(`- cmd: go\n  sub: test\n  args:\n    allow: '${longRegex}'\n`)
  const yamlText = formatWhitelistYaml(parsed)
  assert.equal(yamlText.includes(longRegex), true)
  const again = parseWhitelistYaml(yamlText)
  assert.deepEqual(again[0].raw, parsed[0].raw)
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

  // 宿主与客户端的类型符号必须一致（strict codec 以 typeSymbol 对齐）。
  const symbolsOf = (invocations) =>
    Object.fromEntries(
      invocations
        .filter((invocation) => (invocation.parameters ?? []).length > 0)
        .map((invocation) => [invocation.id, invocation.parameters[0].codec.typeSymbol]),
    )
  assert.deepEqual(symbolsOf(contribution.descriptors), symbolsOf(MANIFEST.invocations))

  // SavePayload 两侧都必须接受完整载荷、拒绝缺失或类型错误的 toolWhitelist。
  const hostSave = MANIFEST.invocations.find((invocation) => invocation.method === 'save').parameters[0].codec.create()
  const clientSave = contribution.descriptors.find((descriptor) => descriptor.method === 'save').parameters[0].codec.create()
  const validPayload = {
    compact: { provider: 'demo', model: 'fast-model', reasoningEffort: '' },
    whitelist: '- cmd: git',
    toolWhitelist: 'read\nglob',
  }
  assert.deepEqual(hostSave.parse(validPayload), validPayload)
  assert.deepEqual(clientSave.parse(validPayload), validPayload)
  for (const codec of [hostSave, clientSave]) {
    assert.throws(() => codec.parse({ ...validPayload, toolWhitelist: undefined }), /toolWhitelist 必须是字符串/)
    assert.throws(() => codec.parse({ ...validPayload, toolWhitelist: ['read'] }), /toolWhitelist 必须是字符串/)
    assert.throws(() => codec.parse({ ...validPayload, whitelist: undefined }), /whitelist 必须是字符串/)
    assert.throws(() => codec.parse({ ...validPayload, compact: undefined }), /compact 必须是对象/)
  }

  assert.deepEqual(
    registrations.map((entry) => entry.options.name),
    ['sidebar.panellist', 'main'],
  )
  assert.equal(registrations[0].options.id, 'review-tune')
  assert.equal(registrations[1].options.key, 'review-tune')
})
