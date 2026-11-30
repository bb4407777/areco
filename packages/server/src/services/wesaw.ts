// weSaw 会话只读视图：照搬 weSaw 自己的显示口径——
//   左：会话列表＝weSaw 的「最近会话」（app 自带接口 /api/v1/recent_chat，含备注名与最后消息时间）
//   右：agent 对话＝该工作区 project.md 的工作纪要条目 + 引擎会话里尚未入账的助手回复
// 不读微信聊天原文、不展示工作区路径与文件清单（2026-11-19 高律师定）。
//
// 正文统一从 CodeBuddy 会话读（2026-11-19 高律师令「kimi 和 qoder 已经过时很久了，统一用 CodeBuddy」）：
// 绑定仍是 kimi/pi 的老工作区，实际在跑的是 CodeBuddy，按 cwd 取最近一份 CodeBuddy 会话；
// 只有该工作区根本没有 CodeBuddy 会话时才回落老引擎的会话文件。
// 全部只读：只读接口 + 扫盘 + 读文件，不碰 weSaw 进程、不写任何文件。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { TranscriptMessage } from '../../../shared/protocol'
import { parseKimi, parsePi } from './agent-transcript'

const DOC_ROOT = path.join(os.homedir(), 'Documents', 'weSaw', 'document')
const KIMI_INDEX = path.join(os.homedir(), '.kimi-code', 'session_index.jsonl')
const PI_ROOT = path.join(os.homedir(), '.pi', 'agent', 'sessions')
const CB_ROOT = path.join(os.homedir(), '.codebuddy', 'projects')
/** 单次读盘的正文上限：超了只读尾部 */
const MAX_READ_BYTES = 20 * 1024 * 1024

export interface WesawSessionRow {
  /** 工作区相对路径的 base64url，正文端点原样带回 */
  id: string
  /** 会话名：readme 的 name 字段（无则目录名） */
  name: string
  /** 联系人 / 群聊 / 公众号 */
  kind: string
  /** 微信 wxid、群 id 或公众号 id */
  talker: string
  /** 最近活动时间（毫秒）：project/readme/绑定/会话文件取最大 */
  updatedAt: number
  /** 绑定里记的引擎名（老工作区多为 kimi/pi），无绑定为空；正文实际按 CodeBuddy 读 */
  cli: string
  /** 最后一条消息摘要（weSaw 会话行第二行，原样取 app 的 summary） */
  summary: string
  /** 二级分类：微信/企业微信、群聊/折叠的群聊、订阅号/服务号 */
  sub: WesawSubKind
  /** 状态灯（与 weSaw 会话行同口径）：busy 红／todo 黄／idle 绿，无工作区为空 */
  agent: '' | 'busy' | 'todo' | 'idle'
}

/** 二级分类键（与 weSaw 侧栏的二级标签一一对应） */
export type WesawSubKind = 'wechat' | 'wecom' | 'normal' | 'folded' | 'subscription' | 'service'

// ---- 引擎会话文件索引 ----

let kimiIndex: { mtime: number; map: Map<string, string> } | null = null

/** kimi：session_index.jsonl 里 sessionId → sessionDir；正文在 <dir>/agents/main/wire.jsonl */
function kimiDirs(): Map<string, string> {
  try {
    const st = fs.statSync(KIMI_INDEX)
    if (kimiIndex && kimiIndex.mtime === st.mtimeMs) return kimiIndex.map
    const map = new Map<string, string>()
    for (const line of fs.readFileSync(KIMI_INDEX, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as { sessionId?: string; sessionDir?: string }
        if (row.sessionId && row.sessionDir) map.set(row.sessionId, row.sessionDir)
      } catch {
        // 坏行跳过
      }
    }
    kimiIndex = { mtime: st.mtimeMs, map }
    return map
  } catch {
    return new Map()
  }
}

let piIndex: { builtAt: number; files: Map<string, string> } | null = null

/** pi：文件名 `<时间戳>_<uuid>.jsonl`，按 uuid 建索引（10 分钟重建一次） */
function piFiles(): Map<string, string> {
  const now = Date.now()
  if (piIndex && now - piIndex.builtAt < 10 * 60_000) return piIndex.files
  const files = new Map<string, string>()
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = path.join(dir, name)
      let st: fs.Stats
      try {
        st = fs.statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (name.endsWith('.jsonl')) {
        const uuid = name.slice(0, -'.jsonl'.length).split('_').pop()
        if (uuid) files.set(uuid, full)
      }
    }
  }
  walk(PI_ROOT)
  piIndex = { builtAt: now, files }
  return files
}

