import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig, toRawConfig } from '../lib/config.js'

test('缺省配置不覆盖任何用途', () => {
  const state = normalizeConfig(undefined)
  assert.equal(state.autoReview, null)
  assert.equal(state.compact, null)
  assert.deepEqual(state.errors, [])
})

test('完整的一节被归一化，白名单编译为结构体规则', () => {
  const state = normalizeConfig({
    autoReview: {
      provider: ' demo ',
      model: 'fast-model',
      reasoningEffort: 'high',
      whitelist: [
        { cmd: 'git', sub: 'status', flags: { '-s': true, '--short': true } },
        { cmd: ['cd', 'Set-Location'], args: { min: 1, max: 1, allow: '/^[^;&|<>]+$/' } },
      ],
    },
  })
  assert.equal(state.errors.length, 0)
  assert.equal(state.autoReview.provider, 'demo')
  assert.equal(state.autoReview.model, 'fast-model')
  assert.equal(state.autoReview.reasoningEffort, 'high')
  assert.equal(state.autoReview.whitelist.length, 2)
  assert.deepEqual(state.autoReview.whitelist[0].cmd, ['git'])
  assert.deepEqual(state.autoReview.whitelist[0].sub, ['status'])
  assert.deepEqual(state.autoReview.whitelist[1].cmd, ['cd', 'Set-Location'])
  assert.equal(state.compact, null)
})

test('provider/model 成对必填：缺一个就整节不生效并记错误', () => {
  const state = normalizeConfig({ autoReview: { provider: 'demo' } })
  assert.equal(state.autoReview, null)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /provider 与 model/)
})

test('reasoningEffort 空串视为默认档位', () => {
  const state = normalizeConfig({ compact: { provider: 'demo', model: 'mini', reasoningEffort: '' } })
  assert.equal(state.compact.reasoningEffort, undefined)
})

test('未知字段记错误但不阻断有效部分', () => {
  const state = normalizeConfig({ autoReview: { provider: 'demo', model: 'mini', reasoning_effort: 'high' } })
  assert.equal(state.autoReview.provider, 'demo')
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /未知字段 reasoning_effort/)
})

test('旧版纯正则字符串数组项被报错丢弃，其余合法结构体继续生效', () => {
  const state = normalizeConfig({
    autoReview: {
      provider: 'demo',
      model: 'mini',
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
    autoReview: { provider: 'demo', model: 'mini', whitelist: '^git status$\n^git diff$\n' },
  })
  assert.equal(state.autoReview.whitelist.length, 0)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /whitelist 必须是结构体规则数组/)
})

test('compact 不接受 whitelist', () => {
  const state = normalizeConfig({
    compact: { provider: 'demo', model: 'mini', whitelist: [{ cmd: 'ls' }] },
  })
  assert.equal(state.compact.whitelist.length, 0)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /compact 不支持 whitelist/)
})

test('顶层不是对象时报错且不生效', () => {
  const state = normalizeConfig(['autoReview'])
  assert.equal(state.autoReview, null)
  assert.equal(state.errors.length, 1)
})

test('toRawConfig 往返保持结构体白名单语义', () => {
  const state = normalizeConfig({
    autoReview: {
      provider: 'demo',
      model: 'fast-model',
      reasoningEffort: 'high',
      whitelist: [
        {
          cmd: 'go',
          sub: 'test',
          env: { CGO_ENABLED: ['0', '1'] },
          flags: { '-v': true, '-count': '/^\\d+$/' },
          args: { min: 0, max: 4, allow: ['./...', '/^\\.\\/[\\w./-]+$/'] },
        },
      ],
    },
    compact: { provider: 'demo', model: 'mini' },
  })
  assert.equal(state.errors.length, 0)

  const raw = toRawConfig(state)
  assert.deepEqual(raw, {
    autoReview: {
      provider: 'demo',
      model: 'fast-model',
      reasoningEffort: 'high',
      whitelist: [
        {
          cmd: 'go',
          sub: 'test',
          env: { CGO_ENABLED: ['0', '1'] },
          flags: { '-v': true, '-count': '/^\\d+$/' },
          args: { min: 0, max: 4, allow: ['./...', '/^\\.\\/[\\w./-]+$/'] },
        },
      ],
    },
    compact: { provider: 'demo', model: 'mini' },
  })

  const again = normalizeConfig(raw)
  assert.equal(again.errors.length, 0)
  assert.equal(again.autoReview.reasoningEffort, 'high')
  assert.equal(again.autoReview.whitelist.length, 1)
  assert.equal(again.compact.reasoningEffort, undefined)
})
