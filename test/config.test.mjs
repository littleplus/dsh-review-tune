import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig, toRawConfig } from '../lib/config.js'

test('缺省配置不覆盖任何用途', () => {
  const state = normalizeConfig(undefined)
  assert.equal(state.autoReview, null)
  assert.equal(state.compact, null)
  assert.deepEqual(state.errors, [])
})

test('autoReview 只归一化两份白名单，不包含审查模型字段', () => {
  const state = normalizeConfig({
    autoReview: {
      whitelist: [
        { cmd: 'git', sub: 'status', flags: { '-s': true, '--short': true } },
        { cmd: ['cd', 'Set-Location'], args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
      ],
      toolWhitelist: ['read', 'glob'],
    },
  })
  assert.equal(state.errors.length, 0)
  assert.deepEqual(Object.keys(state.autoReview).sort(), ['toolWhitelist', 'whitelist'])
  assert.equal(state.autoReview.provider, undefined)
  assert.equal(state.autoReview.model, undefined)
  assert.equal(state.autoReview.reasoningEffort, undefined)
  assert.equal(state.autoReview.whitelist.length, 2)
  assert.deepEqual(state.autoReview.whitelist[0].cmd, ['git'])
  assert.deepEqual(state.autoReview.whitelist[0].sub, ['status'])
  assert.deepEqual(state.autoReview.whitelist[1].cmd, ['cd', 'Set-Location'])
  assert.deepEqual(state.autoReview.toolWhitelist, ['read', 'glob'])
  assert.equal(state.compact, null)
})

test('autoReview 旧审查模型字段报错并被忽略，白名单仍继续生效', () => {
  const state = normalizeConfig({
    autoReview: {
      provider: 'demo',
      model: 'fast-model',
      reasoningEffort: 'high',
      whitelist: [{ cmd: 'git', sub: 'status' }],
      toolWhitelist: ['read'],
    },
  })
  assert.equal(state.autoReview.provider, undefined)
  assert.equal(state.autoReview.model, undefined)
  assert.equal(state.autoReview.reasoningEffort, undefined)
  assert.equal(state.autoReview.whitelist.length, 1)
  assert.deepEqual(state.autoReview.toolWhitelist, ['read'])
  assert.equal(state.errors.length, 3)
  for (const error of state.errors) {
    assert.equal(error.scope, 'autoReview')
    assert.match(error.message, /不再生效/)
    assert.match(error.message, /auxiliary-model-auto-review/)
  }
  assert.match(state.errors[0].message, /^provider /)
  assert.match(state.errors[1].message, /^model /)
  assert.match(state.errors[2].message, /^reasoningEffort /)
})

test('只填旧审查模型字段时只剩空白名单，序列化会清空 autoReview', () => {
  const state = normalizeConfig({
    autoReview: { provider: 'demo', model: 'fast-model', reasoningEffort: 'high' },
  })
  assert.equal(state.errors.length, 3)
  assert.deepEqual(state.autoReview.whitelist, [])
  assert.deepEqual(state.autoReview.toolWhitelist, [])
  assert.deepEqual(toRawConfig(state), {})
})

test('autoReview 未知字段记错误但不阻断白名单', () => {
  const state = normalizeConfig({
    autoReview: { reasoning_effort: 'high', whitelist: [{ cmd: 'git', sub: 'status' }] },
  })
  assert.equal(state.autoReview.whitelist.length, 1)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /未知字段 reasoning_effort/)
})

test('旧版纯正则字符串数组项被报错丢弃，其余合法结构体继续生效', () => {
  const state = normalizeConfig({
    autoReview: {
      whitelist: [
        '^git status\\b',
        { cmd: 'git', sub: 'status' },
        { cmd: 'go', unknownField: 1 },
      ],
    },
  })
  assert.equal(state.autoReview.whitelist.length, 1)
  assert.deepEqual(state.autoReview.whitelist[0].cmd, ['git'])
  assert.equal(state.errors.length, 2)
  assert.match(state.errors[0].message, /whitelist\[0\].*不再兼容纯正则字符串/)
  assert.match(state.errors[1].message, /whitelist\[2\].*未知字段 unknownField/)
})

test('旧版多行字符串白名单报错且白名单视为空', () => {
  const state = normalizeConfig({
    autoReview: { whitelist: '^git status$\n^git diff$\n' },
  })
  assert.equal(state.autoReview.whitelist.length, 0)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /whitelist 必须是结构体规则数组/)
})

test('compact 的 provider/model 成对必填：缺一个就整节不生效并记错误', () => {
  const state = normalizeConfig({ compact: { provider: 'demo' } })
  assert.equal(state.compact, null)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /provider 与 model/)
})

test('compact reasoningEffort 空串视为默认档位', () => {
  const state = normalizeConfig({ compact: { provider: 'demo', model: 'mini', reasoningEffort: '' } })
  assert.equal(state.compact.reasoningEffort, undefined)
})

