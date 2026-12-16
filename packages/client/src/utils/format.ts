import type { ExitReason, SessionStatus } from '../../../shared/protocol'
import type { TrafficState } from '../../../shared/traffic'

export function fmtUptime(ms: number): string {
  if (ms < 0) return '—'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h`
}

export const STATUS_TEXT: Record<SessionStatus, string> = {
  spawning: '启动中',
  running: '运行中',
  stopping: '停止中',
  exited: '已退出',
  error: '错误',
}

/**
 * 状态 tag 文案：进程活着但信号灯是绿（空闲/已出结论、在等输入）时示「等待中」，
 * 与圆点同口径——红=运行中、绿=等待中，避免「绿灯 + 运行中」自相矛盾（2026-07-23 维护者定）。
 */
export function statusTagText(s: { status: SessionStatus; trafficState: TrafficState }): string {
  if (s.status === 'running' && s.trafficState === 'needs-user') return '有选项'
  if (s.status === 'running' && (s.trafficState === 'idle' || s.trafficState === 'conclusion')) return '等待中'
  return STATUS_TEXT[s.status]
}

export const EXIT_REASON_TEXT: Record<Exclude<ExitReason, null>, string> = {
  'user-stop': '手动停止',
  'user-kill': '强制终止',
  exit: '正常退出',
  crash: '异常退出',
  'server-restart': '服务重启导致退出',
}

/** 侧边栏红绿灯色 */
export function trafficColor(state: TrafficState | undefined, status?: SessionStatus): string {
  if (state === 'exited' || (!state && (status === 'exited' || status === 'error'))) return '#6b7280'
  if (state === 'needs-user') return '#eab308' // 需处理 → 黄
  if (state === 'idle' || state === 'conclusion') return '#22c55e' // 空闲就绪 / 出结论 → 绿
  return '#ef4444'                             // 运行中 → 红
}

/** 路径缩略：家目录换 ~，过长取中段省略 */
export function shortPath(p: string, max = 38): string {
  let value = p.replace(/^\/Users\/[^/]+/, '~')
  if (value.length > max) {
    const head = value.slice(0, Math.floor(max / 2) - 1)
    const tail = value.slice(-(Math.ceil(max / 2) - 2))
    value = `${head}…${tail}`
  }
  return value
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

export function fmtTime(ts: number | null): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (sameDay) return hm
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** 会话的 agent/模型标签：模板名（约定模板名里带模型，如「Kimi K3」）；模板已删则退回命令名 */
export function templateLabel(
  session: { templateId: string; command: string },
  templates?: Array<{ id: string; name: string }>
): string {
  const tpl = templates?.find((t) => t.id === session.templateId)
  return tpl?.name ?? session.command.split('/').pop() ?? ''
}

/** 完整时间戳：消息泡泡右下角统一用（对话模式与项目消息同一格式） */
export function fmtFullTime(ts: number | string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  return d.toLocaleString('zh-CN', {
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** 会话所属模板的颜色（本源 template.color，改模板即全变）；模板已删退回中性灰 */
export function templateColor(
  session: { templateId: string },
  templates?: Array<{ id: string; color: string }>
): string {
  return templates?.find((t) => t.id === session.templateId)?.color ?? '#7d8590'
}

/** 历史会话 source（agent 来源）→ 颜色：优先匹配 areco 模板取 template.color（与活会话同色），否则按 source 稳定取兜底色 */
const SOURCE_FALLBACK = ['#a371f7', '#79c0ff', '#56d364', '#ffa657', '#f778ba', '#e3b341', '#d2a8ff', '#7d8590']
function hashSource(s: string): number {
  let h = 0
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h
}
export function sourceColor(
  source: string,
  templates?: Array<{ id: string; name: string; command: string; color: string }>
): string {
  const key = source.toLowerCase()
  const byCmd = templates?.find((t) => (t.command.split('/').pop() ?? '').toLowerCase() === key)
  if (byCmd) return byCmd.color
  const byName = templates?.find((t) => t.name.toLowerCase().includes(key))
  if (byName) return byName.color
  return SOURCE_FALLBACK[hashSource(source) % SOURCE_FALLBACK.length]
}

/** 座舱有对话视图的会话：claude 系（结构化 transcript），或直读自家落盘的 agent */
const CHAT_CAPABLE_COMMANDS = new Set(['codex', 'codebuddy', 'reasonix', 'kimi', 'pi', 'mcode'])
// 模板声明了 harness（命令可能是包装器，如 codebuddy-opencode）：按 harness 认，与服务端 agentKindOf 同口径
const CHAT_CAPABLE_HARNESSES = new Set(['codex', 'workbuddy', 'reasonix', 'kimi', 'pi', 'dsh'])

export function chatCapable(
  session: { claudeSessionId: string | null; transcriptDir?: string | null; command: string; templateId: string },
  templates?: Array<{ id: string; claudeHome?: string; harness?: string }>
): boolean {
  if (session.claudeSessionId) return true
  // claude 布局衍生 CLI（qoder 等）：模板声明/服务端自动探测到的 transcript 落盘根
  if (session.transcriptDir) return true
  const base = session.command.split('/').pop() ?? ''
  if (CHAT_CAPABLE_COMMANDS.has(base)) return true
  // dsh-trae-chat 等 dsh 壳：落盘 ~/.dsh/sessions，服务端按 dsh harness 解析（与 basename.startsWith('dsh') 同口径）
  if (base.startsWith('dsh')) return true
  const tpl = templates?.find((t) => t.id === session.templateId)
  // claude 包装器会话缺 claudeSessionId（模板 claudeHome 曾丢失）：模板配了 claudeHome 即可走服务端窗口定位
  if (tpl?.claudeHome) return true
  return Boolean(tpl?.harness && CHAT_CAPABLE_HARNESSES.has(tpl.harness))
}

/**
 * 按显示偏好算会话落点路由：view 为 chat 且会话有落盘 transcript 可读 → /chat，否则终端页。
 * 看板/侧栏点卡片与新建会话共用这一份判断（都是设置页「默认显示模式」），别在调用处复制
 */
export function sessionEntryPath(
  id: string,
  session: { claudeSessionId: string | null; transcriptDir?: string | null; command: string; templateId: string } | null | undefined,
  templates: Array<{ id: string; claudeHome?: string; harness?: string }> | undefined,
  view: 'terminal' | 'chat'
): string {
  const chat = view === 'chat' && !!session && chatCapable(session, templates)
  return chat ? `/session/${id}/chat` : `/session/${id}`
}
