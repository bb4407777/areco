<script setup lang="ts">
// 设置：系统信息（访问地址/版本/认证）+ 模板 CRUD
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NButton,
  NCard,
  NColorPicker,
  NDynamicInput,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSwitch,
  NTag,
  useDialog,
  useMessage,
} from 'naive-ui'
import type { StandCodeCatalog, StandCodeConfig, StatsSummary, Template, UiPrefs } from '../../../shared/protocol'
import { api } from '../api'
import { useSessionsStore } from '../stores/sessions'
import { useUiStore } from '../stores/ui'
import { fmtUptime, trafficColor } from '../utils/format'
import ViewModeSwitch from '../components/ViewModeSwitch.vue'
import type { TrafficState } from '../../../shared/traffic'
import { clearInputLog, getInputLog, type InputLogEntry } from '../utils/inputLog'

interface SystemInfo {
  title: string
  version: string
  uptimeMs: number
  authEnabled: boolean
  host: string
  port: number
  maxSessions: number
  urls: { lan: string[]; tailscale: string[] }
}

const store = useSessionsStore()
const ui = useUiStore()

const message = useMessage()
const dialog = useDialog()

const appVersion = __APP_VERSION__
const system = ref<SystemInfo | null>(null)
const stats = ref<StatsSummary | null>(null)
const maxSessionsInput = ref<number>(0) // 会话上限编辑值，0 = 无上限
const savingMaxSessions = ref(false)

// —— StandCode 默认角色：areco 是编辑面与 SoT，StandCode caller.py 启动时读
// GET /api/standcode/defaults 覆盖 registry.json；角色留空 = 回落 registry.json
// 2026-08-01 高律师定：角色统一为 Caller/Thinker/Worker 三个，快速/重活 Worker 退役，
// 原重活 Worker 功能并入 Thinker（Thinker 默认锚 kimi-k3）
const STANDCODE_ROLES = [
  { key: 'caller', label: 'Caller' },
  { key: 'thinker', label: 'Thinker' },
  { key: 'worker', label: 'Worker' },
] as const
const standcodeSaved = ref<StandCodeConfig>({})
const standcodeInput = ref<StandCodeConfig>({})
const standcodeCatalog = ref<StandCodeCatalog | null>(null)
const savingStandcode = ref(false)
const standcodeOptions = computed(() =>
  store.templates.filter((t) => t.enabled).map((t) => ({ label: `${t.name}（${t.id}）`, value: t.id }))
)
async function saveStandcode() {
  savingStandcode.value = true
  try {
    const r = await api.put<StandCodeConfig>('/api/standcode/defaults', standcodeInput.value)
    standcodeSaved.value = { ...r }
    standcodeInput.value = { ...r }
    message.success('StandCode 默认角色已保存')
  } catch (err) {
    message.error(err instanceof Error ? err.message : String(err))
  } finally {
    savingStandcode.value = false
  }
}

// 新建会话模式已于 2026-08-01 取消（高律师定）：固定模板模式，设置页不再提供切换。
const showEdit = ref(false)
const editing = ref<Template>(emptyTemplate())
const isCreate = ref(false)
const busy = ref(false)

function emptyTemplate(): Template {
  return {
    id: '', name: '', command: '', args: [], cwd: '', color: '#7d8590', autoStart: false, enabled: true,
    harness: '', model: '', preset: '', reasoningEffort: '',
  }
}

const EFFORT_LABELS: Record<string, string> = {
  minimal: 'minimal（最省）',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh（超高）',
  max: 'max（最高）',
  ultra: 'ultra（极限）',
}

/** harness 能力与 model 能力取交集；model 未声明限制时沿用 harness 全档位。 */
const reasoningOptions = computed(() => {
  const harness = editing.value.harness?.trim() ?? ''
  const model = editing.value.model?.trim() ?? ''
  const harnessLevels = standcodeCatalog.value?.harnesses[harness]?.reasoningEfforts ?? []
  const modelLevels = standcodeCatalog.value?.models[model]?.reasoningEfforts
  const levels = modelLevels?.length
    ? harnessLevels.filter((level) => modelLevels.includes(level))
    : harnessLevels
  return levels.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value }))
})

