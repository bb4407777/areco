<script setup lang="ts">
// 案件（caselist）：清单取 caselist 全量索引（Desktop 在办＋Documents 旧档），照 weSaw 板块的
// 两栏版式——左列是案卷（按分类、可搜案号/当事人/案由），右列是该案的跟进 agent 对话。
//
// 每个案卷最多绑一个 agent：没绑时可在本页新建（cwd 就是案卷目录）或把已有会话绑过来；
// 没显式绑定但某个会话的 cwd 落在该案卷里时自动认领（在案卷里开的 agent 天然属于本案）。
// 正文走 areco 自己的 /api/sessions/:id/transcript，输入走 PromptBar（ws sendline），
// 与座舱页同一条链路——这里不另存会话，也不改案卷 README。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NDrawer, NDrawerContent, NEmpty, NInput, NModal, NSelect, NSpin, useMessage } from 'naive-ui'
import { api } from '../api'
import ChatMessage from '../components/ChatMessage.vue'
import PromptBar from '../components/PromptBar.vue'
import { useSessionsStore } from '../stores/sessions'
import { useSpeechStore } from '../stores/speech'
import { useUiStore } from '../stores/ui'
import { statusTagText, templateLabel } from '../utils/format'
import type { SessionStatus, SessionSummary, TranscriptMessage, TranscriptPage } from '../../../shared/protocol'
import type { TrafficState } from '../../../shared/traffic'

interface CaseAgent {
  sessionId: string
  name: string
  status: string
  trafficState: string
  templateId: string
  updatedAt: number
  source: 'bound' | 'cwd'
}

interface CaseEntry {
  id: string
  path: string
  folder: string
  category: string
  firm: string
  code: string
  name: string
  cause: string
  stages: string[]
  client: string
  opponent: string
  status: string
  matterType: string
  authorization: string
  updatedAt: number
  updatedLabel: string
  agent: CaseAgent | null
}

interface CaseListPage {
  cases: CaseEntry[]
  categories: string[]
  counts: { all: number; byCategory: Record<string, number> }
  updatedAt: number
}

const POLL_MS = 2500
const message = useMessage()
const speech = useSpeechStore()
const ui = useUiStore()
const store = useSessionsStore()
const route = useRoute()
const router = useRouter()

/**
 * 手机单栏把「正在看哪个案卷」写进路由（/cases/:id）：iOS 壳边缘右滑是历史后退，
 * 这样退的是「案卷 → 列表」这一层；桌面仍本地选中、不动 URL（照 weSaw 同一套）。
 */
const routeCaseId = computed(() => {
  const id = route.params.id
  return (Array.isArray(id) ? id[0] : id) || null
})

const cases = ref<CaseEntry[]>([])
const categories = ref<string[]>([])
const counts = ref({ all: 0, byCategory: {} as Record<string, number> })
const category = ref('全部')
const q = ref('')
const loading = ref(true)
const selectedId = ref<string | null>(null)

const current = computed(() => cases.value.find((c) => c.id === selectedId.value) ?? null)
const currentAgentSession = computed<SessionSummary | undefined>(() =>
  current.value?.agent ? store.byId(current.value.agent.sessionId) : undefined
)
/** 以 WS 推送的实时状态为准；store 尚未就绪时退回接口里的快照 */
const agentStatus = computed(() => currentAgentSession.value?.status ?? current.value?.agent?.status ?? '')
const agentTraffic = computed(() => currentAgentSession.value?.trafficState ?? current.value?.agent?.trafficState ?? '')
const agentLive = computed(() => agentStatus.value === 'running' || agentStatus.value === 'spawning')
const agentWorking = computed(() => agentLive.value && agentTraffic.value === 'working')
const agentLabel = computed(() => {
  const s = currentAgentSession.value
  const agent = current.value?.agent
  if (!s || !agent) return 'Agent'
  return templateLabel(s, store.templates) || s.name
})
const agentStatusTag = computed(() =>
  statusTagText({
    status: (agentStatus.value || 'exited') as SessionStatus,
    trafficState: (agentTraffic.value || 'exited') as TrafficState,
  })
)

/**
 * 列表排序＝跟进 agent 最后干活的时间倒序（正在跑的自然在最上面）。
 * store 是 WS 实时推送的，agent 一出活就重排，不用等接口刷新；没 agent 的按案卷修改时间垫底。
 */