/**
 * codebuddy：~/.codebuddy/projects/<cwd 斜杠换横线、去前导横线>/<sessionId>.jsonl
 * 只换分隔符——下划线、点、@、空格、中文一律原样保留（实测 `private-tmp-测试 CJK_dir`、
 * `...-wechat-wxid_5tr5ufefwaih22`），把非字母数字也换成横线会找不到会话文件。
 */
function cbProjectDir(workspaceDir: string): string {
  const slug = path.resolve(workspaceDir).replace(/\//g, '-').replace(/^-+/, '')
  return path.join(CB_ROOT, slug)
}

export function cbSessionFile(workspaceDir: string, sessionId: string): string | null {
  if (!/^[0-9a-f][0-9a-f-]{7,}$/i.test(sessionId)) return null
  const file = path.join(cbProjectDir(workspaceDir), `${sessionId}.jsonl`)
  return fs.existsSync(file) ? file : null
}

/** 该工作区全部会话文件，最新在前（同一 cwd 下每开一轮就是一个新 jsonl） */
function jsonlFiles(dir: string, keep = 40): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: Array<{ m: number; f: string }> = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      if (!st.isFile()) continue
      out.push({ m: st.mtimeMs, f: full })
    } catch {
      // 跳过读不到的
    }
  }
  return out
    .sort((a, b) => b.m - a.m)
    .slice(0, keep)
    .map((x) => x.f)
}

interface Resolved {
  file: string | null
  /** 实际读到正文的那一路（旧绑定工作区也会是 codebuddy） */
  cli: string
}

/**
 * 该工作区的全部会话文件：每开一轮 agent 就是一个新 jsonl，只读最新那份会把
 * 前几轮的问答整段丢掉（2026-11-30 高律师报「回复了也没有显示」）。
 */
function resolveTranscripts(workspaceDir: string, cli: string, sessionId: string): Resolved[] {
  const out: Resolved[] = jsonlFiles(cbProjectDir(workspaceDir)).map((file) => ({ file, cli: 'codebuddy' }))
  let legacy: string | null = null
  if (cli === 'kimi') {
    const dir = kimiDirs().get(sessionId)
    if (dir) {
      const file = path.join(dir, 'agents', 'main', 'wire.jsonl')
      if (fs.existsSync(file)) legacy = file
    }
  } else if (cli === 'pi') {
    const file = piFiles().get(sessionId)
    if (file && fs.existsSync(file)) legacy = file
  }
  if (legacy) out.push({ file: legacy, cli })
  return out
}

// ---- 列表 ----

function walkWorkspaces(): Array<{ dir: string; rel: string; kind: string; talker: string }> {
  const out: Array<{ dir: string; rel: string; kind: string; talker: string }> = []
  for (const kind of ['contacts', 'groups', 'official']) {
    const kindDir = path.join(DOC_ROOT, kind)
    for (const channel of safeReaddir(kindDir)) {
      const channelDir = path.join(kindDir, channel)
      if (!safeIsDir(channelDir)) continue
      for (const name of safeReaddir(channelDir)) {
        const dir = path.join(channelDir, name)
        if (!safeIsDir(dir)) continue
        // weSaw 侧栏的会话 = 有绑定或有 readme 的工作区（空壳 stub 不列）
        if (!fs.existsSync(path.join(dir, '.agent-session.json')) && !fs.existsSync(path.join(dir, 'readme.md'))) continue
        out.push({ dir, rel: path.relative(DOC_ROOT, dir), kind: kindLabel(kind), talker: name })
      }
    }
  }
  return out
}

function kindLabel(kind: string): string {
  return kind === 'contacts' ? '联系人' : kind === 'groups' ? '群聊' : '公众号'
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

function safeIsDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function readBinding(dir: string): { cli: string; sessionId: string } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.agent-session.json'), 'utf8')) as {
      cli?: string
      sessionId?: string
    }
    return { cli: raw.cli ?? '', sessionId: raw.sessionId ?? '' }
  } catch {
    return { cli: '', sessionId: '' }
  }
}

