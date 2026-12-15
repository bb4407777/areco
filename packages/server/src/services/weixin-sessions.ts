// 微信会话只读视图（数据源：weSaw 本地 API —— 直读微信原始消息）
//
// 数据源沿革：
//   2026-08-04 起读 Hermes state.db（source='weixin'）；
//   2026-11-07 改读 cc-connect 会话存档（~/.cc-connect/sessions/*.json 里 user_sessions 的 weixin: 会话）；
//   2026-12-15 改读 weSaw 6131 —— cc-connect 的 linger 桥不是实时同步：微信里新到的消息要等桥
//   转发一圈才进存档，areco 看到的永远是落后一截的那份；weSaw 直读微信库，消息落库即见。
//
// 唯一识别号：weSaw 会话 md5（weSaw 内部主键；/chatlog?talker= 用 md5 或 m_nsUsrName 都吃同一会话）。
//   DeepSeek 机器人会话：md5        = 40690434d2f39f2df95cb4bded1b73cb
//                        m_nsUsrName = mmo9cq8025-8R_AChlaH0eD-KhWwuk@weclaw
//   清单可用环境变量覆盖：ARECO_WESAW_WEIXIN_TALKERS=md5a,md5b（逗号分隔）。
//
// ⚠ weSaw /chatlog 的取数口径（实测踩坑，改这里前先看）：
//   - 只有 time 参数真正生效；startTime/endTime 两个独立参数在本机 weSaw 上被忽略
//     （给了窗口也照样回最新 N 条），故一律走 time。
//   - time 的两种可用形态：
//       ① epoch（10~13 位）＝自该时刻起、不限上界 → 增量取数用它；
//       ② "YYYY-MM-DD/HH:MM~YYYY-MM-DD/HH:MM" ＝闭区间，端点含整分钟 → 往前翻页、命中窗口用它。
//     "epoch~epoch" 与 "YYYY-MM-DD HH:MM:SS~..." 两种写法会被 weSaw 400 拒。
//   - 同一窗口里给的是「最新 N 条」（limit 生效），所以往前翻页要把窗口上界卡在
//     「已载最旧一条」所在分钟，再滤掉同一分钟里更晚的那几条（见 fetchBelow/olderPage）。
//
// 分页口径（服务端契约，与旧 cc-connect 版不同——weSaw 没有全局消息序号，游标改成时间戳）：
//   cursor = 最新一条消息的 epoch 毫秒。0/缺省 = 首载（最近 N 条）；≥1e11 = 增量（该时刻起的新消息）。
//   before = 已载最旧一条的 epoch 毫秒，取该时刻之前更早的 N 条。
//   at     = 命中时刻的 epoch 毫秒，取该时刻前后一个窗口（供搜索命中直接落位，不必整段拉）。
//   旧版客户端/原生壳传的小整数游标（条序号）一律当「首载」处理，不做半截猜测。
//
// 纪律：全程只读——只调 weSaw 的 GET 接口；不写微信库、不建索引、不碰 cc-connect 存档。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { TranscriptMessage, TranscriptPart } from '../../../shared/protocol'

/** weSaw 本地只读接口（app 主进程起的服务） */
const WESAW_API = process.env.ARECO_WESAW_API?.trim() || 'http://127.0.0.1:6131/api/v1'
/** weSaw 接口 token（与 services/wesaw.ts 同一份） */
const WESAW_TOKEN_FILE = path.join(os.homedir(), 'skills', 'weSaw', 'data', 'api-token.txt')

/** 默认只挂机器人会话（DeepSeek）；可用环境变量覆盖（逗号分隔的 md5 或 m_nsUsrName） */
const DEFAULT_TALKERS = ['40690434d2f39f2df95cb4bded1b73cb']

