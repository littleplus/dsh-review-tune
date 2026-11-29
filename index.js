/**
 * dsh-review-tune —— 宿主半区。
 *
 * 目标：让用户配置 DSH 两个内置辅助调用使用的模型与思考强度，并给 auto review
 * 加一份 shell 命令白名单。
 *
 * 三件事：
 * 1. `lib/config.js` 把 Loader 行上的 config 归一化成只读快照（错误项按「未配置」处理）；
 * 2. `lib/override.js` 在 `llm/stream` 上改写 `purpose: 'auto-review' | 'compaction'`
 *    的请求，命中白名单时合成 allow 评审结果；
 * 3. `lib/panel-service.js` 暴露左侧栏面板的 Remote 服务，写入走宿主的 configEditor。
 *
 * 为什么只注入 `llm`：改写与白名单都只依赖 LLM 运行时；面板相关的
 * configEditor / agents / typert 都是可选服务，缺失时降级而不是让插件加载失败。
 */

import { normalizeConfig } from './lib/config.js'
import { createStreamListener } from './lib/override.js'
import { MANIFEST, NAMESPACE, createPanelService } from './lib/panel-service.js'

/** Loader 里的插件名，也用于诊断。 */
export const name = 'review-tune'

/** 硬依赖：没有 LLM 运行时就没有可改写的东西。 */
export const inject = ['llm']

/**
 * @param {object} ctx 插件上下文。
 * @param {unknown} config 插件行上的 config。
 */
export function apply(ctx, config) {
  const state = normalizeConfig(config)

  /** 统一日志：优先宿主 logger，缺失时退回 console。 */
  const warn = (message) => {
    try {
      const logger = ctx.get('logger')
      if (typeof logger?.warn === 'function') return logger.warn(`[review-tune] ${message}`)
    } catch {
      // logger 缺失：退回 console
    }
    console.warn(`[review-tune] ${message}`)
  }

  if (state.errors.length > 0) {
    warn(`配置有问题，相关项按未配置处理：${state.errors.map((error) => `${error.scope}: ${error.message}`).join('；')}`)
  }

  // 白名单现在按子命令匹配：整串匹配复合命令的旧规则不会再命中，启动时提示一次。
  const staleRules = state.autoReview?.whitelist.filter((rule) => /&&|\|\||;/.test(rule.source)) ?? []
  if (staleRules.length > 0) {
    warn(`白名单规则含命令分隔符（&& / || / ;），按子命令匹配后不会再生效：${staleRules.map((rule) => rule.source).join('、')}`)
  }

  // 拦截辅助调用的路由与白名单；配置变更会让本插件重启，闭包里的 state 随之更新。
  ctx.effect(
    () => ctx.on('llm/stream', createStreamListener({ readConfig: () => state, warn })),
    'review-tune: stream listener',
  )

  // 面板只是附加能力：注册失败不能把改写能力一起拖下水。
  try {
    ctx.provide(NAMESPACE, createPanelService(ctx, state))
  } catch (error) {
    warn(`面板服务未注册：${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.inject(['typert'], (typeCtx) => {
    typeCtx.effect(() => {
      try {
        return typeCtx.typert.register(MANIFEST)
      } catch (error) {
        warn(`面板接口描述符未注册：${error instanceof Error ? error.message : String(error)}`)
        return () => {}
      }
    }, 'review-tune: typert manifest')
  })
}