export interface WesawListPage {
  sessions: WesawSessionRow[]
  total: number
  hasMore: boolean
  /** q 过滤后各分类条数（侧栏标签用；含二级分类） */
  counts: {
    all: number
    contacts: number
    groups: number
    official: number
    wechat: number
    wecom: number
    normal: number
    folded: number
    subscription: number
    service: number
  }
}

let listCache: { at: number; rows: WesawSessionRow[] } | null = null
const LIST_TTL_MS = 60_000
/** weSaw 本地接口（app 主进程起的只读服务） */
const WESAW_API = 'http://127.0.0.1:6131/api/v1'
const WESAW_TOKEN = path.join(os.homedir(), 'skills', 'weSaw', 'data', 'api-token.txt')

interface RecentChat {
  m_nsUsrName?: string
  m_nsNickName?: string
  wechatNickname?: string
  remark?: string
  type?: string
  isOfficialAccount?: boolean
  lastTimestamp?: number
  summary?: string
  isFolded?: boolean | string
  officialKind?: string
}

function truthy(v: unknown): boolean {
  return v === true || v === 'True' || v === 'true' || v === 1
}

function subKind(item: RecentChat): WesawSubKind {
  const kind = chatKind(item)
  if (kind === '群聊') return truthy(item.isFolded) ? 'folded' : 'normal'
  if (kind === '公众号') return item.officialKind === 'service' ? 'service' : 'subscription'
  return (item.m_nsUsrName ?? '').toLowerCase().endsWith('@openim') ? 'wecom' : 'wechat'
}

/** 会话 talker（wxid / 群 id / 公众号 id）→ 工作区目录，weSaw 的目录名就是 talker */
let dirIndex: { at: number; map: Map<string, string> } | null = null

function workspaceDirs(): Map<string, string> {
  const now = Date.now()
  if (dirIndex && now - dirIndex.at < LIST_TTL_MS) return dirIndex.map
  const map = new Map<string, string>()
  for (const ws of walkWorkspaces()) map.set(ws.talker, ws.dir)
  dirIndex = { at: now, map }
  return map
}

/** 列表 id（base64url）→ talker；解不出或没有该工作区返回 null */
export function wesawTalkerOf(id: string): string | null {
  let talker = ''
  try {
    talker = Buffer.from(id, 'base64url').toString('utf8')
  } catch {
    return null
  }
  return workspaceDirs().has(talker) ? talker : null
}

/** talker → 工作区绝对路径；没有该工作区返回 null */
export function wesawWorkspaceDir(talker: string): string | null {
  const dir = workspaceDirs().get(talker)
  return dir && safeIsDir(dir) ? dir : null
}

/** talker → weSaw 的 chatKey（相对 document/ 的三段式路径，自动跟进清单就用这个键） */
export function wesawChatKeyOf(talker: string): string | null {
  const dir = wesawWorkspaceDir(talker)
  if (!dir) return null
  return path.relative(DOC_ROOT, dir).split(path.sep).join('/')
}

/** 自动跟进开关：走 weSaw 本地 API（6131），由 weSaw 主进程改内存态 + 落盘，跨进程一致 */
export interface WesawAutowakeStatus {
  enabled: boolean
}