const reasoningPlaceholder = computed(() => {
  if (!editing.value.harness?.trim()) return '先填写 harness'
  if (!reasoningOptions.value.length) return '该 harness/model 暂无已验证档位'
  return '留空 = 使用 harness/model 默认值'
})

watch(
  () => [editing.value.harness, editing.value.model],
  () => {
    const current = editing.value.reasoningEffort
    if (
      standcodeCatalog.value &&
      current &&
      !reasoningOptions.value.some((option) => option.value === current)
    ) {
      editing.value.reasoningEffort = ''
    }
  },
)

// 模板列表圆点：直接复用会话红绿灯——取该模板下会话里最值得关注的状态（无会话=灰）
function dotColor(t: Template): string {
  const ss = store.sessions.filter((s) => s.templateId === t.id)
  if (!ss.length) return trafficColor('exited')
  const rank: Record<TrafficState, number> = { 'needs-user': 0, working: 1, conclusion: 2, exited: 3, idle: 4 }
  const pick = ss.reduce((a, b) => (rank[b.trafficState] < rank[a.trafficState] ? b : a))
  return trafficColor(pick.trafficState, pick.status)
}

onMounted(async () => {
  refreshInputLog()
  try {
    system.value = await api.get<SystemInfo>('/api/system')
    maxSessionsInput.value = system.value.maxSessions
    stats.value = await api.get<StatsSummary>('/api/stats')
    const raw = await api.get<StandCodeConfig>('/api/standcode/defaults')
    const pick = (o: StandCodeConfig) => Object.fromEntries(STANDCODE_ROLES.map((r) => [r.key, o[r.key]]).filter(([, v]) => v)) as StandCodeConfig
    standcodeSaved.value = pick(raw)
    standcodeInput.value = { ...standcodeSaved.value }
  } catch (err) {
    message.error(err instanceof Error ? err.message : String(err))
  }
  try {
    standcodeCatalog.value = await api.get<StandCodeCatalog>('/api/standcode/catalog')
  } catch {
    // 前端构建产物会先于用户择时重启 8790 生效；旧服务端没有该端点时保持设置页其余功能可用。
  }
  try {
    const prefs = await api.get<UiPrefs>('/api/ui/prefs')
    // 与服务端同步 spawnMode（startup 也会 syncFromServer，这里再保险拉一次，确保设置页打开即准）
    if (prefs.spawnMode === 'template' || prefs.spawnMode === 'role') ui.spawnMode = prefs.spawnMode
  } catch {
    // 同上：旧服务端无 /api/ui/prefs 时保持本地默认（role）
  }
})

// 会话上限：服务端写回 config.json 并即时生效（无需重启）
async function saveMaxSessions() {
  const n = maxSessionsInput.value ?? 0
  savingMaxSessions.value = true
  try {
    const r = await api.put<{ maxSessions: number }>('/api/settings', { maxSessions: n })
    if (system.value) system.value.maxSessions = r.maxSessions
    maxSessionsInput.value = r.maxSessions
    message.success(r.maxSessions === 0 ? '已设为无上限' : `会话上限已设为 ${r.maxSessions}`)
  } catch (err) {
    message.error(err instanceof Error ? err.message : String(err))
  } finally {
    savingMaxSessions.value = false
  }
}

function openCreate() {
  editing.value = emptyTemplate()
  isCreate.value = true
  showEdit.value = true
}

function openEdit(template: Template) {
  editing.value = JSON.parse(JSON.stringify(template)) as Template
  isCreate.value = false
  showEdit.value = true
}