const lastWorkAt = (c: CaseEntry): number => {
  const live = c.agent ? store.byId(c.agent.sessionId) : undefined
  if (live) return Math.max(live.trafficUpdatedAt ?? 0, live.startedAt ?? 0, live.createdAt)
  return c.agent?.updatedAt ?? 0
}
const orderedCases = computed(() =>
  [...cases.value].sort((a, b) => {
    const ka = lastWorkAt(a)
    const kb = lastWorkAt(b)
    if (ka !== kb) return kb - ka
    if (!!a.agent !== !!b.agent) return a.agent ? -1 : 1
    return b.updatedAt - a.updatedAt || a.folder.localeCompare(b.folder, 'zh-Hans-CN')
  })
)

const now = ref(Date.now())
/** 行尾时间：有 agent 显示「最后一次干活」（刚刚／N分钟前…），没有就还是案卷日期 */
function timeLabelOf(c: CaseEntry): string {
  const at = lastWorkAt(c)
  if (!at) return c.updatedLabel.slice(5)
  const m = Math.floor((now.value - at) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m}分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}小时前`
  if (h < 48) return '昨天'
  if (h < 24 * 7) return `${Math.floor(h / 24)}天前`
  return c.updatedLabel.slice(5)
}

const tabItems = computed(() => [
  { key: '全部', label: '全部', count: counts.value.all },
  ...categories.value.map((c) => ({ key: c, label: c, count: counts.value.byCategory[c] ?? 0 })),
])

/** 案卷头像：案号里的类别字（民/刑/代/咨/仲/非），没案号就取文件夹首字 */
function glyph(c: CaseEntry): string {
  const m = c.code.match(/^\d{2}(.)/)
  return m?.[1] ?? (c.folder || '?').charAt(0)
}

const dotClass = (c: CaseEntry) => {
  if (!c.agent) return ''
  const live = store.byId(c.agent.sessionId)
  const status = live?.status ?? c.agent.status
  const traffic = live?.trafficState ?? c.agent.trafficState
  if (status === 'exited' || status === 'error') return 'off'
  if (traffic === 'working') return 'busy'
  if (traffic === 'needs-user') return 'todo'
  return 'idle'
}
const DOT_TITLE: Record<string, string> = {
  busy: 'Agent 正在处理本案',
  todo: 'Agent 等你确认',
  idle: 'Agent 在线，待命',
  off: 'Agent 已退出',
}

const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n)}…` : s)

async function load(): Promise<void> {
  loading.value = true
  try {
    const kw = q.value.trim()
    const page = await api.get<CaseListPage>(
      `/api/cases?category=${encodeURIComponent(category.value)}${kw ? `&q=${encodeURIComponent(kw)}` : ''}`
    )
    cases.value = page.cases
    categories.value = page.categories
    counts.value = page.counts
    // 选中的案卷不在本列就换人；手机停在列表，桌面展开第一条
    const keep = selectedId.value && (cases.value.some((c) => c.id === selectedId.value) || selectedId.value === routeCaseId.value)
    if (!keep) {
      selectedId.value = null
      clearMessages()
      if (cases.value.length && !ui.isMobile) void openCase(cases.value[0])
    } else if (selectedId.value) {
      const fresh = cases.value.find((c) => c.id === selectedId.value)
      if (fresh && !msgs.value.length && fresh.agent) void loadTail(fresh.agent.sessionId)
    }
  } catch (err) {
    message.error(`加载案卷失败：${(err as Error).message}`)
  } finally {
    loading.value = false
  }
}

// ---- 对话正文（与座舱对话同源：/api/sessions/:id/transcript）----

const msgs = ref<TranscriptMessage[]>([])
const msgLoading = ref(false)
const scroller = ref<HTMLElement | null>(null)
const hasMore = ref(false)
let cursor = 0
let start = 0
let gen = 0

function clearMessages(): void {
  msgs.value = []
  cursor = 0
  start = 0
  hasMore.value = false
}

const nearBottom = (el: HTMLElement | null): boolean => !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80