const PAGE_MESSAGES = 80
const MAX_PART_TEXT = 20_000
const TIMEOUT_MS = 8000
/** 增量拉取上限（一次轮询最多带这么多条新消息） */
const POLL_LIMIT = 200
/** 搜索跳转窗口：命中时刻前后各这么久 */
const AT_WINDOW_MS = 2 * 60 * 60 * 1000
/** 搜索跳转窗口内最多取多少条 */
const AT_LIMIT = 300
/** 往前翻页的窗口跨度（依次放大且互不重叠；最后一档覆盖会话全部历史） */
const BACKWARD_SPANS = [30 * 86400_000, 180 * 86400_000, 730 * 86400_000, 3650 * 86400_000]
/** epoch 毫秒的量级（13 位）；小于它的小整数按旧版条序号处理 */
const MS_EPOCH_FLOOR = 1e11

export interface WeixinSessionSummary {
  id: string
  title: string | null
  model: string | null
  /** epoch 毫秒 */
  startedAt: number | null
  endedAt: number | null
  endReason: string | null
  /** 会话消息总数：weSaw 侧不直给（大会话逐月累加代价高），故为 null */
  messageCount: number | null
  chatId: string | null
  chatType: string | null
  userId: string | null
}

export interface WeixinSessionListPage {
  sessions: WeixinSessionSummary[]
  total: number
  hasMore: boolean
}

/** transcript 行：areco 的 TranscriptMessage ＋ weSaw 消息 id（客户端按它去重） */
export interface WeixinTranscriptMessage extends TranscriptMessage {
  id: string
}

export interface WeixinTranscriptPage {
  exists: boolean
  messages: WeixinTranscriptMessage[]
  /** 最新一条的 epoch 毫秒（增量游标） */
  cursor: number
  /** 本页最旧一条的 epoch 毫秒（向前翻页传 before=start） */
  start?: number
  /** start 之前还有更早内容 */
  hasMore?: boolean
}

// ---- weSaw 接口 ----

interface WesawContact {
  m_nsUsrName?: string
  m_nsNickName?: string
  md5?: string
  type?: string
  isOfficialAccount?: boolean
  lastTimestamp?: number
  summary?: string
}

interface WesawMsg {
  id?: string
  from?: string
  isSender?: boolean
  type?: string
  datetime?: string
  content?: string
  createTime?: number
  contentData?: Record<string, unknown>
}

interface WesawChatlogPage {
  contact?: WesawContact
  count?: number
  messages?: WesawMsg[]
}

interface WesawKnowledgeHit {
  conversationId?: string
  conversation?: string
  sender?: string
  timestamp?: number
  time?: string
  kind?: string
  snippet?: string
  score?: number
}

function readToken(): string {
  try {
    return fs.readFileSync(WESAW_TOKEN_FILE, 'utf8').trim()
  } catch {
    return '' // weSaw 没装/没起：请求会 401，下面统一转成可读报错
  }
}