async function wesawAutowakeRequest(
  init: RequestInit & { chatKey: string }
): Promise<WesawAutowakeStatus> {
  const token = fs.readFileSync(WESAW_TOKEN, 'utf8').trim()
  const { chatKey, ...rest } = init
  const res = await fetch(`${WESAW_API}/agent_autowake?chat=${encodeURIComponent(chatKey)}`, {
    ...rest,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(rest.body ? { 'content-type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(5000),
  })
  if (res.status === 404) throw new Error('weSaw 未提供自动跟进接口，需更新并重启 weSaw')
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean
    enabled?: boolean
    error?: string
    message?: string
  }
  if (!res.ok || body.success === false || typeof body.enabled !== 'boolean') {
    throw new Error(body.error || body.message || `weSaw 自动跟进接口 ${res.status}`)
  }
  return { enabled: body.enabled }
}

export function readWesawAutowake(chatKey: string): Promise<WesawAutowakeStatus> {
  return wesawAutowakeRequest({ chatKey })
}

export function writeWesawAutowake(
  chatKey: string,
  enabled: boolean
): Promise<WesawAutowakeStatus> {
  return wesawAutowakeRequest({
    chatKey,
    method: 'POST',
    body: JSON.stringify({ chat: chatKey, enabled }),
  })
}

/** weSaw 自带「最近会话」清单：备注名、最后消息时间、类型都由 app 给，不自己扫盘排 */
async function fetchRecentChats(): Promise<RecentChat[]> {
  const token = fs.readFileSync(WESAW_TOKEN, 'utf8').trim()
  const res = await fetch(`${WESAW_API}/recent_chat?limit=5000`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw new Error(`weSaw recent_chat ${res.status}`)
  const body = (await res.json()) as { items?: RecentChat[] }
  return body.items ?? []
}

function chatKind(item: RecentChat): string {
  if (item.type === 'group' || (item.m_nsUsrName ?? '').endsWith('@chatroom')) return '群聊'
  return item.isOfficialAccount ? '公众号' : '联系人'
}

async function allRows(): Promise<WesawSessionRow[]> {
  const now = Date.now()
  if (listCache && now - listCache.at < LIST_TTL_MS) return listCache.rows
  const dirs = workspaceDirs()
  const rows: WesawSessionRow[] = []
  for (const item of await fetchRecentChats()) {
    const talker = item.m_nsUsrName ?? ''
    if (!talker) continue
    const dir = dirs.get(talker)
    const bind = dir ? readBinding(dir) : { cli: '', sessionId: '' }
    const nick = (item.m_nsNickName ?? '').trim()
    rows.push({
      id: Buffer.from(talker).toString('base64url'),
      // 与 weSaw 侧栏同一行字：SessionItem 只认 contact.m_nsNickName（无则退回 id）
      name: nick || talker,
      kind: chatKind(item),
      talker,
      cli: bind.cli,
      updatedAt: (item.lastTimestamp ?? 0) * 1000,
      summary: (item.summary ?? '').trim(),
      sub: subKind(item),
      agent: '',
    })
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt)
  listCache = { at: now, rows }
  return rows
}

// ---- 状态灯（照 weSaw SessionItem 三态：busy 红 > todo 黄 > idle 绿，无工作区不亮）----

/** weSaw 未完成待办：status=open 按 source.wxid / source.talker 汇总（app 每 5 分钟刷新同源） */
const TODOS_FILE = path.join(os.homedir(), 'Documents', 'weSaw', 'todos.json')
let todoIndex: { at: number; byWxid: Map<string, number>; byName: Map<string, number> } | null = null

function todoCounts(): { byWxid: Map<string, number>; byName: Map<string, number> } {
  if (todoIndex && Date.now() - todoIndex.at < 30_000) return todoIndex
  const byWxid = new Map<string, number>()
  const byName = new Map<string, number>()
  try {
    const data = JSON.parse(fs.readFileSync(TODOS_FILE, 'utf8')) as {
      items?: Array<{ status?: string; source?: { talker?: string; wxid?: string } }>
    }
    for (const item of data.items ?? []) {
      if (item.status !== 'open') continue
      const wxid = (item.source?.wxid ?? '').trim()
      const name = (item.source?.talker ?? '').trim()
      if (wxid) byWxid.set(wxid, (byWxid.get(wxid) ?? 0) + 1)
      if (name) byName.set(name, (byName.get(name) ?? 0) + 1)
    }
  } catch {
    /* 文件缺失按无待办 */
  }
  todoIndex = { at: Date.now(), byWxid, byName }
  return todoIndex
}

/** 工作区运行锁：.agent-run.lock（{pid, startedAt}），超 20 分钟视为僵锁 */
const RUN_LOCK_NAME = '.agent-run.lock'
const RUN_LOCK_STALE_MS = 20 * 60 * 1000

function agentBusy(dir: string): boolean {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, RUN_LOCK_NAME), 'utf8')) as {
      pid?: number
      startedAt?: number
    }
    if (Date.now() - (info.startedAt ?? 0) > RUN_LOCK_STALE_MS) return false
    if (!info.pid) return true
    try {
      process.kill(info.pid, 0)
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

function agentStateOf(row: WesawSessionRow, dir: string | undefined): WesawSessionRow['agent'] {
  if (!dir) return ''
  if (agentBusy(dir)) return 'busy'
  const t = todoCounts()
  if ((t.byWxid.get(row.talker) ?? 0) > 0 || (t.byName.get(row.name) ?? 0) > 0) return 'todo'
  if (fs.existsSync(path.join(dir, '.agent-session.json'))) return 'idle'
  return ''
}

/**
 * 列出 weSaw 最近会话（app 清单口径），最近活动在前。
 * q 过滤会话名与 talker；kind 按 weSaw 侧栏分类过滤（联系人／群聊／公众号）。
 * counts 是 q 过滤后各分类的条数，供侧栏分类标签显示。
 */
export async function listWesawSessions(
  opts: { limit?: number; offset?: number; q?: string; kind?: string; sub?: string } = {}
): Promise<WesawListPage> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 2000)
  const offset = Math.max(opts.offset ?? 0, 0)
  const q = (opts.q ?? '').trim().toLowerCase()
  const kind = (opts.kind ?? '').trim()
  const sub = (opts.sub ?? '').trim()
  const all = await allRows()
  const matched = q
    ? all.filter((r) => r.name.toLowerCase().includes(q) || r.talker.toLowerCase().includes(q))
    : all
  const counts: WesawListPage['counts'] = {
    all: matched.length,
    contacts: 0,
    groups: 0,
    official: 0,
    wechat: 0,
    wecom: 0,
    normal: 0,
    folded: 0,
    subscription: 0,
    service: 0,
  }
  for (const r of matched) {
    if (r.kind === '群聊') counts.groups += 1
    else if (r.kind === '公众号') counts.official += 1
    else counts.contacts += 1
    counts[r.sub] += 1
  }
  let rows = kind ? matched.filter((r) => r.kind === kind) : matched
  if (sub) rows = rows.filter((r) => r.sub === sub)
  const dirs = workspaceDirs()
  return {
    sessions: rows
      .slice(offset, offset + limit)
      .map((r) => ({ ...r, agent: agentStateOf(r, dirs.get(r.talker)) })),
    total: rows.length,
    hasMore: offset + limit < rows.length,
    counts,
  }
}