async function loadTail(sid: string): Promise<void> {
  const my = ++gen
  msgLoading.value = true
  try {
    const page = await api.get<TranscriptPage>(`/api/sessions/${encodeURIComponent(sid)}/transcript?cursor=0`)
    if (my !== gen) return
    msgs.value = page.messages
    cursor = page.cursor
    start = page.start ?? 0
    hasMore.value = page.hasMore ?? false
    await nextTick()
    if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
  } catch (err) {
    if (my === gen) message.error(`加载对话失败：${(err as Error).message}`)
  } finally {
    if (my === gen) msgLoading.value = false
  }
}

async function loadOlder(): Promise<void> {
  const agent = current.value?.agent
  if (!agent || !hasMore.value || msgLoading.value) return
  const my = gen
  const el = scroller.value
  const before = el ? el.scrollHeight - el.scrollTop : 0
  msgLoading.value = true
  try {
    const page = await api.get<TranscriptPage>(
      `/api/sessions/${encodeURIComponent(agent.sessionId)}/transcript?before=${start}`
    )
    if (my !== gen) return
    msgs.value = [...page.messages, ...msgs.value]
    start = page.start ?? 0
    hasMore.value = page.hasMore ?? false
    await nextTick()
    if (el) el.scrollTop = el.scrollHeight - before
  } catch (err) {
    message.error(`加载更早失败：${(err as Error).message}`)
  } finally {
    if (my === gen) msgLoading.value = false
  }
}

/** 跟读：agent 跑动时逐条追加；用户上翻看旧消息时不抢滚动位置 */
async function poll(): Promise<void> {
  const agent = current.value?.agent
  if (!agent || document.visibilityState !== 'visible') return
  const my = gen
  try {
    const el = scroller.value
    const atBottom = nearBottom(el)
    const page = await api.get<TranscriptPage>(
      `/api/sessions/${encodeURIComponent(agent.sessionId)}/transcript?cursor=${cursor}`
    )
    if (my !== gen) return
    if (page.start !== undefined) {
      // 尾页（首载或条数收缩重置）：整页替换
      msgs.value = page.messages
      cursor = page.cursor
      start = page.start ?? 0
      hasMore.value = page.hasMore ?? false
      if (atBottom) {
        await nextTick()
        if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
      }
      return
    }
    if (!page.messages.length) return
    cursor = page.cursor
    msgs.value = [...msgs.value, ...page.messages]
    if (atBottom) {
      await nextTick()
      if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
    }
  } catch {
    /* 网络抖动下一轮再试 */
  }
}

function onVisible(): void {
  if (document.visibilityState === 'visible') void poll()
}
document.addEventListener('visibilitychange', onVisible)
window.addEventListener('focus', onVisible)

// ---- 选中案卷 ----

async function openCase(c: CaseEntry): Promise<void> {
  if (ui.isMobile && routeCaseId.value !== c.id) void router.push(`/cases/${encodeURIComponent(c.id)}`)
  selectedId.value = c.id
  clearMessages()
  speech.stop()
  if (c.agent) await loadTail(c.agent.sessionId)
}

function back(): void {
  if (ui.isMobile && routeCaseId.value) {
    if (String(history.state?.back ?? '').startsWith('/cases')) router.back()
    else void router.replace('/cases')
    return
  }
  selectedId.value = null
  clearMessages()
  speech.stop()
}

watch(routeCaseId, (id) => {
  if (id) {
    if (id !== selectedId.value) {
      const c = cases.value.find((x) => x.id === id)
      if (c) void openCase(c)
      else {
        // 刷新/深链进来：列表还没到时记下 id，加载完再对
        selectedId.value = id
      }
    }
  } else if (selectedId.value && !ui.isMobile) {
    selectedId.value = null
    clearMessages()
  }
})

// 搜索走后端（百来个案卷，其实一次就能全拉，留后端是为了将来缩窗口）
let typing: ReturnType<typeof setTimeout> | null = null
watch(q, () => {
  if (typing) clearTimeout(typing)
  typing = setTimeout(() => void load(), 250)
})
watch(category, () => void load())

// ---- 分配 agent ----

const assignOpen = ref(false)
const assignMode = ref<'new' | 'existing'>('new')
const assignTemplate = ref<string | null>(null)
const assignSession = ref<string | null>(null)
const assignName = ref('')
const assigning = ref(false)