async function wesawGet<T>(
  pathname: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const url = new URL(`${WESAW_API}${pathname}`)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  let res: Response
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${readToken()}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(
      `weSaw 本地接口不可达（${WESAW_API}）：${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`weSaw ${pathname} ${res.status}${body ? ` ${body.slice(0, 200)}` : ''}`)
  }
  return (await res.json()) as T
}

/** 当前挂载的会话清单（md5 或 m_nsUsrName）。 */
function talkers(): string[] {
  const raw = process.env.ARECO_WESAW_WEIXIN_TALKERS?.trim()
  if (!raw) return [...DEFAULT_TALKERS]
  const list = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return list.length ? list : [...DEFAULT_TALKERS]
}

/** 会话 id 合法性：只放行清单内的会话，避免把任意 talker 变成任意会话入口。 */
function isKnownTalker(id: string): boolean {
  return talkers().some((t) => t.toLowerCase() === id.toLowerCase())
}

/** 会话 md5（talker 允许写 md5 或 m_nsUsrName，统一归一到 md5 作对外 id） */
async function md5Of(talker: string): Promise<string | null> {
  if (/^[0-9a-f]{32}$/i.test(talker)) return talker.toLowerCase()
  try {
    const contact = await wesawGet<WesawContact>('/resolve', { q: talker })
    return contact?.md5 ?? null
  } catch {
    return null
  }
}

/**
 * 取一段聊天记录。time 两种形态见文件头注释：
 * - epoch 毫秒（13 位）＝自该时刻起、不限上界
 * - "YYYY-MM-DD/HH:MM~YYYY-MM-DD/HH:MM" ＝闭区间（端点含整分钟）
 */
async function chatlog(
  talker: string,
  params: { time?: string; limit?: number },
): Promise<WesawChatlogPage> {
  return wesawGet<WesawChatlogPage>('/chatlog', {
    talker,
    limit: params.limit ?? PAGE_MESSAGES,
    time: params.time,
  })
}

/** epoch 毫秒 → "YYYY-MM-DD/HH:MM"（weSaw 区间端点格式，本机时区） */
function minuteStr(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}/${p(d.getHours())}:${p(d.getMinutes())}`
}

/** epoch 毫秒 → 整分钟（秒/毫秒清零） */
function floorMin(ms: number): number {
  const d = new Date(ms)
  d.setSeconds(0, 0)
  return d.getTime()
}

// ---- 消息归一 ----

/** weSaw 消息时间 → epoch 毫秒 */
function tsOf(m: WesawMsg): number | null {
  if (typeof m.createTime === 'number' && m.createTime > 0) return m.createTime * 1000
  const raw = (m.datetime ?? '').trim()
  if (!raw) return null
  // weSaw 的 datetime 形如 "2026/12/15 21:46:31"，Date.parse 不吃斜杠，手工换
  const parts = raw.match(/^(\d{4})\/(\d{2})\/(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (parts) {
    const t = Date.parse(
      `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}+08:00`,
    )
    if (Number.isFinite(t)) return t
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/** 消息正文：图片/文件/语音等无文字的，按类型出占位（文件带原文件名）。 */
function textOf(m: WesawMsg): string {
  const content = (m.content ?? '').trim()
  if (content) return content
  const type = (m.type ?? '').trim()
  if (type === '图片') return '[图片]'
  if (type === '文件') {
    const title = typeof m.contentData?.title === 'string' ? m.contentData.title.trim() : ''
    return title ? `[文件：${title}]` : '[文件]'
  }
  if (type === '语音') return '[语音]'
  if (type === '视频') return '[视频]'
  if (type === '引用消息') {
    const quoted = typeof m.contentData?.content === 'string' ? m.contentData.content.trim() : ''
    return quoted ? `[引用] ${quoted}` : '[引用消息]'
  }
  return type ? `[${type}]` : '[消息]'
}

/** 我方（isSender=true）＝user，对方机器人＝assistant——与 areco transcript 口径一致。 */
function roleOf(m: WesawMsg): 'user' | 'assistant' {
  return m.isSender ? 'user' : 'assistant'
}

function toTranscript(m: WesawMsg, fallbackId: string): WeixinTranscriptMessage {
  const parts: TranscriptPart[] = [{ kind: 'text', text: clip(textOf(m), MAX_PART_TEXT) }]
  const ts = tsOf(m)
  return {
    id: m.id ?? fallbackId,
    role: roleOf(m),
    parts,
    timestamp: ts ? new Date(ts).toISOString() : null,
  }
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s
}

// ---- 端点实现 ----

/**
 * 列出挂载的微信会话（最近在前）。
 * weSaw 侧不给会话总条数（大会话要逐月窗口累加，代价高），故 messageCount 为 null。
 */
export async function listWeixinSessions(
  opts: { limit?: number; offset?: number; q?: string } = {},
): Promise<WeixinSessionListPage> {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 30))
  const offset = Math.max(0, opts.offset ?? 0)
  const q = typeof opts.q === 'string' ? opts.q.trim().toLowerCase() : ''
  const rows: WeixinSessionSummary[] = []
  for (const talker of talkers()) {
    const md5 = await md5Of(talker)
    if (!md5) continue
    let page: WesawChatlogPage
    try {
      page = await chatlog(md5, { limit: 1 })
    } catch {
      continue // 单个会话取不到不拖垮整表
    }
    const contact = page.contact ?? {}
    const last = page.messages?.[0]
    const title = (contact.m_nsNickName ?? '').trim() || null
    const endedAt = last
      ? tsOf(last)
      : typeof contact.lastTimestamp === 'number'
        ? contact.lastTimestamp * 1000
        : null
    rows.push({
      id: md5,
      title,
      model: title,
      startedAt: null,
      endedAt,
      endReason: null,
      messageCount: null,
      chatId: md5,
      chatType: contact.type ?? null,
      userId: contact.m_nsUsrName ?? null,
    })
  }
  const matched = q
    ? rows.filter(
        (s) => s.id.toLowerCase().includes(q) || (s.title ?? '').toLowerCase().includes(q),
      )
    : rows
  const list = matched.slice(offset, offset + limit)
  return { sessions: list, total: matched.length, hasMore: offset + list.length < matched.length }
}

/**
 * 单个微信会话的正文。
 * - cursor≥1e11：增量，取该时刻起的新消息
 * - before>0：更早一页，取该时刻之前的消息
 * - at>0：命中时刻窗口（搜索跳转用）
 * - 都没有：首载，最近 PAGE_MESSAGES 条
 */
export async function readWeixinTranscript(
  sessionId: string,
  opts: { cursor?: number; before?: number; at?: number; limit?: number } = {},
): Promise<WeixinTranscriptPage> {
  const empty: WeixinTranscriptPage = { exists: false, messages: [], cursor: 0 }
  if (!isKnownTalker(sessionId)) return empty
  const md5 = await md5Of(sessionId)
  if (!md5) return empty

  const limit = Math.min(500, Math.max(1, opts.limit ?? PAGE_MESSAGES))
  const cursor = Number.isFinite(opts.cursor ?? NaN) ? (opts.cursor ?? 0) : 0
  const before = Number.isFinite(opts.before ?? NaN) ? (opts.before ?? 0) : 0
  const at = Number.isFinite(opts.at ?? NaN) ? (opts.at ?? 0) : 0

  // 增量：time 给 epoch 毫秒＝自该时刻起、不限上界（边界含在内，客户端按消息 id 去重）
  if (cursor >= MS_EPOCH_FLOOR) {
    const page = await chatlog(md5, { time: String(cursor), limit: POLL_LIMIT })
    const raw = page.messages ?? []
    const msgs = raw.map((m, i) => toTranscript(m, `${cursor}:${i}`))
    const newest = raw.length ? (tsOf(raw[raw.length - 1]) ?? cursor) : cursor
    return { exists: true, messages: msgs, cursor: newest, hasMore: false }
  }

  // 命中窗口：前后各 AT_WINDOW_MS，供搜索命中直接落位
  if (at > 0) {
    const page = await chatlog(md5, {
      time: `${minuteStr(at - AT_WINDOW_MS)}~${minuteStr(at + AT_WINDOW_MS)}`,
      limit: AT_LIMIT,
    })
    const raw = page.messages ?? []
    const msgs = raw.map((m, i) => toTranscript(m, `${at}:${i}`))
    const newest = raw.length ? (tsOf(raw[raw.length - 1]) ?? at) : at
    const oldest = raw.length ? (tsOf(raw[0]) ?? at) : at
    return { exists: true, messages: msgs, cursor: newest, start: oldest, hasMore: false }
  }

  // 更早一页：窗口从窄到宽依次外扩（互不重叠），取到一页即止
  if (before > 0) {
    const older = await olderPage(md5, before, limit)
    const msgs = older.raw.map((m, i) => toTranscript(m, `${before}:${i}`))
    const oldest = older.raw.length ? (tsOf(older.raw[0]) ?? before) : before
    return { exists: true, messages: msgs, cursor: before, start: oldest, hasMore: older.hasMore }
  }

  // 首载：最近 limit 条
  const page = await chatlog(md5, { limit: limit + 1 })
  const raw = page.messages ?? []
  const slice = raw.length > limit ? raw.slice(-limit) : raw
  const msgs = slice.map((m, i) => toTranscript(m, `${i}`))
  const newest = slice.length ? (tsOf(slice[slice.length - 1]) ?? 0) : 0
  const oldest = slice.length ? (tsOf(slice[0]) ?? 0) : 0
  // 首载只拿到一页时无法断定前面还有没有：探一次（有更早窗口则 hasMore=true）
  const older = oldest > 0 ? await hasOlder(md5, oldest) : false
  return { exists: true, messages: msgs, cursor: newest, start: oldest, hasMore: older }
}

/**
 * 取「严格早于 before」的一段。
 *
 * 两个坑叠在一起（weSaw 侧口径）：
 *  ① 区间端点含整分钟 —— 窗口上界若取到 before 所在分钟，窗口里会混进比 before 更晚的消息；
 *     而同一窗口只回「最新 N 条」，那些更晚的消息会把额度吃光，滤完就空了。
 *  ② 所以分两段取：主体段上界压到 before 的上一分钟（整段都早于 before），
 *     边界分钟单独再取一次（补回同一分钟内早于 before 的那几条）。
 */
async function fetchBelow(
  md5: string,
  before: number,
  limit: number,
): Promise<{ rows: WesawMsg[]; hasMore: boolean }> {
  const minute = floorMin(before)
  const span = BACKWARD_SPANS[BACKWARD_SPANS.length - 1]
  const bulk = await chatlog(md5, {
    time: `${minuteStr(minute - 60_000 - span)}~${minuteStr(minute - 60_000)}`,
    limit: limit + 30,
  })
  const rows = (bulk.messages ?? []).filter((m) => (tsOf(m) ?? 0) < before)
  // 取数撞顶（正好 limit+30 条）说明前面还有更早的
  const hasMore = rows.length >= limit + 30
  // 边界分钟：同一分钟内早于 before 的那几条
  const edge = await chatlog(md5, {
    time: `${minuteStr(minute)}~${minuteStr(minute)}`,
    limit: 60,
  })
  const extra = (edge.messages ?? []).filter((m) => (tsOf(m) ?? 0) < before)
  return { rows: [...rows, ...extra], hasMore }
}

/**
 * 取某时刻之前更早的一页。
 * 凑满 limit 条即返回（页面后面还有更早的）；不够一页说明到头了。
 */
async function olderPage(
  md5: string,
  before: number,
  limit: number,
): Promise<{ raw: WesawMsg[]; hasMore: boolean }> {
  const { rows, hasMore } = await fetchBelow(md5, before, limit)
  if (rows.length >= limit) return { raw: rows.slice(-limit), hasMore: true }
  return { raw: rows, hasMore }
}

/** 探测某时刻之前是否还有更早的消息（取最新一条比它更早的即 true）。 */
async function hasOlder(md5: string, before: number): Promise<boolean> {
  const { rows } = await fetchBelow(md5, before, 1)
  return rows.length > 0
}

// ---- 跨会话全文搜索 ----

export interface WeixinSearchHit {
  sessionId: string
  sessionTitle: string | null
  sessionStartedAt: number | null
  role: string
  timestamp: number | null
  snippet: string
}

/**
 * 搜微信正文：走 weSaw 知识库 FTS5 索引（毫秒级，含消息文本/附件元数据/语音转写）。
 * 索引未就绪时返回空数组（不抛错），避免把「索引在建」当成故障弹到界面上。
 */
export async function searchWeixinMessages(
  q: string,
  opts: { limit?: number } = {},
): Promise<WeixinSearchHit[]> {
  const query = q.trim().slice(0, 100)
  if (!query) return []
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50))
  const hits: WeixinSearchHit[] = []
  for (const talker of talkers()) {
    const md5 = await md5Of(talker)
    if (!md5) continue
    let body: { results?: WesawKnowledgeHit[] }
    try {
      body = await wesawGet<{ results?: WesawKnowledgeHit[] }>('/knowledge/search', {
        q: query,
        talker: md5,
        limit,
      })
    } catch {
      continue // 索引未就绪 / 该会话无索引：跳过，不影响其它会话
    }
    for (const r of body.results ?? []) {
      hits.push({
        sessionId: r.conversationId ?? md5,
        sessionTitle: r.conversation ?? null,
        sessionStartedAt: null,
        role: 'assistant', // 具体归属由客户端按时间戳落位后判定
        timestamp: typeof r.timestamp === 'number' ? r.timestamp : null,
        snippet: r.snippet ?? '',
      })
    }
  }
  return hits.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).slice(0, limit)
}
