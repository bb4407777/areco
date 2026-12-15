<script setup lang="ts">
// 微信会话（只读）：读 weSaw 本地接口，直读微信原始消息（2026-12-15 改）。
// 数据源沿革：cc-connect 会话存档 → weSaw 6131。cc-connect 的 linger 桥不是实时同步，
// 微信里新到的消息要等桥转发一圈才进存档，座舱看到的永远落后一截；weSaw 直读微信库，
// 消息落库即见。服务端契约与游标口径见 services/weixin-sessions.ts（游标＝epoch 毫秒，
// 不是条序号：weSaw 没有全局序号）。
// 消「微信与 areco 割裂」的看得见那一半——此前微信侧能派活给 areco，
// 反过来在座舱里看不到微信在聊什么、派活的上下文是什么。
// 无侧栏（2026-08-04 高律师定「点微信直接就显示会话」）：微信那些「会话」不是不同的对话——
// 一个微信号 = 一个 profile = 一个 agent，它们只是同一段对话被 session_reset 切开的时间片，
// 列表隐喻本就不对。默认直接展开最近一段，顶部一个可搜索下拉切换旧时间片。
// 气泡直接复用会话对话模式的 ChatMessage.vue（2026-08-04 高律师：微信界面气泡跟对话模式不一致，
// 换成同款）——markdown 渲染、折叠工具块、复制按钮、配色变量全部单源，不再各画一份。
// 数据源沿革见服务端 services/weixin-sessions.ts（2026-11-07 由 Hermes state.db 改读 cc-connect）。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { NButton, NEmpty, NInput, NSelect, NSpin, useMessage } from 'naive-ui'
import { api } from '../api'
import ChatMessage from '../components/ChatMessage.vue'
import { useSpeechStore } from '../stores/speech'
import { transcriptSpeechId, transcriptSpeechText } from '../utils/speechText'
import {
  getNativeSpokenUntil,
  getWebSpokenUntil,
  pingWxAlive,
  queryNativeSpoken,
  spokeSyncedWithin,
  syncWxWatch,
} from '../audio/nativePlayer'
import type { TranscriptMessage, TranscriptPart } from '../../../shared/protocol'

interface WeixinSessionRow {
  id: string
  title: string | null
  model: string | null
  startedAt: number | null
  endedAt: number | null
  endReason: string | null
  /** 会话消息总数：weSaw 侧不直给，为 null */
  messageCount: number | null
  chatType: string | null
}
interface WeixinListPage {
  sessions: WeixinSessionRow[]
  total: number
  hasMore: boolean
}
/** 服务端 transcript 的 part（与 areco 原生 TranscriptMessage.parts 同形） */
interface WxPart {
  kind: 'text' | 'tool_use' | 'tool_result'
  text?: string
  name?: string
  isError?: boolean
}
interface WxMsg {
  role: string
  parts?: WxPart[]
  /** weSaw 消息 id：合并新旧消息时按它去重 */
  id?: string
  /** 服务端给的是 ISO 字符串；早期版本给秒/毫秒数字，两种都要吃 */
  timestamp?: number | string | null
}
interface WxTranscriptPage {
  exists: boolean
  messages: WxMsg[]
  /** 最新一条的 epoch 毫秒（增量游标） */
  cursor: number
  hasMore: boolean
  /** 本页最旧一条的 epoch 毫秒（向前翻页用 before=start） */
  start?: number
}
/** 服务端 /api/weixin/search 的命中行 */
interface WxSearchHit {
  sessionId: string
  sessionTitle: string | null
  sessionStartedAt: number | null
  role: string
  timestamp: number | null
  snippet: string
}

// 会话数不多（实测 24 个），一次载全供下拉选择，省掉分页与侧栏
const ALL = 500
const message = useMessage()
const speech = useSpeechStore()

const rows = ref<WeixinSessionRow[]>([])
const loading = ref(true)
const selected = ref<string | null>(null)

const msgs = ref<WxMsg[]>([])
const msgLoading = ref(false)
const msgHasMore = ref(false)
const scroller = ref<HTMLElement | null>(null)
/** 增量游标：已载最新一条的 epoch 毫秒（服务端游标＝时间戳，不是条序号） */
let cursor = 0
/** 已载最旧一条的 epoch 毫秒：向上翻页的锚（before=它） */
let oldestTs = 0