const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish'])
const templateOptions = computed(() =>
  store.enabledTemplates
    .filter((t) => !SHELLS.has(t.command.split('/').pop() ?? ''))
    .map((t) => ({ label: t.name, value: t.id }))
)
const sessionOptions = computed(() =>
  store.boardSessions
    .slice(0, 80)
    .map((s) => ({
      label: `${s.name}（${statusTagText(s)}）· ${s.cwd.replace(/^\/Users\/[^/]+/, '~')}`,
      value: s.id,
    }))
)
const canAssign = computed(() =>
  assignMode.value === 'new' ? !!assignTemplate.value : !!assignSession.value
)

// 委托人栏常写成「未定（伤者＝黎杏兰…）」这类长备注，会话名只取人名，取不到退回当事人名
function clientShort(client: string, fallback: string): string {
  const head = (client || '').split(/[（(；;，,、\s]/)[0].trim()
  if (!head || /^(未定|待定|无|不详|-)$/.test(head)) return fallback
  return head
}

function openAssign(): void {
  const c = current.value
  if (!c) return
  assignMode.value = 'new'
  assignTemplate.value = store.enabledTemplates.find((t) => !SHELLS.has(t.command.split('/').pop() ?? ''))?.id ?? null
  assignSession.value = null
  assignName.value = `${c.code} ${clientShort(c.client, c.name)}`.trim()
  assignOpen.value = true
}

async function submitAssign(): Promise<void> {
  const c = current.value
  if (!c || !canAssign.value) return
  assigning.value = true
  try {
    const body =
      assignMode.value === 'new'
        ? { path: c.path, templateId: assignTemplate.value, name: assignName.value.trim() }
        : { path: c.path, sessionId: assignSession.value }
    const res = await api.post<{ case: CaseEntry; sessionId: string }>('/api/cases/agent', body)
    const i = cases.value.findIndex((x) => x.id === c.id)
    if (i >= 0) cases.value[i] = res.case
    assignOpen.value = false
    clearMessages()
    if (res.case.agent) await loadTail(res.case.agent.sessionId)
  } catch (err) {
    message.error(`分配失败：${(err as Error).message}`)
  } finally {
    assigning.value = false
  }
}

async function unbind(): Promise<void> {
  const c = current.value
  if (!c || !c.agent) return
  const ok = window.confirm(`解除「${c.name}」与 agent「${c.agent.name}」的绑定？会话本身不会被删除。`)
  if (!ok) return
  try {
    const res = await api.post<{ case: CaseEntry }>('/api/cases/agent/unbind', { path: c.path })
    const i = cases.value.findIndex((x) => x.id === c.id)
    if (i >= 0) cases.value[i] = res.case
    assignOpen.value = false
    clearMessages()
  } catch (err) {
    message.error(`解除失败：${(err as Error).message}`)
  }
}

async function restartAgent(): Promise<void> {
  const sid = current.value?.agent?.sessionId
  if (!sid) return
  try {
    await store.restart(sid, true)
    message.success('已重新拉起 agent')
  } catch (err) {
    message.error(`重启失败：${(err as Error).message}`)
  }
}

async function openFolder(): Promise<void> {
  const c = current.value
  if (!c) return
  try {
    await api.post('/api/files/open', { path: c.path })
  } catch (err) {
    message.error(`打开失败：${(err as Error).message}`)
  }
}

// 驻留时轮询正文（agent 跑完不回推，按周期刷新追）
let timer: ReturnType<typeof setInterval> | null = null
watch(
  () => current.value?.agent?.sessionId,
  (sid) => {
    if (timer) clearInterval(timer)
    timer = null
    if (!sid) return
    timer = setInterval(() => void poll(), POLL_MS)
  }
)

// 相对时间（n分钟前）要自己走表，否则停在页面上一小时还写「3分钟前」
let clock: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  void load()
  if (routeCaseId.value) selectedId.value = routeCaseId.value
  clock = setInterval(() => (now.value = Date.now()), 30_000)
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
  if (clock) clearInterval(clock)
  speech.stop()
  document.removeEventListener('visibilitychange', onVisible)
  window.removeEventListener('focus', onVisible)
})
</script>