// ---- 正文（weSaw 显示口径：project.md 条目 + 未入账的助手消息）----
// weSaw 把 project.md 的工作纪要条目还原成 assistant 气泡（三种写法并存），
// 会话流水里没写进条目的助手回复补在后面；user 侧照旧走会话流水。

// 日期三种分隔符都在用（-、/、‑、–）；分钟常写成 20:3x（只精确到十位），不能按「无时间」丢掉。
const PROJECT_ENTRY_RE = /^#{2,3}\s+\**\s*(\d{4})[/\-‑–](\d{1,2})[/\-‑–](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}|[0-9]?[xX]))?(?::\d{2})?/
const PROJECT_BULLET_RE = /^[-*]\s+\**\s*(\d{4})[/\-‑–](\d{1,2})[/\-‑–](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}|[0-9]?[xX]))?/
const PROJECT_BARE_RE = /^\**\s*(\d{4})[/\-‑–](\d{1,2})[/\-‑–](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}|[0-9]?[xX]))?(?::\d{2})?\s*\**\s*[—–：:-]/

/** 正文里的绝对时刻（水位终点、取数时刻等），纪要真正发生的时间以它为准 */
const BODY_DATETIME_RE = /(\d{4})[/\-‑–](\d{1,2})[/\-‑–](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/g
const BODY_CLOCK_RE = /(?<!\d)(\d{1,2}):(\d{2}):(\d{2})(?!\d)/g

function latestBodyTime(body: string, dayStart: number, hintMs: number | null): number {
  let best = 0
  const take = (t: number) => {
    if (!Number.isFinite(t)) return
    if (t < dayStart || t > dayStart + 36 * 3600_000) return
    if (t > best) best = t
  }
  for (const m of body.matchAll(BODY_DATETIME_RE)) {
    take(new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0).getTime())
  }
  // 光秃秃的 20:27:43 没带日期，只认标题钟点前后 3 小时内的——否则会把「水位 11-29 20:31:50」
  // 这种前一天的钟点当成今天的时刻，整条纪要就被挪到晚上去了。
  if (hintMs !== null) {
    for (const m of body.matchAll(BODY_CLOCK_RE)) {
      const t = dayStart + (+m[1] * 60 + +m[2]) * 60_000 + +m[3] * 1000
      if (Math.abs(t - hintMs) <= 3 * 3600_000) take(t)
    }
  }
  return best
}

