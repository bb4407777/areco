// 微信会话只读视图的 HTTP 入口（2026-08-04 作业单 A）。
//
// 数据源：weSaw 本地 API（直读微信原始消息）——口径见 services/weixin-sessions.ts。
// 与 controllers/api.ts 的 ApiControllers 同构的 { ok, data | error } 响应，但不并入
// ApiControllers 类——本作业单只允许新增只读端点 + 服务文件、不得改动既有控制器行为，
// 故独立成模块，在 routes/api.ts 直接 import 注册（routes 文件仍是「URL → controller 映射，
// 零业务」）。全部只读，不触发任何写库或重启。
import type { Context } from 'koa'
import { listWeixinSessions, readWeixinTranscript, searchWeixinMessages } from '../services/weixin-sessions'

function ok(ctx: Context, data: unknown): void {
  ctx.body = { ok: true, data }
}

function fail(ctx: Context, status: number, code: string, message: string): void {
  ctx.status = status
  ctx.body = { ok: false, error: { code, message } }
}

/** GET /api/weixin/sessions?limit=&offset=&q=
 *  只读列出挂载的微信会话。query 参数与 /api/history 同口径。 */
export async function weixinList(ctx: Context): Promise<void> {
  try {
    const limit = Number(ctx.query.limit ?? 30) || 30
    const offset = Number(ctx.query.offset ?? 0) || 0
    const q = typeof ctx.query.q === 'string' ? ctx.query.q : undefined
    ok(ctx, await listWeixinSessions({ limit, offset, q }))
  } catch (err) {
    fail(ctx, 500, 'weixin_read_failed', err instanceof Error ? err.message : String(err))
  }
}

/** GET /api/weixin/search?q=&limit=
 *  搜微信消息正文，按消息时间倒序。空关键词返回空数组。 */
export async function weixinSearch(ctx: Context): Promise<void> {
  try {
    const q = typeof ctx.query.q === 'string' ? ctx.query.q : ''
    const limit = Number(ctx.query.limit ?? 50) || 50
    ok(ctx, await searchWeixinMessages(q, { limit }))
  } catch (err) {
    fail(ctx, 500, 'weixin_read_failed', err instanceof Error ? err.message : String(err))
  }
}

/**
 * GET /api/weixin/sessions/:id/transcript?cursor=&before=&at=&limit=
 *  只读取单个微信会话正文。
 *  - cursor = 最新一条的 epoch 毫秒（≥1e11 时取增量；旧版条序号按首载处理）
 *  - before = 已载最旧一条的 epoch 毫秒，取更早一页
 *  - at     = 命中时刻的 epoch 毫秒，取该时刻前后一个窗口
 *  id 非法或不在清单里返回 exists:false（同 transcript 端点）。
 */
export async function weixinTranscript(ctx: Context): Promise<void> {
  try {
    const id = String(ctx.params.id ?? '')
    const num = (v: unknown): number | undefined => {
      const n = Number(v)
      return Number.isFinite(n) && n >= 0 ? n : undefined
    }
    const cursor = num(ctx.query.cursor)
    const before = num(ctx.query.before)
    const at = num(ctx.query.at)
    const limit = num(ctx.query.limit)
    ok(ctx, await readWeixinTranscript(id, { cursor, before, at, limit }))
  } catch (err) {
    fail(ctx, 500, 'weixin_read_failed', err instanceof Error ? err.message : String(err))
  }
}