<template>
  <div class="cases" :class="{ 'has-selection': !!current }">
    <aside class="sidebar">
      <div class="sb-head">
        <div class="sb-title-row">
          <h2>案件</h2>
          <span class="sb-count">{{ counts.all }} 个案卷</span>
        </div>
        <div class="sb-search">
          <input v-model="q" type="search" placeholder="搜索案号 / 当事人 / 案由" spellcheck="false" />
        </div>
      </div>

      <div class="sb-tabs" role="tablist">
        <button
          v-for="t in tabItems"
          :key="t.key"
          type="button"
          role="tab"
          :aria-selected="category === t.key"
          :class="{ active: category === t.key }"
          @click="category = t.key"
        >
          {{ t.label }}<span class="sb-tab-count">{{ t.count }}</span>
        </button>
      </div>

      <NSpin v-if="loading" size="small" class="sb-spin" />
      <div v-else class="sb-list">
        <button
          v-for="c in orderedCases"
          :key="c.id"
          type="button"
          class="session-item"
          :class="{ active: c.id === selectedId }"
          :title="c.folder"
          @click="openCase(c)"
        >
          <span class="session-active-mark" aria-hidden />
          <span class="case-avatar" :class="`cat-${c.category}`">{{ glyph(c) }}</span>
          <span class="session-body">
            <span class="session-top">
              <span class="session-name">{{ c.name }}</span>
              <span v-if="timeLabelOf(c)" class="session-time">{{ timeLabelOf(c) }}</span>
            </span>
            <span class="session-summary">
              {{ c.code || '未编号' }}<template v-if="c.cause"> · {{ short(c.cause, 26) }}</template
              ><template v-if="c.stages.length"> · {{ c.stages.join('/') }}</template>
            </span>
          </span>
          <span
            v-if="c.agent"
            class="session-agent-dot"
            :class="dotClass(c)"
            :title="DOT_TITLE[dotClass(c)] || '已分配 agent'"
            aria-hidden
          />
        </button>
        <NEmpty v-if="!orderedCases.length" size="small" description="没有匹配的案卷" class="sb-empty" />
      </div>
    </aside>

    <section class="pane">
      <header class="pane-head">
        <button type="button" class="pane-back" aria-label="返回列表" @click="back">‹</button>
        <div class="pane-titles">
          <span class="pane-name">{{ current?.name || '案件' }}</span>
          <span v-if="current" class="pane-sub">{{ current.code || current.category }}</span>
        </div>
        <div v-if="current" class="pane-actions">
          <button type="button" class="ghost-btn" @click="void openFolder()">打开案卷</button>
          <button type="button" class="ghost-btn primary" @click="openAssign">
            {{ current.agent ? '更换 Agent' : '分配 Agent' }}
          </button>
        </div>
      </header>

      <div v-if="current" class="facts">
        <div class="fact">
          <span class="fact-label">委托人</span>
          <span class="fact-value">{{ current.client || '—' }}</span>
        </div>
        <div class="fact">
          <span class="fact-label">对方</span>
          <span class="fact-value">{{ current.opponent || '—' }}</span>
        </div>
        <div class="fact">
          <span class="fact-label">所别</span>
          <span class="fact-value">{{ current.firm || '—' }}</span>
        </div>
        <div class="fact">
          <span class="fact-label">案由</span>
          <span class="fact-value">{{ current.cause || '—' }}</span>
        </div>
        <div class="fact">
          <span class="fact-label">阶段</span>
          <span class="fact-value">{{ current.stages.join(' / ') || '—' }}</span>
        </div>
        <div v-if="current.authorization" class="fact wide">
          <span class="fact-label">授权范围</span>
          <span class="fact-value" :title="current.authorization">{{ short(current.authorization, 140) }}</span>
        </div>
        <div class="fact wide path">
          <span class="fact-label">案卷</span>
          <button
            v-if="!ui.isMobile"
            type="button"
            class="fact-value path-link"
            :title="`${current.path}\n点击在 Finder 中打开`"
            @click="void openFolder()"
          >
            {{ current.path.replace(/^\/Users\/[^/]+/, '~') }}
          </button>
          <span v-else class="fact-value" :title="current.path">{{
            current.path.replace(/^\/Users\/[^/]+/, '~')
          }}</span>
        </div>
        <div v-if="current.agent" class="fact wide agent-fact">
          <span class="fact-label">跟进 Agent</span>
          <span class="fact-value">
            {{ current.agent.name }}
            <span class="agent-meta" :class="dotClass(current)">
              {{ agentLive ? agentStatusTag : '已退出' }}
            </span>
            <span class="agent-meta">{{ current.agent.source === 'bound' ? '已分配' : '按工作目录自动认领' }}</span>
          </span>
        </div>
      </div>

      <NSpin v-if="msgLoading && !msgs.length" class="pane-empty" />
      <NEmpty
        v-else-if="current && !current.agent"
        class="pane-empty"
        description="这个案卷还没有跟进 agent"
      >
        <template #extra>
          <button type="button" class="empty-cta" @click="openAssign">分配 Agent 跟进此案</button>
        </template>
      </NEmpty>
      <NEmpty
        v-else-if="current && current.agent && !msgs.length && !agentLive"
        class="pane-empty"
        description="这个 agent 还没有对话记录"
      />
      <div v-else-if="current" ref="scroller" class="msgs">
        <button v-if="hasMore" type="button" class="load-older" :disabled="msgLoading" @click="void loadOlder()">
          {{ msgLoading ? '加载中…' : '加载更早' }}
        </button>
        <div v-for="(m, i) in msgs" :key="i" class="msg-wrap">
          <ChatMessage
            :message="m"
            :agent-label="agentLabel"
            :session-id="`case:${current.id}`"
            speakable
          />
        </div>
        <div v-if="agentWorking" class="pane-typing">agent 正在处理…</div>
      </div>

      <div v-if="current?.agent" class="composer-wrap">
        <div v-if="!agentLive" class="composer-hint">
          <span>Agent 已退出（{{ statusTagText({ status: agentStatus as never, trafficState: agentTraffic as never }) }}）</span>
          <button type="button" @click="void restartAgent()">重新拉起</button>
        </div>
        <PromptBar
          :session-id="current.agent.sessionId"
          :disabled="!agentLive"
          :placeholder="agentLive ? '交代这个案子的事，回车发送…' : 'Agent 未在运行'"
        />
      </div>
    </section>

    <component
      :is="ui.isMobile ? NDrawer : NModal"
      :show="assignOpen"
      v-bind="
        ui.isMobile
          ? { placement: 'bottom', height: '68%' }
          : { preset: 'card', title: current?.agent ? '更换跟进 Agent' : '分配跟进 Agent', style: 'width: 480px' }
      "
      @update:show="(v: boolean) => (assignOpen = v)"
    >
      <component :is="ui.isMobile ? NDrawerContent : 'div'" v-bind="ui.isMobile ? { title: '分配跟进 Agent' } : {}">
        <div class="assign-form">
          <p class="assign-case">{{ current?.folder }}</p>
          <div class="mode-tabs">
            <button type="button" :class="{ active: assignMode === 'new' }" @click="assignMode = 'new'">新建 Agent</button>
            <button type="button" :class="{ active: assignMode === 'existing' }" @click="assignMode = 'existing'">
              绑定已有会话
            </button>
          </div>

          <template v-if="assignMode === 'new'">
            <label class="field-label">模板</label>
            <n-select v-model:value="assignTemplate" :options="templateOptions" placeholder="选择 agent 模板" />
            <label class="field-label">会话名</label>
            <n-input v-model:value="assignName" placeholder="留空用案卷文件夹名" />
            <p class="assign-hint">新会话的工作目录＝这个案卷目录，agent 一进就能读案卷三件。</p>
          </template>
          <template v-else>
            <label class="field-label">已有会话</label>
            <n-select
              v-model:value="assignSession"
              :options="sessionOptions"
              filterable
              placeholder="选择看板上的会话"
            />
            <p class="assign-hint">只改归属，不动会话本身；工作目录不在本案的会话读不到案卷。</p>
          </template>

          <div class="assign-actions">
            <button v-if="current?.agent" type="button" class="unbind-btn" @click="void unbind()">解除绑定</button>
            <span class="spacer" />
            <n-button @click="assignOpen = false">取消</n-button>
            <n-button type="primary" :loading="assigning" :disabled="!canAssign" @click="void submitAssign()">
              确定
            </n-button>
          </div>
        </div>
      </component>
    </component>
  </div>