/** 条目时间：标题钟点打底（20:3x 按 30 分算），再用正文最晚时刻校准 */
function entryTime(hit: RegExpExecArray, body: string, dayStart: number): number {
  if (!dayStart) return 0
  let base = 0
  if (hit[4]) {
    const h = Number(hit[4])
    const raw = hit[5] ?? ''
    const m = /x/i.test(raw) ? (Number(raw.replace(/x/i, '')) || 0) * 10 : Number(raw || 0)
    if (h <= 23 && m <= 59) base = dayStart + (h * 60 + m) * 60_000
  }
  const bodyMax = latestBodyTime(body, dayStart, base || null)
  if (!bodyMax) return base || dayStart
  return base ? Math.max(base, bodyMax) : bodyMax
}

interface ProjectEntry {
  text: string
  timestamp: number
}

/** project.md → 条目，保持文件序（weSaw 写的时候最新在上，合并时再翻正） */
function parseProjectEntries(dir: string): ProjectEntry[] {
  let raw: string
  try {
    raw = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
  } catch {
    return []
  }
  const lines = raw.split(/\r?\n/)
  const matcher = lines.some((l) => PROJECT_ENTRY_RE.test(l))
    ? PROJECT_ENTRY_RE
    : lines.some((l) => PROJECT_BULLET_RE.test(l))
      ? PROJECT_BULLET_RE
      : PROJECT_BARE_RE
  const entries: ProjectEntry[] = []
  let current: { lines: string[]; day: number; hit: RegExpExecArray } | null = null
  const flush = () => {
    if (!current) return
    const text = current.lines.join('\n').trim()
    if (text) entries.push({ text, timestamp: entryTime(current.hit, text, current.day) })
  }
  for (const line of lines) {
    const hit = matcher.exec(line)
    if (!hit) {
      if (current) current.lines.push(line)
      continue
    }
    flush()
    const day = new Date(Number(hit[1]), Number(hit[2]) - 1, Number(hit[3])).getTime()
    current = { lines: [line.trim()], day: Number.isFinite(day) ? day : 0, hit }
  }
  flush()
  return entries
}

/** 注入的联系人上下文信封（与 weSaw 同一口径：只留标记后面用户真正说的那句） */
const INJECTED_CONTEXT_RE = /\n\n---\n\n(用户消息|来信提醒|来信补投|每日来信汇总|会话换届交接|建档引导)：/

/** 运行时工具名报错的残句（模型把工具名带空格调错，CLI 直接把错误当助手正文写盘） */
const TOOL_ERROR_TEXT_RE = /^Tool\s*"[^"]{0,40}"\s*does not exist in the current tool set\.?$/

/** 用户气泡：剥掉 system-reminder 与投喂信封，合成的运行时提示不还原 */
function stripUserText(raw: string): string {
  // 开场标签常带属性（如 <system-reminder data-role="error-recovery">），不能只认裸标签
  let text = raw.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim()
  if (!text || /^<system-reminder[\s>]/.test(text)) return ''
  if (/^<(task-notification|notification[\s>]|cron-fire[\s>]|cb_summary[\s>]|conversation_summary[\s>])/.test(text)) return ''
  const marker = INJECTED_CONTEXT_RE.exec(text)
  if (marker) {
    const body = text.slice(marker.index + marker[0].length).trim()
    text = marker[1] === '用户消息' || !body ? body : `【${marker[1]}】${body}`
  }
  return text
}

type Row = {
  type?: string
  id?: string
  role?: string
  timestamp?: number | string
  content?: unknown
  message?: { role?: string; id?: string; content?: unknown }
}

function rowContent(row: Row): Array<Record<string, unknown>> {
  const raw = row.message?.content ?? row.content
  return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
}

