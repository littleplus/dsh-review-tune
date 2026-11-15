import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig, toRawConfig } from '../lib/config.js'

test('缺省配置不覆盖任何用途', () => {
  const state = normalizeConfig(undefined)
  assert.equal(state.autoReview, null)
  assert.equal(state.compact, null)
  assert.deepEqual(state.errors, [])
})

test('完整的一节被归一化，白名单编译成正则', () => {
  const state = normalizeConfig({
    autoReview: {
      provider: ' new ',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: ['^git status\\b', '  ', '^ls\\b'],
    },
  })
  assert.equal(state.errors.length, 0)
  assert.equal(state.autoReview.provider, 'new')
  assert.equal(state.autoReview.model, 'deepseek-flash')
  assert.equal(state.autoReview.reasoningEffort, 'high')
  assert.deepEqual(state.autoReview.whitelist.map((rule) => rule.source), ['^git status\\b', '^ls\\b'])
  assert.equal(state.autoReview.whitelist[0].regex.test('git status --short'), true)
  assert.equal(state.compact, null)
})

test('provider/model 成对必填：缺一个就整节不生效并记错误', () => {
  const state = normalizeConfig({ autoReview: { provider: 'new' } })
  assert.equal(state.autoReview, null)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /provider 与 model/)
})

test('reasoningEffort 空串视为默认档位', () => {
  const state = normalizeConfig({ compact: { provider: 'new', model: 'mini', reasoningEffort: '' } })
  assert.equal(state.compact.reasoningEffort, undefined)
})

test('未知字段记错误但不阻断有效部分', () => {
  const state = normalizeConfig({ autoReview: { provider: 'new', model: 'mini', reasoning_effort: 'high' } })
  assert.equal(state.autoReview.provider, 'new')
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /未知字段 reasoning_effort/)
})

test('非法正则被丢弃，其余规则继续生效', () => {
  const state = normalizeConfig({
    autoReview: { provider: 'new', model: 'mini', whitelist: ['^ok$', '(['] },
  })
  assert.deepEqual(state.autoReview.whitelist.map((rule) => rule.source), ['^ok$'])
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /正则无法编译/)
})

test('白名单接受多行字符串（YAML 块写法）', () => {
  const state = normalizeConfig({
    autoReview: { provider: 'new', model: 'mini', whitelist: '^git status$\n\n^git diff$\n' },
  })
  assert.deepEqual(state.autoReview.whitelist.map((rule) => rule.source), ['^git status$', '^git diff$'])
})

test('compact 不接受 whitelist', () => {
  const state = normalizeConfig({ compact: { provider: 'new', model: 'mini', whitelist: ['^x$'] } })
  assert.equal(state.compact.whitelist.length, 0)
  assert.equal(state.errors.length, 1)
  assert.match(state.errors[0].message, /compact 不支持 whitelist/)
})

test('顶层不是对象时报错且不生效', () => {
  const state = normalizeConfig(['autoReview'])
  assert.equal(state.autoReview, null)
  assert.equal(state.errors.length, 1)
})

test('toRawConfig 往返保持语义', () => {
  const state = normalizeConfig({
    autoReview: { provider: 'new', model: 'deepseek-flash', reasoningEffort: 'high', whitelist: ['^git status$'] },
    compact: { provider: 'new', model: 'mini' },
  })
  const raw = toRawConfig(state)
  assert.deepEqual(raw, {
    autoReview: {
      provider: 'new',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      whitelist: ['^git status$'],
    },
    compact: { provider: 'new', model: 'mini' },
  })
  const again = normalizeConfig(raw)
  assert.equal(again.errors.length, 0)
  assert.equal(again.autoReview.reasoningEffort, 'high')
  assert.equal(again.compact.reasoningEffort, undefined)
})