</template>

<style scoped>
.cases {
  flex: 1;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  display: flex;
  overflow: hidden;
  background: var(--bg);
}

/* ---- 左：案卷列表（与 weSaw 会话行同尺寸同节奏）---- */

.sidebar {
  width: 320px;
  max-width: 100%;
  flex: 0 0 320px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--panel);
}

.sb-head {
  flex: 0 0 auto;
  min-width: 0;
  padding: 12px 10px 10px;
  border-bottom: 1px solid var(--border);
}

.sb-title-row {
  display: flex;
  min-width: 0;
  align-items: baseline;
  justify-content: space-between;
  padding: 0 2px 10px;
}

.sb-title-row h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--text);
}

.sb-count {
  font-size: 12px;
  color: var(--faint);
}

.sb-search input {
  box-sizing: border-box;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  color: var(--text);
  font: 14px/20px inherit;
  outline: none;
  -webkit-appearance: none;
}

.sb-search input::placeholder {
  color: var(--faint);
}

.sb-search input:focus {
  border-color: var(--accent);
}

.sb-tabs {
  box-sizing: border-box;
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  min-width: 0;
  padding: 6px 8px 8px;
  border-bottom: 1px solid var(--border);
}

.sb-tabs button {
  flex: 0 1 auto;
  min-width: 0;
  padding: 4px 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font: 600 12px/19px inherit;
  white-space: nowrap;
  cursor: pointer;
}