function rowTime(row: Row): number {
  const ts = row.timestamp
  if (typeof ts === 'number') return ts
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/**
 * codebuddy 会话 jsonl：type='message' 行，role 在顶层；
 * user 块是 input_text（带 tool_result 的是工具回包，跳过），assistant 块是 output_text；
 * 同一 message.id 的多帧取末帧（快照会增长）。
 */
function parseCodebuddy(raw: string): TranscriptMessage[] {
  const items: Array<{ key: string; msg: TranscriptMessage }> = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let row: Row
    try {
      row = JSON.parse(line) as Row
    } catch {
      continue
    }
    if (row.type !== 'message') continue
    const role = (row.role ?? row.message?.role) as string | undefined
    if (role !== 'user' && role !== 'assistant') continue
    const blocks = rowContent(row)
    if (role === 'user' && blocks.some((b) => b?.type === 'tool_result' || b?.type === 'tool_output')) continue
    const text = blocks
      .map((b) => (b?.type === 'output_text' || b?.type === 'input_text' ? String(b.text ?? '') : ''))
      .join('')
      .trim()
    if (!text) continue
    // 运行时工具报错是失败回合的残句，不是 agent 的答复，不进气泡
    if (role === 'assistant' && TOOL_ERROR_TEXT_RE.test(text)) continue
    const shown = role === 'user' ? stripUserText(text) : text
    if (!shown) continue
    const ts = rowTime(row)
    const msg = {
      role,
      parts: [{ kind: 'text', text: shown }],
      timestamp: ts ? new Date(ts).toISOString() : null,
    } as unknown as TranscriptMessage
    const key = String(row.message?.id ?? row.id ?? '')
    if (key) {
      const at = items.findIndex((x) => x.key === key)
      if (at >= 0) {
        items[at].msg = msg
        continue
      }
    }
    items.push({ key, msg })
  }
  return items.map((x) => x.msg)
}

function readRaw(file: string, limit = MAX_READ_BYTES): string {
  const st = fs.statSync(file)
  if (st.size <= limit) return fs.readFileSync(file, 'utf8')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(limit)
    fs.readSync(fd, buf, 0, limit, st.size - limit)
    const raw = buf.toString('utf8')
    return raw.slice(raw.indexOf('\n') + 1) // 丢掉被截断的首行
  } finally {
    fs.closeSync(fd)
  }
}

/** 会话文件按整份读（上限 20MB），按 (size, mtime) 缓存解析结果——几十份文件轮询也不重读。
 *  不能用「只读尾部」省事：5MB 的会话里头部全是用户指令，砍掉就成「我发的命令不见了」。 */
const SESSION_READ_BYTES = MAX_READ_BYTES
const sessionCache = new Map<string, { size: number; mtime: number; msgs: TranscriptMessage[] }>()

function parseSessionFile(file: string, cli: string): TranscriptMessage[] {
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    return []
  }
  const key = `${cli}:${file}`
  const hit = sessionCache.get(key)
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.msgs
  let msgs: TranscriptMessage[] = []
  try {
    const raw = readRaw(file, SESSION_READ_BYTES)
    msgs =
      cli === 'codebuddy'
        ? parseCodebuddy(raw)
        : cli === 'kimi'
          ? parseKimi(raw)
          : cli === 'pi'
            ? parsePi(raw)
            : []
  } catch {
    msgs = []
  }
  if (sessionCache.size > 200) sessionCache.delete(sessionCache.keys().next().value as string)
  sessionCache.set(key, { size: st.size, mtime: st.mtimeMs, msgs })
  return msgs
}

function messageText(m: TranscriptMessage): string {
  const parts = (m as unknown as { parts?: Array<{ kind?: string; text?: string }> }).parts ?? []
  return parts
    .filter((p) => p.kind === 'text' && p.text)
    .map((p) => p.text as string)
    .join('\n')
}

const normalize = (s: string) => s.replace(/\s+/g, ' ').trim()

export interface WesawTranscriptPage {
  exists: boolean
  messages: TranscriptMessage[]
  cli?: string
}

/** weSaw 6131 的对话历史：与对话栏同一份解析 + 排序；取不到返回 null，走本地回落 */
interface WesawRemoteMessage {
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
}