test('compact 不接受白名单字段', () => {
  const state = normalizeConfig({
    compact: { provider: 'demo', model: 'mini', whitelist: [{ cmd: 'ls' }], toolWhitelist: ['read'] },
  })
  assert.equal(state.compact.provider, 'demo')
  assert.equal(state.compact.whitelist, undefined)
  assert.equal(state.compact.toolWhitelist, undefined)
  assert.equal(state.errors.length, 2)
  assert.match(state.errors[0].message, /compact 不支持 whitelist/)
  assert.match(state.errors[1].message, /compact 不支持 toolWhitelist/)
})

test('compact 未知字段记错误但不阻断有效部分', () => {
  const state = normalizeConfig({
    compact: { provider: 'demo', model: 'mini', reasoning_effort: 'high' },
  })
  assert.equal(state.compact.provider, 'demo')
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /未知字段 reasoning_effort/)
})

test('toolWhitelist 归一化为精确工具名并静默去重', () => {
  const state = normalizeConfig({
    autoReview: { toolWhitelist: [' read ', 'glob', 'read', 'mcp__openviking__read'] },
  })
  assert.equal(state.errors.length, 0)
  assert.deepEqual(state.autoReview.toolWhitelist, ['read', 'glob', 'mcp__openviking__read'])
  assert.equal(state.autoReview.whitelist.length, 0)
})

test('toolWhitelist 非法项逐条报错并丢弃，合法项继续生效', () => {
  const state = normalizeConfig({
    autoReview: { toolWhitelist: ['read', 42, '', 'two words', '/^git/', 'pwsh', 'bash'] },
  })
  assert.deepEqual(state.autoReview.toolWhitelist, ['read'])
  assert.equal(state.errors.length, 6)
  assert.match(state.errors[0].message, /toolWhitelist\[1\] 必须是字符串/)
  assert.match(state.errors[1].message, /toolWhitelist\[2\] 不能为空/)
  assert.match(state.errors[2].message, /toolWhitelist\[3\] 含空白/)
  assert.match(state.errors[3].message, /toolWhitelist\[4\] 只支持精确工具名/)
  assert.match(state.errors[4].message, /toolWhitelist\[5\] 不能是 shell 工具/)
  assert.match(state.errors[5].message, /toolWhitelist\[6\] 不能是 shell 工具/)
})

test('toolWhitelist 拒绝全部已知 shell 工具名', () => {
  const shells = ['pwsh', 'powershell', 'bash', 'sh', 'zsh', 'shell']
  const state = normalizeConfig({ autoReview: { toolWhitelist: shells } })
  assert.deepEqual(state.autoReview.toolWhitelist, [])
  assert.equal(state.errors.length, shells.length)
  for (const error of state.errors) assert.match(error.message, /不能是 shell 工具/)
})

test('toolWhitelist 不是数组时整项报错且视为空', () => {
  const state = normalizeConfig({ autoReview: { toolWhitelist: 'read' } })
  assert.deepEqual(state.autoReview.toolWhitelist, [])
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /toolWhitelist 必须是工具名数组/)
})

test('顶层不是对象时报错且不生效', () => {
  const state = normalizeConfig(['autoReview'])
  assert.equal(state.autoReview, null)
  assert.equal(state.errors.length, 1)
})

test('toRawConfig 往返保持白名单语义，且不再写出 autoReview 模型字段', () => {
  const state = normalizeConfig({
    autoReview: {
      whitelist: [
        {
          cmd: 'go',
          sub: 'test',
          env: { CGO_ENABLED: ['0', '1'] },
          flags: { '-v': true, '-count': '/^\\d+$/' },
          args: { min: 0, max: 4, allow: ['./...', '/^\\.\\/[\\w./-]+$/'] },
        },
      ],
      toolWhitelist: ['read', 'glob'],
    },
    compact: { provider: 'demo', model: 'mini', reasoningEffort: 'medium' },
  })
  assert.equal(state.errors.length, 0)

  const raw = toRawConfig(state)
  assert.deepEqual(raw, {
    autoReview: {
      whitelist: [
        {
          cmd: 'go',
          sub: 'test',
          env: { CGO_ENABLED: ['0', '1'] },
          flags: { '-v': true, '-count': '/^\\d+$/' },
          args: { min: 0, max: 4, allow: ['./...', '/^\\.\\/[\\w./-]+$/'] },
        },
      ],
      toolWhitelist: ['read', 'glob'],
    },
    compact: { provider: 'demo', model: 'mini', reasoningEffort: 'medium' },
  })

  const again = normalizeConfig(raw)
  assert.equal(again.errors.length, 0)
  assert.equal(again.autoReview.whitelist.length, 1)
  assert.deepEqual(again.autoReview.toolWhitelist, ['read', 'glob'])
  assert.equal(again.compact.reasoningEffort, 'medium')
})

test('toRawConfig 空白名单不写出 autoReview 字段', () => {
  const state = normalizeConfig({ compact: { provider: 'demo', model: 'mini' } })
  const raw = toRawConfig({ ...state, autoReview: { whitelist: [], toolWhitelist: [] } })
  assert.deepEqual(raw, { compact: { provider: 'demo', model: 'mini' } })
})