.sb-tabs button:hover {
  color: var(--text);
}

.sb-tabs button.active {
  background: var(--chip-bg);
  color: var(--text);
}

.sb-tab-count {
  margin-left: 3px;
  color: var(--faint);
  font-size: 10px;
  font-weight: 500;
}

.sb-list {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 8px 8px 12px;
  overscroll-behavior: contain;
}

.session-item {
  box-sizing: border-box;
  position: relative;
  width: 100%;
  min-width: 0;
  min-height: 58px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px 8px 13px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.session-item:hover,
.session-item.active {
  background: var(--chip-bg);
}

.session-active-mark {
  position: absolute;
  top: 10px;
  bottom: 10px;
  left: 0;
  width: 3px;
  border-radius: 0 999px 999px 0;
  background: transparent;
}

.session-item.active .session-active-mark {
  background: var(--accent);
}

.case-avatar {
  width: 40px;
  height: 40px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--chip-bg);
  color: var(--accent);
  font-size: 16px;
  font-weight: 700;
}

.case-avatar.cat-民事 {
  background: #0ea37318;
  color: #0ea373;
}

.case-avatar.cat-刑事 {
  background: #e5484d18;
  color: #e5484d;
}

.case-avatar.cat-代立案 {
  background: #3b82f618;
  color: #3b82f6;
}

.case-avatar.cat-咨询 {
  background: #eab30822;
  color: #a16207;
}

.case-avatar.cat-非诉 {
  background: #8b5cf618;
  color: #8b5cf6;
}

.session-body {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
}

.session-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.session-name {
  overflow: hidden;
  font-size: 14px;
  font-weight: 600;
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-time {
  flex-shrink: 0;
  color: var(--faint);
  font-size: 12px;
  line-height: 16px;
}

.session-summary {
  overflow: hidden;
  color: var(--muted);
  font-size: 13px;
  line-height: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-agent-dot {
  flex: 0 0 auto;
  align-self: center;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.session-agent-dot.idle {
  background: #22c55e;
  box-shadow: 0 0 0 3px #22c55e22;
}

.session-agent-dot.busy {
  background: #ef4444;
  box-shadow: 0 0 0 3px #ef444422;
}

.session-agent-dot.todo {
  background: #eab308;
  box-shadow: 0 0 0 3px #eab30822;
}

.session-agent-dot.off {
  background: #6b7280;
  box-shadow: 0 0 0 3px #6b728022;
}

.sb-empty {
  padding: 10px 8px;
  font-size: 12px;
  color: var(--faint);
}

.sb-spin {
  margin: 40px auto;
}

/* ---- 右：案卷卡片 + agent 对话 ---- */

.pane {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}

.pane-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bar);
}

.pane-back {
  display: none;
  border: 0;
  background: none;
  color: var(--text);
  font-size: 24px;
  line-height: 1;
  padding: 0 4px;
  cursor: pointer;
}

.pane-titles {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.pane-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pane-sub {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--faint);
}

.pane-actions {
  flex: 0 0 auto;
  display: flex;
  gap: 6px;
}

.ghost-btn {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--panel);
  color: var(--muted);
  font: 500 12px/26px inherit;
  white-space: nowrap;
  cursor: pointer;
}

