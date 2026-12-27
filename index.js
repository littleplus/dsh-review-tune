/**
 * dsh-review-tune —— 宿主半区。
 *
 * 目标：给 auto review 加工具名白名单与 shell 命令白名单，并让用户配置 `/compact`
 * 使用的模型与思考强度。自动审查的模型与思考强度已由 DSH 0.4.0-rc.1 官方
 * `auxiliary-model`（设置行 `auxiliary-model-auto-review`）管理，本插件不再改写它。
 *
 * 三件事：
 * 1. `lib/config.js` 把 Loader 行上的 config 归一化成只读快照（错误项按「未配置」处理）；
 *    `autoReview` 只接受 `whitelist` / `toolWhitelist`，旧的审查模型字段报错并忽略；
 * 2. `lib/override.js` 在 `llm/stream` 上处理 `purpose: 'auto-review' | 'compaction'`：
 *    auto review 命中白名单时合成 allow 评审结果（绝不改写其路由），compaction 仍改写
 *    provider / model / reasoningEffort；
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
