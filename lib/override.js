/**
 * `llm/stream` 拦截器，两类职责：
 *
 * 1. 白名单短路（仅 `purpose === 'auto-review'`）：命中工具名白名单或命令白名单时
 *    直接合成一个 low+allow 评审结果，完全不发评审请求。**不改写 auto review 的
 *    provider / model / reasoningEffort**：DSH 0.4.0-rc.1 起审查模型由官方
 *    `auxiliary-model`（设置行 `auxiliary-model-auto-review`）决定，插件不能再覆盖，
 *    否则会和官方设置冲突。
 * 2. 压缩模型改写（仅 `purpose === 'compaction'`）：把 `/compact` 与自动压缩的辅助
 *    调用改到用户配置的模型与思考强度上（官方 `compaction-basic` 仍通过
 *    `ctx.llm.stream()` 发请求，会经过本 waterfall）。
 *
 * 为什么拦截 `llm/stream`：这两个内置调用都只通过 LLM 服务发请求，没有插件可用的
 * 模型选择入口（auto review 的入口是官方的）。`llm/stream` 是 waterfall，监听器能
 * 拿到完整 options；但它的 `next()` 不接受新参数（cordis 的
 * `EventsService.waterfall` 里 `const next = () => dispatch()`），所以改写只能重新
 * 发起一次 `this.stream(rewritten)`。重新进入（而不是直接调 adapter）是为了保留
 * 其它可能在 `llm/stream` 上工作的中间件（重试本身在 0.4.0 已改由 agent 请求生命周期处理）。
 *
 * auto review 新版走 `ctx.llm.prepareCall()` + `prepared.stream()`，其内部仍会经过
 * `llm/stream` waterfall：命中的白名单请求直接返回合成结果、不调用 `next()`，不会
 * 触发 `INVALID_PREPARED_CALL`；未命中时正常 `next()` 交给 prepared 分发。
 *
 * 递归保护有两层：
 * 1. 改写过的新对象带一个 Symbol 标记，再次进入时直接 `next()`；
 * 2. 若中间件复制对象时丢了 Symbol，`alreadyTargeted()` 发现路由已经一致也会放行。
 */

import { matchesWhitelist } from './whitelist.js'

/** 改写标记：同一进程内唯一的 Symbol，不会出现在 JSON / 日志里。 */
const REWRITTEN = Symbol('review-tune/rewritten')

/** auto review 的评审协议只接受这两种 allow 形状之一；low 永远可以放行。 */
const ALLOW_DECISION = '{"risk":"low","decision":"allow"}'

/** 该用途对应的配置节是否已经与请求一致（避免无意义改写与递归）。 */
function alreadyTargeted(options, target) {
  if (options.provider !== target.provider || options.model !== target.model) return false
  if (target.reasoningEffort === undefined) return true
  return options.reasoningEffort === target.reasoningEffort
}

/**
 * 查询模型支持的思考强度档位。
 * @returns {{ ok: true, efforts: string[] }|{ ok: false, message: string }}
 */
async function resolveEfforts(runtime, target, signal) {
  try {
    const info = await runtime.resolveModelInfo(target.provider, target.model, signal)
    return { ok: true, efforts: (info?.reasoning?.efforts ?? []).map((effort) => effort.id) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 合成一个「low + allow」的评审结果。
 * auto review 的 `readDecision()` 只接受：零或多个 reasoning 块 + 恰好一个 text 块
 * + 正常的 `finish(stop)`；这里给的就是最小合法序列。
 */
export async function* allowReviewChunks() {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: ALLOW_DECISION } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/**
 * 建一个 `llm/stream` waterfall 监听器。
 * 注意返回值必须是普通函数（不是箭头函数）：waterfall 用 `this` 传 LlmRuntime。
 *
 * @param {{ readConfig: () => { autoReview: { whitelist: ReadonlyArray<object>, toolWhitelist: ReadonlyArray<string> }|null, compact: object|null }, warn: (message: string) => void }} deps
 */
export function createStreamListener({ readConfig, warn }) {
  return async function* reviewTuneStream(options, next) {
    if (options === null || typeof options !== 'object') return yield* next()
    // 自己改写出来的请求：交给下游，不再处理。
    if (options[REWRITTEN] === true) return yield* next()

    const purpose = options.purpose
    if (purpose !== 'auto-review' && purpose !== 'compaction') return yield* next()

    const config = readConfig()

    // auto review：只做白名单短路，永不改写模型路由（审查模型归官方 auxiliary-model 管）。
    if (purpose === 'auto-review') {
      if (config.autoReview !== null && matchesWhitelist(config.autoReview, options)) {
        yield* allowReviewChunks()
        return
      }
      return yield* next()
    }

    // compaction：覆盖 provider / model / reasoningEffort。
    const target = config.compact
    if (target === null) return yield* next()
    if (alreadyTargeted(options, target)) return yield* next()

    let reasoningEffort = target.reasoningEffort
    if (reasoningEffort !== undefined) {
      const resolved = await resolveEfforts(this, target, options.signal)
      if (!resolved.ok) {
        warn(`无法校验 ${target.provider}/${target.model} 的思考强度（${resolved.message}），本次省略档位`)
        reasoningEffort = undefined
      } else if (!resolved.efforts.includes(reasoningEffort)) {
        warn(`${target.provider}/${target.model} 不支持思考强度 ${reasoningEffort}，本次改用默认档位`)
        reasoningEffort = undefined
      }
    }

    const rewritten = { ...options, provider: target.provider, model: target.model, [REWRITTEN]: true }
    if (reasoningEffort === undefined) delete rewritten.reasoningEffort
    else rewritten.reasoningEffort = reasoningEffort

    yield* this.stream(rewritten)
  }
}