const current = computed(() => rows.value.find((r) => r.id === selected.value) ?? null)
/** 下拉选项：标题（无题回落 id 前缀）+ 最后消息时间 */
const options = computed(() =>
  rows.value.map((r) => ({
    label: `${r.title || r.id.slice(0, 15)}　·　最后消息 ${fmtTime(r.endedAt)}`,
    value: r.id,
  }))
)

/** 服务端 timestamp 可能是秒/毫秒数字，也可能是 ISO 字符串，统一成毫秒 */
function toMs(ts: number | string): number {
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return ts < 1e11 ? ts * 1000 : ts
}
function fmtTime(ts: number | string | null | undefined): string {
  if (!ts) return ''
  const d = new Date(toMs(ts))
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
/** 微信消息 → ChatMessage 的 TranscriptMessage 同形：
 *  - tool_use 的正文在 weixin 侧叫 text，映射到 input（折叠块里展示）；
 *  - 用户/工具归属由 ChatMessage 自己判（role=user 且带 text 段才算用户泡泡，同原 isSelf 规则） */
function toTranscript(m: WxMsg): TranscriptMessage {
  const parts: TranscriptPart[] = (m.parts || []).map((p) => {
    if (p.kind === 'text') return { kind: 'text', text: p.text ?? '' }
    if (p.kind === 'tool_use') return { kind: 'tool_use', name: p.name ?? '', input: p.text ?? '' }
    return { kind: 'tool_result', text: p.text ?? '', isError: !!p.isError }
  })
  return {
    role: m.role === 'user' ? 'user' : 'assistant',
    parts,
    timestamp: m.timestamp ? new Date(toMs(m.timestamp)).toISOString() : null,
  }
}
const chatMsgs = computed(() => msgs.value.map(toTranscript))

// ---- 跨会话查找 / 查找下一个（2026-08-04 高律师） ----
// 搜全部微信会话（服务端 SQL 按 msg timestamp DESC → 从新到旧），命中自动跳到对应会话。
// 当前会话搜不到 → 自动跳前一个（更旧的）会话。查找下一个也按新→旧顺序跨会话走。
// 输入即搜（防抖 300ms）；回车/↑ = 更早的命中，↓ = 更新的命中（循环）。
const searchQ = ref('')
const hits = ref<WxSearchHit[]>([])
const hitPos = ref(0)
/** 当前命中在 chatMsgs 里的下标，-1 = 无标记 */
const currentHitIdx = ref(-1)
const searching = ref(false)
let lastQ = ''
let searchTimer: number | null = null

watch(searchQ, (v) => {
  if (searchTimer !== null) window.clearTimeout(searchTimer)
  if (!v.trim()) {
    searchTimer = null
    clearSearch()
    return
  }
  searchTimer = window.setTimeout(() => {
    searchTimer = null
    void doSearch()
  }, 300)
})

async function doSearch() {
  const q = searchQ.value.trim()
  if (!q) { clearSearch(); return }
  lastQ = q
  searching.value = true
  try {
    const raw = await api.get<WxSearchHit[]>(`/api/weixin/search?q=${encodeURIComponent(q)}&limit=100`)
    // 一条消息命中多个 part（正文 + 工具段）时服务端会返回多行，落到界面上是同一个气泡：
    // 不去重则 ↑/↓ 按一下计数变了、视口纹丝不动，看着又像"没跳过去"（2026-08-05 同批修）
    const seen = new Set<string>()
    hits.value = raw.filter((h) => {
      const k = `${h.sessionId}|${h.role}|${h.timestamp}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  } catch (err) {
    message.error(`搜索失败：${(err as Error).message}`)
    hits.value = []
  } finally {
    searching.value = false
  }
  hitPos.value = 0
  if (hits.value.length) {
    await gotoHit(hits.value[0])
  } else {
    message.info(`没找到「${q}」`)
  }
}

/** 跳到指定命中：切换会话（如有）→ 命中不在屏上就按时刻拉窗口 → 精确定位 → 滚动到关键词 */
async function gotoHit(h: WxSearchHit) {
  if (h.sessionId !== selected.value) {
    await openSession(h.sessionId)
  }
  // 命中多半不在当前这一页：按命中时刻拉一个前后窗口并进屏（不再整段翻历史）
  if (h.timestamp && !loadedNear(h.timestamp)) {
    await loadWindowAround(h.timestamp)
  }

  // 精确定位：timestamp（±2s）+ 正文（只看 text part，排除工具段）含关键词
  const targetTs = h.timestamp
  const kw = lastQ.toLowerCase()
  let bestIdx = -1
  for (let i = 0; i < chatMsgs.value.length; i++) {
    const m = chatMsgs.value[i]
    // 只取 text part（跳过 tool_use/tool_result —— 工具折叠块不算对话正文）
    const textParts = m.parts.filter((p) => p.kind === 'text')
    if (!textParts.length) continue
    if (targetTs && m.timestamp) {
      const diff = Math.abs(new Date(m.timestamp).getTime() - targetTs)
      if (diff > 2000) continue
    }
    if (kw) {
      const text = textParts.map((p) => p.text).join('\n').toLowerCase()
      if (!text.includes(kw)) continue
    }
    bestIdx = i
    break // 第一个匹配就取
  }
  // 关键词对不上（检索片段与气泡正文可能差一截）时，退化成按时刻定位
  if (bestIdx < 0 && targetTs) {
    for (let i = 0; i < chatMsgs.value.length; i++) {
      const m = chatMsgs.value[i]
      if (!m.timestamp) continue
      if (Math.abs(new Date(m.timestamp).getTime() - targetTs) <= 2000) {
        bestIdx = i
        break
      }
    }
  }
  currentHitIdx.value = bestIdx
  await nextTick()
  await scrollToCurrentHit()
}

/** 命中时刻附近是否已在屏上（±2s） */
function loadedNear(ts: number): boolean {
  return msgs.value.some((m) => {
    const ms = m.timestamp ? toMs(m.timestamp) : 0
    return ms > 0 && Math.abs(ms - ts) <= 2000
  })
}

/** 按命中时刻拉一个前后窗口并进屏（搜索跳转不必整段翻历史） */
async function loadWindowAround(ts: number) {
  const id = selected.value
  if (!id) return
  try {
    const page = await api.get<WxTranscriptPage>(
      `/api/weixin/sessions/${encodeURIComponent(id)}/transcript?at=${ts}`,
    )
    msgs.value = mergeMsgs(msgs.value, page.messages)
    if (typeof page.cursor === 'number' && page.cursor > cursor) cursor = page.cursor
    if (typeof page.start === 'number' && (!oldestTs || page.start < oldestTs)) oldestTs = page.start
  } catch {
    // 窗口取不到就靠现有页定位，不打断查找
  }
}

function nextFrame(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()))
}

/**
 * 滚到当前命中的红标（mark.hl-now），滚不到红标才退回气泡。
 *
 * 坑（2026-08-05 高律师报「查找的红色高亮没显示出来」，实测定位）：命中所在会话是刚切过去
 * 全量渲染的，19800 字的 CONTEXT COMPACTION 摘要这类大气泡要好几帧布局才稳。旧写法在
 * nextTick 后就 `scrollIntoView({behavior:'smooth'})`——浏览器**按调用当刻的旧几何**算死目标偏移，
 * 再花 1.4s 平滑动画滚过去：CDP 实测视口 600ms 时已经到位（scrollTop 10949，红标差一点进视口），
 * 随后被动画一路拖回 scrollTop=972 停住，红标远在视口外，看起来就是"高亮压根没出来"。
 * 改法两条：① 瞬时滚（直接写 scrollTop），不给动画被旧几何带偏的机会；
 * ② 逐帧复查重滚，布局还在长就再修一次，直到居中收敛或滚到边界。
 * 另：只动 .msgs 这个容器，不用 scrollIntoView——它会把所有可滚祖先一起滚，页面级版式会被带歪。
 */
async function scrollToCurrentHit() {
  const idx = currentHitIdx.value
  if (idx < 0) return
  let lastHeight = -1
  let settled = 0
  // 只滚一次不够：上万字的 markdown 气泡要几十帧才长完，先滚过去会被后长出来的内容顶下去
  // （实测第一版只纠 8 帧，红标最后还是掉到视口下方 155px）。逐帧纠正，直到
  // 「容器高度不再变 + 这一帧没再动（已居中或已顶到边界）」连续 3 帧成立；60 帧(~1s) 兜底。
  for (let i = 0; i < 60; i++) {
    await nextFrame()
    if (currentHitIdx.value !== idx) return // 期间又跳去别的命中了，让新的那次接管
    const box = scroller.value
    const wrap = box?.querySelector<HTMLElement>(`[data-i="${idx}"]`)
    if (!box || !wrap) return
    // 命中气泡可能上万字，只滚到气泡顶部照样看不见关键词，优先对准红标
    const target = wrap.querySelector<HTMLElement>('mark.hl-now') ?? wrap
    const tr = target.getBoundingClientRect()
    const br = box.getBoundingClientRect()
    const delta = tr.top - br.top - Math.max(0, (box.clientHeight - tr.height) / 2)
    const height = box.scrollHeight
    const before = box.scrollTop
    if (Math.abs(delta) > 2) box.scrollTop = before + delta
    settled = height === lastHeight && box.scrollTop === before ? settled + 1 : 0
    lastHeight = height
    if (settled >= 3) return
  }
}

async function nextMatch() {
  if (!hits.value.length) return
  hitPos.value = (hitPos.value + 1) % hits.value.length
  await gotoHit(hits.value[hitPos.value])
}

async function prevMatch() {
  if (!hits.value.length) return
  hitPos.value = (hitPos.value - 1 + hits.value.length) % hits.value.length
  await gotoHit(hits.value[hitPos.value])
}

function clearSearch() {
  searchQ.value = ''
  lastQ = ''
  hits.value = []
  hitPos.value = 0
  currentHitIdx.value = -1
}

/** 回车：词没变 = 跳更早的命中（同 ↑）；词变了立即查 */
async function onSearchEnter() {
  const q = searchQ.value.trim()
  if (q && q === lastQ && hits.value.length) return nextMatch()
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer)
    searchTimer = null
  }
  await doSearch()
}

async function load() {
  loading.value = true
  try {
    const page = await api.get<WeixinListPage>(`/api/weixin/sessions?limit=${ALL}&offset=0`)
    rows.value = page.sessions
    // 直接展开最近一段：进页面即有内容，不用先点
    if (!selected.value && rows.value.length) void openSession(rows.value[0].id)
  } catch (err) {
    message.error(`加载微信会话失败：${(err as Error).message}`)
  } finally {
    loading.value = false
  }
}

/** incoming 里还没在 base 里的那些（按 weSaw 消息 id 去重；无 id 的当新的收） */
function freshMsgs(base: WxMsg[], incoming: WxMsg[]): WxMsg[] {
  const seen = new Set(base.map((m) => m.id ?? ''))
  const out: WxMsg[] = []
  for (const m of incoming) {
    const k = m.id ?? ''
    if (k) {
      if (seen.has(k)) continue
      seen.add(k)
    }
    out.push(m)
  }
  return out
}

/** 合并后按时间升序（服务端各页都是升序，跨页拼接仍按时间排） */
function mergeMsgs(base: WxMsg[], incoming: WxMsg[]): WxMsg[] {
  const add = freshMsgs(base, incoming)
  if (!add.length) return base
  return [...base, ...add].sort((a, b) => (toMs(a.timestamp ?? 0) || 0) - (toMs(b.timestamp ?? 0) || 0))
}

async function openSession(id: string) {
  selected.value = id
  currentHitIdx.value = -1
  msgs.value = []
  msgLoading.value = true
  try {
    // 首载：最近一页（游标＝epoch 毫秒，不是条序号——weSaw 没有全局序号）
    const page = await api.get<WxTranscriptPage>(
      `/api/weixin/sessions/${encodeURIComponent(id)}/transcript?cursor=0`,
    )
    msgs.value = page.messages
    msgHasMore.value = page.hasMore
    cursor = page.cursor // 最新一条的时间戳：增量轮询的水位
    oldestTs = page.start ?? 0 // 最旧一条的时间戳：向上翻页的锚
    await nextTick()
    if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
  } catch (err) {
    message.error(`加载对话失败：${(err as Error).message}`)
  } finally {
    msgLoading.value = false
    pushWatch()
  }
}

/** 消息是否有 text 正文段（纯 tool_use/tool_result 消息不高亮关键词） */
function hasTextPart(m: TranscriptMessage): boolean {
  return m.parts.some((p) => p.kind === 'text')
}

function openFromPicker(id: string) {
  clearSearch()
  void openSession(id)
}

/** 向上翻更早的一页（before＝已载最旧一条的时间戳） */
async function loadOlderMsgs() {
  if (!selected.value || !msgHasMore.value || !oldestTs || msgLoading.value) return
  const box = scroller.value
  const prevHeight = box?.scrollHeight ?? 0
  msgLoading.value = true
  try {
    const page = await api.get<WxTranscriptPage>(
      `/api/weixin/sessions/${encodeURIComponent(selected.value)}/transcript?before=${oldestTs}`,
    )
    msgs.value = mergeMsgs(msgs.value, page.messages)
    msgHasMore.value = page.hasMore
    if (typeof page.start === 'number') oldestTs = page.start
    await nextTick()
    // 前面插页后按高度差把视口顶回去，别把正在看的那条推出屏
    if (box) box.scrollTop += box.scrollHeight - prevHeight
  } catch (err) {
    message.error(`加载更早消息失败：${(err as Error).message}`)
  } finally {
    msgLoading.value = false
  }
}

/** 滚到顶部就翻更早一页（weSaw 侧历史很长，只按需拉） */
function onScroll() {
  const box = scroller.value
  if (!box) return
  if (box.scrollTop < 120) void loadOlderMsgs()
}

onMounted(() => {
  void load()
  // 开关是全局播报状态：上次开着离开本页，回来接着轮询（否则按钮显示开、实际不补新消息）
  if (speech.autoEnabled) {
    markAutoStart()
    startAutoPoll()
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  // 有些机型切后台不触发 visibilitychange：pagehide/pageshow 也推一次，保证壳手上游标是新的
  window.addEventListener('pagehide', onPageLeave)
  window.addEventListener('pageshow', onPageLeave)
})

/** 切前后台：进后台立刻停声、把游标交到「已念完」那条，由原生接手；回前台照常推游标 */
function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    // 后台只留原生一个声道：网页停声、游标不推进到已载条数，
    // 正在念和排队的让原生从头取，免得它从更后面取、把没念的漏掉
    speech.stop()
    pushWatch(handoffCursor(), true)
    return
  }
  pushWatch()
}

/** pagehide/pageshow 与 visibilitychange 同口径：进后台把游标交到已念完那条 */
function onPageLeave() {
  pushWatch()
}

/**
 * 交接游标：只算到「已念完」那条消息。
 * 游标是 epoch 毫秒（服务端游标＝时间戳），所以这里给的是最后一条念完的消息时刻。
 * 后台若把游标推到最后一条，原生会跳过网页已取未念的那几条，声音就断了。
 */
function handoffCursor(): number {
  const spokenUntil = getWebSpokenUntil()
  if (!spokenUntil) return 0
  let ts = 0
  for (const m of msgs.value) {
    const ms = m.timestamp ? toMs(m.timestamp) : 0
    if (ms > 0 && ms <= spokenUntil && ms > ts) ts = ms
  }
  return ts
}

// 播报只服务当前这一屏：换会话或离开本页即停（同会话页/群聊页口径，2026-11-08 令）
watch(selected, () => {
  speech.stop()
  // 自动播报只认一个会话：换会话即重置基线，只念换过去之后的新消息
  if (speech.autoEnabled) markAutoStart()
  pushWatch()
})

// ---- 自动播报（2026-11-19 高律师令「加个自动播报的按钮进来微信会话」） ----
// 微信是外部来消息、没有 WS 推送，靠轮询补：开着时每 5 秒取一次当前会话的新消息（cursor＝已载最新一条的
// epoch 毫秒，服务端按时刻只回增量），新到的 assistant 正文排进播报队列。只念新消息、不重放历史；
// 手动点气泡仍是单条播。离开本页即停轮询（speech.stop 只停声音，定时器单独清）。
const POLL_MS = 3000
let autoTimer: number | null = null
/** 点「自动播报」的时刻：只念这之后到的消息，历史一律不念 */
let autoSince = 0
/** 点「自动播报」时所在的会话：只念这个会话，换会话不算 */
let autoSession: string | null = null

function markAutoStart() {
  autoSince = Date.now()
  autoSession = selected.value ?? null
}

function toggleAutoSpeak() {
  const next = !speech.autoEnabled
  speech.setAutoEnabled(next)
  if (next) {
    markAutoStart()
    startAutoPoll()
  } else {
    autoSince = 0
    autoSession = null
    stopAutoPoll()
  }
  pushWatch()
}

/** 告诉壳「当前会话 + 游标 + 起播时刻」：网页进后台定时器会停，壳据此接着自己轮询 */
function pushWatch(override?: number, takeover?: boolean) {
  const id = selected.value
  const hidden = document.visibilityState === 'hidden'
  syncWxWatch({
    on: !!id && speech.autoEnabled,
    session: id ?? undefined,
    cursor: override ?? (hidden ? handoffCursor() : cursor),
    since: autoSince,
    takeover,
  })
}

function startAutoPoll() {
  if (autoTimer !== null) return
  autoTimer = window.setInterval(() => void pollNewMessages(), POLL_MS)
}

function stopAutoPoll() {
  if (autoTimer !== null) {
    window.clearInterval(autoTimer)
    autoTimer = null
  }
}

async function pollNewMessages() {
  const id = selected.value
  // 进后台一律由原生接手：网页再取一遍就会和原生各念一次（13:43 重复实证）
  if (document.hidden) return
  // 换会话/翻页加载中不轮询：此刻 msgs 正在重建，cursor 会算出满页历史，等于把旧话重念一遍
  if (!id || !speech.autoEnabled || msgLoading.value) return
  // 只念开启时那一个会话；换了会话不补念
  if (id !== autoSession) return
  try {
    // 前台心跳：原生见到 6 秒内有心跳就不接手，避免切前后台那一下两边同念
    pingWxAlive()
    // 水位问价与取消息并行：前台连续轮询时原生不会开口，刚报过就不再问，不占时间
    const ask = !spokeSyncedWithin(8000)
    const [page] = await Promise.all([
      api.get<WxTranscriptPage>(
        `/api/weixin/sessions/${encodeURIComponent(id)}/transcript?cursor=${cursor}`,
      ),
      ask ? queryNativeSpoken() : Promise.resolve(),
    ])
    if (id !== selected.value) return
    // 游标含边界时刻：同一条会被再带回来一次，按 id 去重后再进屏/进播报队列
    const fresh = freshMsgs(msgs.value, page.messages)
    if (!fresh.length) return
    const box = scroller.value
    const nearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 80
    msgs.value = mergeMsgs(msgs.value, fresh)
    if (typeof page.cursor === 'number' && page.cursor > cursor) cursor = page.cursor
    // 后台这段由壳代播过：它报回来的时间戳之前的，补载时只上屏、不再念
    const spokenUntil = getNativeSpokenUntil()
    for (const m of fresh) {
      const tm = toTranscript(m)
      const text = transcriptSpeechText(tm)
      if (!text) continue
      const ms = m.timestamp ? toMs(m.timestamp) : 0
      // 点「自动播报」之前到的旧消息一律不念
      if (ms > 0 && ms < autoSince) continue
      if (ms > 0 && ms <= spokenUntil) continue
      // id 必须与气泡同口径（ChatMessage 传的 session-id 是 weixin:<id>），否则自动播时不亮「播报中」
      speech.enqueueAuto({ messageId: transcriptSpeechId(`weixin:${id}`, tm), text, ts: ms || undefined })
    }
    pushWatch()
    if (nearBottom) {
      await nextTick()
      if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
    }
  } catch {
    // 轮询失败静默：下一轮再试，不弹错打断阅读
  }
}

onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', onPageLeave)
  window.removeEventListener('pageshow', onPageLeave)
  stopAutoPoll()
  syncWxWatch({ on: false })
  speech.stop()
})
</script>

<template>
  <div class="weixin">
    <div class="main-head">
      <NSelect
        v-model:value="selected"
        :options="options"
        :loading="loading"
        filterable
        size="small"
        placeholder="选择会话"
        class="wx-picker"
        @update:value="(v: string) => v && openFromPicker(v)"
      />
      <!-- 窄屏三行：会话选择 / 查找（含命中导航） / 模型·时间·段数；桌面仍是一行，靠 .main-head 媒体查询切 -->
      <div class="wx-tools">
        <NInput
          v-model:value="searchQ"
          size="small"
          clearable
          placeholder="查找对话内容…"
          class="wx-search"
          :loading="searching"
          @keyup.enter="onSearchEnter"
          @clear="clearSearch"
        >
          <template #prefix>🔍</template>
        </NInput>
        <template v-if="hits.length">
          <span class="match-count">{{ hitPos + 1 }}/{{ hits.length }}</span>
          <NButton size="tiny" quaternary title="更早的命中（回车同）" @click="nextMatch">↑</NButton>
          <NButton size="tiny" quaternary title="更新的命中" @click="prevMatch">↓</NButton>
        </template>
        <!-- 模型行 + 自动播报（2026-11-19 高律师令：按钮放模型旁边）；开着才轮询新消息 -->
        <div class="wx-meta">
          <span v-if="current" class="main-sub">
            {{ current.model || '微信' }} · 最后消息 {{ fmtTime(current.endedAt) }} · 实时读 weSaw
          </span>
          <button
            type="button"
            class="auto-speak"
            :class="{ on: speech.autoEnabled }"
            :title="speech.autoEnabled ? '新消息自动播报中，点一下关掉' : '打开后新到的微信回复自动念出来（只念新的，不重放历史）'"
            @click="toggleAutoSpeak"
          >
            {{ speech.autoEnabled ? '🔊 自动播报' : '🔇 自动播报' }}
          </button>
        </div>
      </div>
    </div>

    <NSpin v-if="loading && !msgs.length" class="main-empty" />
    <NEmpty v-else-if="!rows.length" description="没有微信会话" class="main-empty" />
    <NSpin v-else-if="msgLoading && !msgs.length" class="main-empty" />
    <div v-else ref="scroller" class="msgs" @scroll="onScroll">
      <div
        v-for="(m, i) in chatMsgs"
        :key="i"
        class="msg-wrap"
        :class="{ 'hit-now': i === currentHitIdx }"
        :data-i="i"
      >
        <ChatMessage :message="m" :agent-label="current?.model || '微信'" :highlight="lastQ && hasTextPart(m) ? lastQ : undefined" :highlight-active="i === currentHitIdx" speakable :session-id="`weixin:${selected}`" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.weixin {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* ---- 右主区：气泡流交给 ChatMessage.vue（与会话对话模式同组件），这里只留容器 ---- */
.main-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}

/* 无命中/无当前会话时会坍缩，整组占满剩余宽度，内部仍是一行 */
.wx-tools {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.main-sub {
  font-size: 11px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

/* 模型行 + 自动播报钮（按钮就挨在模型文字后面） */
.wx-meta {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
}
.auto-speak {
  flex: 0 0 auto;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.12s, border-color 0.12s, background 0.12s;
}
.auto-speak:hover {
  color: var(--text);
}
.auto-speak.on {
  border-color: var(--accent);
  background: var(--chip-bg);
  color: var(--accent);
}

.main-empty {
  margin-top: 60px;
}

/* 与 TranscriptView .stream 同口径：容器不管气泡间距，气泡自带 padding */
.msgs {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 0;
  display: flex;
  flex-direction: column;
  overscroll-behavior: contain;
}

.more-btn {
  align-self: center;
  margin-bottom: 6px;
}

.wx-picker {
  width: 280px;
  max-width: 55vw;
}

.wx-search {
  width: 220px;
  max-width: 40vw;
  flex: 0 0 auto;
}

.match-count {
  font-size: 11px;
  color: var(--muted);
  flex: 0 0 auto;
}

/* 查找命中：当前命中气泡整段加 accent 左边条 + 浅底；关键词本身的黄/红标由
   ChatMessage 的 highlight prop 注进 markdown（mark.hl / mark.hl-now），两层是配合不是二选一 */
.msg-wrap {
  border-radius: 10px;
}

.msg-wrap.hit-now {
  background: var(--chip-bg);
  box-shadow: inset 3px 0 0 var(--accent);
}

/* 窄屏（手机/半屏）：顶栏拆成 3 行——会话选择 / 查找（含 ↑↓ 命中导航） / 模型·时间·段数 */
@media (max-width: 768px) {
  .main-head {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    padding: 8px 10px;
  }
  .wx-picker {
    width: 100%;
    max-width: none;
  }
  .wx-tools {
    flex-wrap: wrap;
    gap: 6px;
  }
  .wx-search {
    flex: 1 1 160px;
    width: auto;
    max-width: none;
  }
  .wx-meta {
    flex: 1 0 100%;
  }
  .main-sub {
    flex: 1 1 0;
  }
  .auto-speak {
    padding: 5px 10px;
    font-size: 12px;
  }
}
</style>
