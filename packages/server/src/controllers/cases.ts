// 「案件」tab 的 HTTP 入口：案卷列表 + 给案卷分配/解除跟进 agent。
// 与 weSaw 控制器同构的 { ok, data | error } 响应；案卷只看 ~/Desktop 下配置的案件根，
// 不接受任意路径（path 参数必须能在扫描结果里命中，防越权读目录）。
import type { Context } from 'koa'
import type { SessionManager } from '../services/session-manager'
import type { TemplateStore } from '../services/templates'
import { bindCaseAgent, findCase, listCases, resolveCaseAgent } from '../services/case-workspace'

function ok(ctx: Context, data: unknown): void {
  ctx.body = { ok: true, data }
}

function fail(ctx: Context, status: number, code: string, message: string): void {
  ctx.status = status
  ctx.body = { ok: false, error: { code, message } }
}

export class CaseControllers {
  constructor(
    private manager: SessionManager,
    private templates: TemplateStore
  ) {}

  /**
   * GET /api/cases?category=&q= — 案件根下的案卷（最近改动在前），附每个案卷的跟进 agent。
   * category 传案件根标签（民事/刑事/…），不传或「全部」＝全部。
   */
  list = (ctx: Context) => {
    try {
      const q = typeof ctx.query.q === 'string' ? ctx.query.q : undefined
      const category = typeof ctx.query.category === 'string' ? ctx.query.category : undefined
      ctx.set('Cache-Control', 'no-store')
      ok(ctx, listCases({ sessions: this.manager.list(), q, category }))
    } catch (err) {
      fail(ctx, 500, 'cases_read_failed', err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * POST /api/cases/agent { path, templateId? , sessionId?, name? }
   * - 给 templateId：以案卷目录为 cwd 新起一个会话，并绑定为本案 agent；
   * - 给 sessionId：把已有会话绑过来（不动它的对话与 cwd）。
   */
  assign = (ctx: Context) => {
    try {
      const body = (ctx.request.body ?? {}) as {
        path?: unknown
        templateId?: unknown
        sessionId?: unknown
        name?: unknown
      }
      const casePath = String(body.path ?? '')
      const entry = findCase(casePath)
      if (!entry) {
        fail(ctx, 404, 'case_not_found', '案卷不存在或不在案件根下')
        return
      }
      const sessionId = String(body.sessionId ?? '').trim()
      let target = sessionId
      if (!target) {
        const templateId = String(body.templateId ?? '').trim()
        if (!templateId) {
          fail(ctx, 400, 'bad_request', 'templateId 或 sessionId 必填')
          return
        }
        const template = this.templates.get(templateId)
        if (!template) {
          fail(ctx, 404, 'template_not_found', '模板不存在')
          return
        }
        const name = String(body.name ?? '').trim() || entry.folder
        const session = this.manager.spawn(templateId, { cwd: entry.path, name: name.slice(0, 60) })
        target = session.id
      } else if (!this.manager.list().some((s) => s.id === target)) {
        fail(ctx, 404, 'session_not_found', '会话不存在')
        return
      }
      bindCaseAgent(entry.path, target)
      ok(ctx, {
        case: { ...entry, agent: resolveCaseAgent(entry.path, this.manager.list()) },
        sessionId: target,
      })
    } catch (err) {
      fail(ctx, 500, 'case_assign_failed', err instanceof Error ? err.message : String(err))
    }
  }

  /** POST /api/cases/agent/unbind { path } — 解除后不再按 cwd 自动认领，直到下次显式分配 */
  unbind = (ctx: Context) => {
    try {
      const body = (ctx.request.body ?? {}) as { path?: unknown }
      const entry = findCase(String(body.path ?? ''))
      if (!entry) {
        fail(ctx, 404, 'case_not_found', '案卷不存在或不在案件根下')
        return
      }
      bindCaseAgent(entry.path, null)
      ok(ctx, { case: { ...entry, agent: null } })
    } catch (err) {
      fail(ctx, 500, 'case_unbind_failed', err instanceof Error ? err.message : String(err))
    }
  }
}