.ghost-btn:hover {
  color: var(--text);
  border-color: var(--border-strong);
}

.ghost-btn.primary {
  border-color: var(--accent);
  color: var(--accent);
}

/* 案卷事实条：两列紧凑网格，长字段整行 */
.facts {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px 18px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  font-size: 12px;
  line-height: 18px;
}

.fact {
  min-width: 0;
  display: flex;
  gap: 8px;
}

.fact.wide {
  grid-column: 1 / -1;
}

.fact-label {
  flex: 0 0 auto;
  color: var(--faint);
}

.fact-value {
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fact.path .fact-value {
  color: var(--muted);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  font-size: 11px;
}

/* 案卷路径＝可点入口：点击在 Finder 中打开该案卷夹（caselist 同一套操作） */
.fact.path .path-link {
  appearance: none;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  text-align: left;
  cursor: pointer;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 2px;
  transition:
    color 0.15s,
    text-decoration-color 0.15s;
}

.fact.path .path-link:hover,
.fact.path .path-link:focus-visible {
  color: var(--accent);
  text-decoration-color: currentColor;
  outline: none;
}

.agent-meta {
  margin-left: 8px;
  color: var(--faint);
  font-size: 11px;
}

.agent-meta.busy {
  color: #ef4444;
}

.agent-meta.todo {
  color: #b45309;
}

.agent-meta.idle {
  color: #15803d;
}

.pane-empty {
  margin: auto 0;
}

.empty-cta {
  height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font: 600 13px/34px inherit;
  cursor: pointer;
}

.msgs {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 10px 0;
  display: flex;
  flex-direction: column;
  overscroll-behavior: contain;
}

.load-older {
  align-self: center;
  margin: 0 0 8px;
  padding: 4px 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--muted);
  font: 12px/18px inherit;
  cursor: pointer;
}

.msg-wrap {
  min-width: 0;
  max-width: 100%;
  border-radius: 10px;
}

.pane-typing {
  padding: 6px 16px 12px;
  color: var(--faint);
  font-size: 12px;
}

.composer-wrap {
  flex: 0 0 auto;
  margin-top: auto;
  border-top: 1px solid var(--border);
}

.composer-wrap :deep(.promptbar) {
  border-top: 0;
}

.composer-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 14px;
  background: var(--chip-bg);
  color: var(--faint);
  font-size: 12px;
}

.composer-hint button {
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}

/* ---- 分配弹窗 ---- */

.assign-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.assign-case {
  margin: 0 0 4px;
  color: var(--muted);
  font-size: 12px;
  word-break: break-all;
}

.mode-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--chip-bg);
}

.mode-tabs button {
  flex: 1;
  padding: 6px 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  font: 600 13px/18px inherit;
  cursor: pointer;
}

.mode-tabs button.active {
  background: var(--panel);
  color: var(--text);
}

.field-label {
  margin-top: 4px;
  color: var(--faint);
  font-size: 12px;
}

.assign-hint {
  margin: 2px 0 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 16px;
}

.assign-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.assign-actions .spacer {
  flex: 1;
}

.unbind-btn {
  border: 0;
  background: none;
  color: var(--danger);
  font: 12px/20px inherit;
  cursor: pointer;
}

/* ---- 手机单栏：列表 / 案卷二选一 ---- */

@media (max-width: 768px) {
  .sb-search input,
  .field-label {
    font-size: 16px;
  }

  .session-item,
  .pane-back,
  .ghost-btn,
  .empty-cta {
    touch-action: manipulation;
  }

  .sidebar {
    width: 100%;
    max-width: 100%;
    flex: 1 1 100%;
    min-width: 0;
    border-right: 0;
  }

  .pane {
    display: none;
  }

  .cases.has-selection .sidebar {
    display: none;
  }

  .cases.has-selection .pane {
    display: flex;
    flex: 1 1 auto;
  }

  .pane-back {
    display: block;
  }

  .facts {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