async function fetchWesawHistory(chatKey: string): Promise<TranscriptMessage[] | null> {
  try {
    const token = fs.readFileSync(WESAW_TOKEN, 'utf8').trim()
    const res = await fetch(`${WESAW_API}/agent_chat_history?chat=${encodeURIComponent(chatKey)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return null
    const payload = (await res.json()) as { success?: boolean; messages?: WesawRemoteMessage[] }
    if (!payload.success || !Array.isArray(payload.messages)) return null
    return payload.messages.map((message) => ({
      role: message.role,
      parts: [{ kind: 'text' as const, text: message.text }],
      timestamp: message.timestamp ? new Date(message.timestamp).toISOString() : null,
    }))
  } catch {
    return null
  }
}

/**
 * 读一个 weSaw 会话的 agent 对话。id = talker（wxid / 群 id / 公众号 id）的 base64url。
 * 有 weSaw 主进程可用时直接取 6131 的同一份历史（同进程解析 + 同排序，两边显示永远一致）；
 * 取不到才回落本地解析（会话流水的 user ＋ project 条目）。2026-11-26 高律师「两边要一样」。
 */
export async function readWesawTranscript(id: string): Promise<WesawTranscriptPage> {
  let talker: string
  try {
    talker = Buffer.from(id, 'base64url').toString('utf8')
  } catch {
    return { exists: false, messages: [] }
  }
  const dir = workspaceDirs().get(talker)
  if (!dir || !safeIsDir(dir)) return { exists: false, messages: [] }

  const chatKey = wesawChatKeyOf(talker)
  if (chatKey) {
    const remote = await fetchWesawHistory(chatKey)
    if (remote) {
      return { exists: remote.length > 0, messages: remote, cli: readBinding(dir).cli || undefined }
    }
  }

  const bind = readBinding(dir)
  // 该工作区所有轮次的会话文件都读，按时间去重合并——只取最新一份会漏掉前几轮的问答
  const resolved = resolveTranscripts(dir, bind.cli, bind.sessionId)
  const session: TranscriptMessage[] = []
  const seenMsg = new Set<string>()
  for (const item of resolved) {
    if (!item.file) continue
    for (const m of parseSessionFile(item.file, item.cli)) {
      const text = messageText(m)
      if (!text) continue
      const key = `${m.role}|${(m as unknown as { timestamp?: string | null }).timestamp ?? ''}|${text.length}|${text.slice(0, 120)}`
      if (seenMsg.has(key)) continue
      seenMsg.add(key)
      session.push(m)
    }
  }

  const entries = parseProjectEntries(dir)
  const entryBlob = entries.map((e) => normalize(e.text)).join('\n')
  const covered = (text: string): boolean => {
    const t = normalize(text)
    if (t.length < 40) return false
    return entryBlob.includes(t.slice(0, 40)) || entryBlob.includes(t.slice(-40))
  }
  const tsOf = (m: TranscriptMessage): number => {
    const iso = (m as unknown as { timestamp?: string | null }).timestamp
    const parsed = iso ? Date.parse(iso) : NaN
    return Number.isNaN(parsed) ? 0 : parsed
  }

  const users = session.filter((m) => m.role === 'user')
  // 助手回复只按「是否已被 project.md 纪要覆盖」去重，不按时间截断。
  // 旧写法是 tsOf(m) > newestEntryTs；纪要从标题只解析到日期（当天 00:00），
  // 于是只要第二天落了一条新纪要，前一天的回复就全部被判为「已在纪要里」而被吞——
  // 表现为「明明回复了却看不到」（2026-11-30 25民1047 线：20:03 问、20:10 答，
  // 次日纪要一落，那条答就不见了）。
  const assistants = session.filter((m) => m.role === 'assistant')
  const assistantText = assistants.map((m) => normalize(messageText(m)))
  const tail = assistants.filter((m, i) => {
    const text = assistantText[i]
    if (!text) return false
    // 流式残帧：后面那条把这一条整段装进去了，只留完整的那条
    for (let j = i + 1; j < assistantText.length; j += 1) {
      const later = assistantText[j]
      if (later && later !== text && later.startsWith(text)) return false
    }
    return !covered(messageText(m))
  })
  const projectMsgs: TranscriptMessage[] = entries
    .slice()
    .reverse()
    .map(
      (e) =>
        ({
          role: 'assistant',
          parts: [{ kind: 'text', text: e.text }],
          timestamp: e.timestamp ? new Date(e.timestamp).toISOString() : null,
        }) as unknown as TranscriptMessage
    )

  const messages = [...users, ...projectMsgs, ...tail].sort((a, b) => {
    const ta = tsOf(a) || Number.MAX_SAFE_INTEGER
    const tb = tsOf(b) || Number.MAX_SAFE_INTEGER
    return ta - tb
  })

  return { exists: messages.length > 0, messages, cli: resolved[0]?.cli || undefined }
}