async function save() {
  busy.value = true
  try {
    // StandCode 分层字段：空串不落 config（standcode-resolver 按 falsy 跳过，但别存噪音键）
    const payload = { ...editing.value }
    for (const k of ['harness', 'model', 'preset', 'reasoningEffort'] as const) {
      const value = typeof payload[k] === 'string' ? payload[k].trim() : ''
      if (!value) delete payload[k]
      else payload[k] = value
    }
    if (isCreate.value) await store.createTemplate(payload)
    else await store.updateTemplate(payload.id, payload)
    showEdit.value = false
    message.success('已保存')
  } catch (err) {
    message.error(err instanceof Error ? err.message : String(err))
  } finally {
    busy.value = false
  }
}

function confirmRemove(template: Template) {
  dialog.warning({
    title: '删除模板',
    content: `删除模板「${template.name}」？既有会话不受影响。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await store.removeTemplate(template.id)
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err))
      }
    },
  })
}

// —— 模板拖动排序：pointer 事件自实现（HTML5 DnD 在 iOS 上不可用）。
// 手柄按下后挂 window 级 move/up 监听——拖动中 Vue 会挪行节点，节点上的 pointer capture 会丢；
// 拖动只改本地副本，松手才持久化，服务端回包为准。
const templateListEl = ref<HTMLElement | null>(null)
const dragId = ref<string | null>(null)
const dragList = ref<Template[]>([])
let dragPointerId = -1

const displayTemplates = computed(() => (dragId.value ? dragList.value : store.templates))

function dragStart(e: PointerEvent, template: Template) {
  if (dragId.value) return
  if (e.pointerType === 'mouse' && e.button !== 0) return
  e.preventDefault()
  dragPointerId = e.pointerId
  dragList.value = [...store.templates]
  dragId.value = template.id
  window.addEventListener('pointermove', dragMove)
  window.addEventListener('pointerup', dragEnd)
  window.addEventListener('pointercancel', dragCancel)
}

function dragMove(e: PointerEvent) {
  if (e.pointerId !== dragPointerId || !dragId.value) return
  const rows = Array.from(templateListEl.value?.querySelectorAll<HTMLElement>('.template-row') ?? [])
  const from = dragList.value.findIndex((t) => t.id === dragId.value)
  if (from < 0 || rows.length !== dragList.value.length) return
  let to = from
  for (let i = 0; i < rows.length; i++) {
    if (i === from) continue
    const rect = rows[i].getBoundingClientRect()
    const mid = rect.top + rect.height / 2
    if (i < from && e.clientY < mid) {
      to = i
      break
    }
    if (i > from && e.clientY > mid) to = i
  }
  if (to === from) return
  const list = [...dragList.value]
  const [moved] = list.splice(from, 1)
  list.splice(to, 0, moved)
  dragList.value = list
}

async function dragEnd(e: PointerEvent) {
  if (e.pointerId !== dragPointerId) return
  stopDragListeners()
  const ids = dragList.value.map((t) => t.id)
  const changed = ids.some((id, i) => store.templates[i]?.id !== id)
  if (changed) store.templates = dragList.value
  dragId.value = null
  if (!changed) return
  try {
    await store.reorderTemplates(ids)
    message.success('顺序已保存')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // 旧服务端没有 reorder 路由：全局 404 处理器回 JSON「未找到」（非 JSON 形态才是「响应异常（HTTP 404）」）
    const stale = msg === '未找到' || msg.includes('404')
    message.error(stale ? '顺序保存失败：服务端还在跑旧版本，重启 areco 后再拖一次' : `顺序保存失败：${msg}`)
    await store.refreshTemplates()
  }
}

function dragCancel(e: PointerEvent) {
  if (e.pointerId !== dragPointerId) return
  stopDragListeners()
  dragId.value = null
}

function stopDragListeners() {
  dragPointerId = -1
  window.removeEventListener('pointermove', dragMove)
  window.removeEventListener('pointerup', dragEnd)
  window.removeEventListener('pointercancel', dragCancel)
}

onBeforeUnmount(stopDragListeners)

function logout() {
  const form = document.createElement('form')
  form.method = 'post'
  form.action = '/logout'
  document.body.appendChild(form)
  form.submit()
}

// —— 一键刷新：只重载页面，不动服务（拉新前端资源/重置看板状态用）
// 不用 location.reload()：WKWebView/主屏 PWA 下 reload 会卡白屏（2026-07-24 报障）；
// 带时间戳参数整页跳转 = 强制全新加载（index.html 本身 no-store，哈希 bundle 随新 HTML 更新）
function hardReload() {
  const url = new URL(location.href)
  url.searchParams.set('_r', String(Date.now()))
  location.assign(url.toString())
}
function reloadPage() {
  hardReload()
}

// —— 一键重启：等价命令行 ./start.sh restart；服务会自杀再拉起，
// 响应可能正常返回也可能被掐断，统一进入轮询，healthz 活了自动刷新页面
const restarting = ref(false)
async function restartServer() {
  if (restarting.value) return
  restarting.value = true
  try {
    await api.post('/api/server/restart', {})
  } catch {
    /* 进程可能先走一步，忽略，照常等待 */
  }
  message.info('重启中，服务恢复后自动刷新…', { duration: 60000 })
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000))
    try {
      const res = await fetch('/healthz', { cache: 'no-store' })
      if (res.ok && (await res.text()).includes('"version"')) {
        hardReload()
        return
      }
    } catch {
      /* 还没起来，继续等 */
    }
  }
}

// —— 输入诊断（排查手机端吞字/标点丢失）：本地环形日志，最新在前
const inputLog = ref<InputLogEntry[]>([])
function refreshInputLog() {
  inputLog.value = getInputLog().slice().reverse()
}
function fmtLogTs(ts: number): string {
  const d = new Date(ts)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}
function fmtLogLine(e: InputLogEntry): string {
  const okMark = e.kind === 'data' ? (e.ok ? ' ✓' : ' ✗未送达') : ''
  return `${fmtLogTs(e.ts)} [${e.kind}] ${e.detail}${okMark}`
}
async function copyInputLog() {
  const content = inputLog.value.map(fmtLogLine).join('\n') || '（空）'
  // 局域网 http 非安全上下文 navigator.clipboard 被拒，降级 execCommand
  try {
    await navigator.clipboard.writeText(content)
    message.success('已复制到剪贴板')
    return
  } catch {
    /* 走降级 */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = content
    ta.setAttribute('readonly', '') // 防 iOS focus 弹键盘
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, content.length) // iOS 需要显式选区
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    if (!ok) throw new Error('execCommand 返回 false')
    message.success('已复制到剪贴板')
  } catch {
    message.error('复制失败——可长按下方日志区手动全选复制')
  }
}
function clearLog() {
  clearInputLog()
  refreshInputLog()
  message.success('已清空')
}
</script>

<template>
  <div class="settings">
    <n-card title="系统" size="small" class="block">
      <div v-if="system" class="sysinfo">
        <div class="row"><span class="k">版本</span><span>v{{ system.version }}（前端 v{{ appVersion }}）</span></div>
        <div class="row"><span class="k">监听</span><span class="mono">{{ system.host }}:{{ system.port }}</span></div>
        <div class="row">
          <span class="k">认证</span>
          <n-tag size="small" :type="system.authEnabled ? 'success' : 'warning'" :bordered="false">
            {{ system.authEnabled ? '已启用' : '未启用（仅本机）' }}
          </n-tag>
        </div>
        <div v-if="system.urls.lan.length" class="row">
          <span class="k">局域网</span><span class="mono">{{ system.urls.lan.join('　') }}</span>
        </div>
        <div v-if="system.urls.tailscale.length" class="row">
          <span class="k">Tailscale</span><span class="mono">{{ system.urls.tailscale.join('　') }}</span>
        </div>
        <div class="row">
          <span class="k">会话上限</span>
          <n-input-number
            v-model:value="maxSessionsInput"
            :min="0"
            :precision="0"
            size="small"
            style="width: 100px"
          />
          <span class="hint">0 = 无上限</span>
          <n-button
            size="tiny"
            secondary
            :loading="savingMaxSessions"
            :disabled="maxSessionsInput === system.maxSessions"
            @click="saveMaxSessions"
          >保存</n-button>
        </div>
        <div v-if="stats" class="row">
          <span class="k">今日</span>
          <span>
            {{ stats.runningSessions }}/{{ stats.totalSessions }} 会话运行中 ·
            {{ stats.todayPromptCount }} 条指令 ·
            运行 {{ fmtUptime(stats.todayRuntimeMs) }} ·
            输出 {{ Math.round(stats.todayOutputChars / 1024) }}K 字符
          </span>
        </div>
      </div>
      <template #footer>
        <n-button size="small" secondary type="success" @click="reloadPage">一键刷新</n-button>
        <!-- 一键重启免确认（2026-07-23 维护者定）：点了就重启，运行中会话会中断，恢复后自动刷新 -->
        <n-button size="small" secondary type="error" :loading="restarting" style="margin-left: 12px" @click="restartServer">一键重启</n-button>
        <!-- 认证未启用时退出登录 = 跳登录页又弹回首页（原地转圈），不显示 -->
        <n-button v-if="system?.authEnabled" size="small" secondary style="margin-left: 12px" @click="logout">退出登录</n-button>
      </template>
    </n-card>

    <!-- 2026-08-11 高律师定：设置页隐藏 StandCode 默认角色卡片，逻辑保留（standcodeInput/saveStandcode 仍在 script 中） -->
    <n-card v-if="false" size="small" class="block">
      <template #header>StandCode 默认角色</template>

      <div v-for="role in STANDCODE_ROLES" :key="role.key" class="pref-row">
        <div>
          <div class="pref-label">{{ role.label }}</div>
        </div>
        <n-select
          v-model:value="standcodeInput[role.key]"
          :options="standcodeOptions"
          clearable
          filterable
          size="small"
          placeholder="留空 = 回落 registry.json"
          style="max-width: 320px"
          :loading="savingStandcode"
          @update:value="saveStandcode"
        />
      </div>
      <div class="log-tip" style="margin-top: 8px">
        StandCode caller.py 派发时优先用这里的角色默认；角色留空 = 回落 StandCode stand/registry.json 的对应默认。
      </div>
    </n-card>

    <n-card size="small" class="block">
      <template #header>外观</template>
      <div class="pref-row">
        <div>
          <div class="pref-label">夜间模式</div>
          <div class="pref-hint">开启后整站切换为深色主题；偏好存本机，不影响其他设备</div>
        </div>
        <n-switch :value="ui.theme === 'dark'" @update:value="(v: boolean) => ui.setTheme(v ? 'dark' : 'light')" />
      </div>
      <div v-if="ui.isTouch" class="pref-row">
        <div>
          <div class="pref-label">允许横屏</div>
          <div class="pref-hint">默认关闭，手机端始终竖屏、转手机不跟着横过来；打开后随手机方向旋转。iOS App 直接生效，浏览器受系统限制</div>
        </div>
        <n-switch :value="ui.allowLandscape" @update:value="ui.setAllowLandscape" />
      </div>
    </n-card>

    <n-card size="small" class="block">
      <template #header>对话模式</template>
      <div class="pref-row">
        <div>
          <div class="pref-label">默认显示模式</div>
          <div class="pref-hint">点开会话按此进入；会话内切换只当次有效，重新进入仍按这里。shell 等无落盘会话始终进终端</div>
        </div>
        <ViewModeSwitch :mode="ui.sessionView" @switch="ui.setSessionView" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">显示思考过程</div>
          <div class="pref-hint">默认关闭，勾选后才展开思考块；运行中最新思考以打字机实时滚动。保存在服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showThinking" @update:value="ui.setShowThinking" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">显示工具调用</div>
          <div class="pref-hint">默认关闭，勾选后才展示工具调用及入参。保存在服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showToolUse" @update:value="ui.setShowToolUse" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">显示工具结果</div>
          <div class="pref-hint">默认关闭，勾选后才展示工具返回结果。保存在服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showToolResult" @update:value="ui.setShowToolResult" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">导航栏「任务」入口</div>
          <div class="pref-hint">默认显示，关掉后顶栏不再出现「任务」；直连 /tasks 仍可达。保存在服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showTasks" @update:value="ui.setShowTasks" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">导航栏「项目」入口</div>
          <div class="pref-hint">默认显示，关掉后顶栏不再出现「项目」；直连 /projects 仍可达。保存在服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showProjects" @update:value="ui.setShowProjects" />
      </div>
      <div class="pref-row">
        <div>
          <div class="pref-label">导航栏「进程」入口</div>
          <div class="pref-hint">默认隐藏，打开后顶栏才出现「进程」；改后即存服务端，跨浏览器/设备生效</div>
        </div>
        <n-switch :value="ui.showProcesses" @update:value="ui.setShowProcesses" />
      </div>
    </n-card>

    <n-card size="small" class="block">
      <template #header>语音播报</template>
      <div class="pref-row">
        <div>
          <div class="pref-label">锁屏继续播报</div>
          <div class="pref-hint">关闭后 iPhone 壳一锁屏／切后台就停，回到前台才继续。只在 iOS App 里有效，存本机</div>
        </div>
        <n-switch :value="ui.backgroundAudio" @update:value="ui.setBackgroundAudio" />
      </div>
    </n-card>

    <n-card size="small" class="block">
      <template #header>Agent 模板</template>
      <template #header-extra>
        <n-button size="tiny" type="primary" @click="openCreate">＋ 新建</n-button>
      </template>
      <div ref="templateListEl" class="template-list">
        <div
          v-for="template in displayTemplates"
          :key="template.id"
          class="template-row"
          :class="{ dragging: dragId === template.id }"
        >
          <span class="drag-handle" title="拖动排序" @pointerdown="dragStart($event, template)">⠿</span>
          <span class="dot" :style="{ background: dotColor(template) }" />
          <div class="template-main">
            <div class="template-name">
              {{ template.name }}
              <n-tag v-if="!template.enabled" size="small" :bordered="false" class="off-tag">停用</n-tag>
              <n-tag v-if="template.autoStart" size="small" :bordered="false" type="info">自启</n-tag>
            </div>
            <div class="template-cmd mono">
              <template v-if="template.harness">⚙ {{ template.harness }}{{ template.model ? ` · ${template.model}` : '' }}{{ template.preset ? ` · ${template.preset}` : '' }}{{ template.reasoningEffort ? ` · think:${template.reasoningEffort}` : '' }}</template>
              <template v-else>{{ template.command }} {{ template.args.join(' ') }}</template>
            </div>
          </div>
          <n-button size="tiny" quaternary @click="openEdit(template)">编辑</n-button>
          <n-button size="tiny" quaternary type="error" @click="confirmRemove(template)">删</n-button>
        </div>
      </div>
    </n-card>

    <n-card size="small" class="block">
      <template #header>输入诊断</template>
      <template #header-extra>
        <n-button size="tiny" secondary @click="refreshInputLog">刷新</n-button>
        <n-button size="tiny" secondary @click="copyInputLog">复制</n-button>
        <n-button size="tiny" quaternary type="error" @click="clearLog">清空</n-button>
      </template>
      <div class="log-tip">手机端吞字/标点丢失排查用：终端每次键入与输入法组字事件的本地记录（最新在前，仅存本机）。</div>
      <pre v-if="inputLog.length" class="log-view">{{ inputLog.map(fmtLogLine).join('\n') }}</pre>
      <div v-else class="log-tip">暂无记录——去终端里打几个字再回来刷新。</div>
    </n-card>

    <n-modal v-model:show="showEdit" preset="card" :title="isCreate ? '新建模板' : `编辑模板 ${editing.id}`" class="edit-modal">
      <n-form label-placement="left" label-width="76" size="small">
        <n-form-item label="id">
          <n-input v-model:value="editing.id" :disabled="!isCreate" placeholder="字母数字-_" />
        </n-form-item>
        <n-form-item label="名称"><n-input v-model:value="editing.name" /></n-form-item>
        <n-form-item label="命令"><n-input v-model:value="editing.command" placeholder="claude / codex / …（填了 harness 可留空）" /></n-form-item>
        <n-form-item label="参数">
          <n-dynamic-input v-model:value="editing.args" placeholder="单个参数" :min="0" />
        </n-form-item>
        <!-- StandCode 分层（可选）：三字段按名引用 StandCode/config 配件字典，spawn 时服务端
             standcode-resolver 现场解析成 command/args/env；留空 = 普通模板，用上方命令/参数 -->
        <n-form-item label="harness">
          <n-input v-model:value="editing.harness" placeholder="可选：openclaw / workbuddy / reasonix" />
        </n-form-item>
        <n-form-item label="model">
          <n-input v-model:value="editing.model" placeholder="可选：glm-5.2 / deepseek-v4-pro / …（StandCode models.json 键名）" />
        </n-form-item>
        <n-form-item label="preset">
          <n-input v-model:value="editing.preset" placeholder="可选：thinker / worker" />
        </n-form-item>
        <n-form-item label="think档位">
          <n-select
            v-model:value="editing.reasoningEffort"
            :options="reasoningOptions"
            :placeholder="reasoningPlaceholder"
            :disabled="!reasoningOptions.length"
            clearable
          />
        </n-form-item>
        <n-form-item label="默认目录"><n-input v-model:value="editing.cwd" placeholder="留空 = 服务端 HOME" /></n-form-item>
        <n-form-item label="颜色"><n-color-picker v-model:value="editing.color" :show-alpha="false" /></n-form-item>
        <n-form-item label="随服务自启"><n-switch v-model:value="editing.autoStart" /></n-form-item>
        <n-form-item label="启用"><n-switch v-model:value="editing.enabled" /></n-form-item>
      </n-form>
      <template #footer>
        <n-button type="primary" block :loading="busy" @click="save">保存</n-button>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.settings {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  max-width: 760px;
  margin: 0 auto;
  width: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sysinfo {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.row {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
.k {
  flex: 0 0 64px;
  color: var(--muted);
}
.hint {
  font-size: 11.5px;
  color: var(--muted);
}
.pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 2px;
  border-bottom: 1px solid var(--border);
}
.pref-row:last-child {
  border-bottom: 0;
}
.pref-label {
  font-size: 13px;
  font-weight: 600;
}
.pref-hint {
  font-size: 11.5px;
  color: var(--muted);
  margin-top: 2px;
}
.mono {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
}
.template-list {
  display: flex;
  flex-direction: column;
}
.template-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 2px;
  border-bottom: 1px solid var(--border);
}
.template-row:last-child {
  border-bottom: 0;
}
.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.drag-handle {
  flex: 0 0 auto;
  cursor: grab;
  touch-action: none; /* 关键：iOS 上按住手柄拖动不触发页面滚动 */
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  color: var(--muted);
  font-size: 14px;
  line-height: 1;
  padding: 6px 4px;
  margin-left: -4px;
}
.template-row.dragging {
  background: var(--chip-bg);
  border-radius: 8px;
}
.template-row.dragging .drag-handle {
  cursor: grabbing;
}
.template-main {
  flex: 1;
  min-width: 0;
}
.template-name {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  gap: 6px;
  align-items: center;
}
.off-tag {
  background: var(--chip-bg);
}
.template-cmd {
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.edit-modal {
  width: min(520px, calc(100vw - 24px));
}
.log-tip {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 8px;
}
.log-view {
  max-height: 320px;
  overflow: auto;
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--input-bg);
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}
</style>
