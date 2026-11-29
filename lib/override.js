/**
 * `llm/stream` 拦截器：把 auto review / compact 的辅助调用改到用户配置的模型与
 * 思考强度上，并在命中白名单时直接合成一个 allow 评审结果。
 *
 * 为什么拦截 `llm/stream`：这两个内置调用都只通过 `ctx.llm.stream({ purpose })`
 * 发请求，没有可配置入口。`llm/stream` 是 waterfall，监听器能拿到完整 options；
 * 但它的 `next()` 不接受新参数（cordis 的 `EventsService.waterfall` 里
 * `const next = () => dispatch()`），所以改写只能重新发起一次 `this.stream(rewritten)`。
 * 重新进入（而不是直接调 adapter）是为了保留 retry / replay / routing 等其它
 * `llm/stream` 中间件。
 *
 * 递归保护有两层：
 * 1. 改写过的新对象带一个 Symbol 标记，再次进入时直接 `next()`；
 * 2. 若中间件复制对象时丢了 Symbol，`alreadyTargeted()` 发现路由已经一致也会放行。
 */

import { matchCommand, pendingShellCommandOf } from './whitelist.js'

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
 * @param {{ readConfig: () => { autoReview: object|null, compact: object|null }, warn: (message: string) => void }} deps
 */
export function createStreamListener({ readConfig, warn }) {
  return async function* reviewTuneStream(options, next) {
    if (options === null || typeof options !== 'object') return yield* next()
    // 自己改写出来的请求：交给下游，不再处理。
    if (options[REWRITTEN] === true) return yield* next()

    const purpose = options.purpose
    if (purpose !== 'auto-review' && purpose !== 'compaction') return yield* next()

    const config = readConfig()
    const target = purpose === 'auto-review' ? config.autoReview : config.compact
    if (target === null) return yield* next()

    // 白名单只作用于 auto review：命中时完全不发模型请求。
    // 混合命令按 && / || / ; 拆段，每段都要命中（见 whitelist.js 的 matchCommand）。
    if (purpose === 'auto-review' && target.whitelist.length > 0) {
      const pending = pendingShellCommandOf(options)
      if (pending !== undefined && matchCommand(target.whitelist, pending)) {
        yield* allowReviewChunks()
        return
      }
    }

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
