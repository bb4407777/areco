// 案件工作区（2026-11-26 高律师定）：案件清单取 caselist 全量索引。
//
// 「案件」tab 不复刻 caselist 看板，只做两件事：
//   ① 列出 caselist `~/skills/caselist/data/cases.json` 的全部案件（Desktop 在办＋
//      Documents 两所旧档，含已结案）；Desktop 各案件根下还没进索引的新文件夹作补充，
//      元信息取索引字段，索引没有的才读案卷 readme／文件夹名；
//   ② 每个案卷可绑定一个 areco 会话当跟进 agent（data/case-agents.json 落盘），
//      没显式绑定时按会话 cwd 自动认领该案卷下最近的会话——在案卷目录里开的 agent
//      天然就是该案 agent，不要求先来这里登记。
//
// 原则：案件有无以 caselist 索引为准，索引滞后的新案由目录扫描补位；README 只提供展示字段；
// 绑定表是 areco 自己的偏好，不进案卷、不改 README。
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionSummary } from '../../../shared/protocol'
import { DATA_DIR } from '../config'
import { createLogger } from '../logger'

const log = createLogger('case-workspace')

const DESKTOP = path.join(os.homedir(), 'Desktop')
const CATALOG_PATH = path.join(DATA_DIR, 'project-catalog.json')
const BINDINGS_PATH = path.join(DATA_DIR, 'case-agents.json')
/** 案件全量索引（caselist 唯一重建入口 build_index.py 产出） */
const CASELIST_PATH = path.join(os.homedir(), 'skills/caselist/data/cases.json')

/** 案件夹判定：有这几个文件之一即算一个案卷工作区（两件套缺 readme 的占位夹也要列） */
const CASE_MARKERS = ['readme.md', 'README.md', 'file.md', 'project.md', 'PROJECT.md']
/** 只读 readme 头部：frontmatter 与案件卡片都在前几屏，几百 KB 的案卷不必整份读 */
const HEAD_BYTES = 200_000
/** 目录扫描缓存：新案/改名最多 15 秒后可见，够用又不每请求都摸一遍盘 */
const SCAN_TTL_MS = 15_000

/** 兜底案件根（project-catalog.json 缺失时用） */
const FALLBACK_ROOTS = [
  path.join(DESKTOP, '民事案件'),
  path.join(DESKTOP, '刑事案件'),
  path.join(DESKTOP, '非诉案件'),
  path.join(DESKTOP, '代立案'),
  path.join(DESKTOP, '咨询'),
]

const STAGE_WORDS = new Set([
  '一审',
  '二审',
  '再审',
  '仲裁',
  '执行',
  '执行异议',
  '代立案',
  '咨询',
  '侦查',
  '审查起诉',
  '起诉',
  '立案',
  '申诉',
  '非诉',
  '刑辩',
])

export interface CaseAgent {
  sessionId: string
  name: string
  status: string
  trafficState: string
  templateId: string
  updatedAt: number
  /** bound = 本页显式分配；cwd = 会话工作目录落在案卷里，自动认领 */
  source: 'bound' | 'cwd'
}

export interface CaseEntry {
  id: string
  path: string
  folder: string
  category: string
  /** 所别（五邑所／芙蓉所／泉胜所），跨所同号靠它消歧 */
  firm: string
  /** 律所内部案号（25民0467 / 26咨1126），取自 readme 或文件夹名前缀 */
  code: string
  /** 当事人段：傅嘉vs中交第四航务工程局有限公司 */
  name: string
  cause: string
  stages: string[]
  client: string
  opponent: string
  /** readme frontmatter 的 status（OPEN/CLOSED…），空串＝没读到 */
  status: string
  matterType: string
  /** 「案件卡片」表的授权范围行 */
  authorization: string
  updatedAt: number
  updatedLabel: string
  agent: CaseAgent | null
}

export interface CaseListResult {
  cases: CaseEntry[]
  /** 分类（＝案件根标签）与计数，第一项固定「全部」 */
  counts: { all: number; byCategory: Record<string, number> }
  categories: string[]
  updatedAt: number
}

interface RootSpec {
  dir: string
  label: string
}

interface CaseMeta {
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
}

interface FileCacheEntry {
  size: number
  mtimeMs: number
  meta: Omit<CaseMeta, 'updatedAt'>
}

let fileCache = new Map<string, FileCacheEntry>()
let scanCache: { at: number; cases: CaseEntry[] } | null = null

// ---- 案件根 ----

function roots(): RootSpec[] {
  try {
    const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')) as {
      groups?: Array<{ id?: string; roots?: string[] }>
    }
    const group = (raw.groups ?? []).find((g) => g.id === 'cases')
    const dirs = (group?.roots ?? []).filter((dir) => {
      if (!dir) return false
      if (dir.includes('/已归档/') || dir.includes('/待归档/')) return false
      return fs.existsSync(dir)
    })
    if (dirs.length) {
      return dirs.map((dir) => {
        const base = path.basename(dir)
        const label = base.length > 2 && base.endsWith('案件') ? base.slice(0, -2) : base
        return { dir, label }
      })
    }
  } catch {
    /* 没配置就走兜底 */
  }
  return FALLBACK_ROOTS.filter((dir) => fs.existsSync(dir)).map((dir) => {
    const base = path.basename(dir)
    const label = base.length > 2 && base.endsWith('案件') ? base.slice(0, -2) : base
    return { dir, label }
  })
}

function isCaseDir(dir: string): boolean {
  for (const marker of CASE_MARKERS) {
    try {
      if (fs.statSync(path.join(dir, marker)).isFile()) return true
    } catch {
      /* 下一个 marker */
    }
  }
  return false
}

// ---- readme 解析 ----

function readHead(file: string): string {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
    return buf.subarray(0, n).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function frontmatterOf(text: string): string {
  if (!text.startsWith('---')) return ''
  const end = text.indexOf('\n---', 3)
  if (end < 0) return ''
  return text.slice(text.indexOf('\n') + 1, end)
}

function scalar(fm: string, key: string): string {
  const m = fm.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'))
  if (!m) return ''
  return m[1].trim().replace(/^["']|["']$/g, '')
}

function partiesOf(fm: string): { client: string; opponent: string } {
  const out = { client: '', opponent: '' }
  let side = ''
  let name = ''
  const flush = () => {
    if (!name || !side) return
    if (side === 'CLIENT' && !out.client) out.client = name
    if (side === 'OPPONENT') out.opponent = out.opponent ? `${out.opponent}、${name}` : name
  }
  for (const line of fm.split('\n')) {
    const nm = line.match(/^\s*-\s+name:\s*(.+)$/)
    if (nm) {
      flush()
      name = nm[1].trim().replace(/^["']|["']$/g, '')
      side = ''
      continue
    }
    if (/^\S/.test(line) && line.trim()) {
      flush()
      name = ''
      side = ''
      continue
    }
    const sm = line.match(/^\s+side:\s*(\S+)/)
    if (sm) side = sm[1].trim().toUpperCase()
  }
  flush()
  return out
}

function plainCell(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '；')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 「案件卡片」表：| 委托人 | 刘晶 | 这类两列表格，取前 40 行（卡片都在开头） */
function cardOf(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  const idx = text.indexOf('## 案件卡片')
  if (idx < 0) return out
  const lines = text.slice(idx).split('\n').slice(0, 60)
  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (cells.length < 2) continue
    const key = plainCell(cells[0])
    if (!key || /^[-: ]+$/.test(key) || key === '项目') continue
    if (!(key in out)) out[key] = plainCell(cells.slice(1).join('|'))
  }
  return out
}

function parseFolderName(folder: string): Pick<CaseMeta, 'code' | 'name' | 'cause' | 'stages'> {
  // 案号整体取到分案号（24民0396-1）：`-1` 属于案号，不能落到当事人段
  const m = folder.match(/^(\d{2}[民刑非代咨仲执行]\d{3,5}(?:-\d+)?)/)
  const code = m?.[1] ?? ''
  const rest = code ? folder.slice(code.length) : folder
  const parens = [...rest.matchAll(/[（(]([^）)]+)[）)]/g)].map((x) => x[1].trim())
  const stages = parens.filter((p) => STAGE_WORDS.has(p))
  const cause = parens.find((p) => !STAGE_WORDS.has(p)) ?? ''
  const name = rest.split(/[（(]/)[0].trim() || rest
  return { code, name, cause, stages }
}

function metaOf(casePath: string, folder: string): CaseMeta {
  let mtime = 0
  try {
    mtime = fs.statSync(casePath).mtimeMs
  } catch {
    /* ignore */
  }
  const readme = path.join(casePath, 'readme.md')
  let text = ''
  let readmeMtime = 0
  let readmeSize = 0
  try {
    const st = fs.statSync(readme)
    readmeMtime = st.mtimeMs
    readmeSize = st.size
    const cached = fileCache.get(readme)
    if (cached && cached.size === readmeSize && cached.mtimeMs === readmeMtime) {
      return { ...cached.meta, updatedAt: Math.max(mtime, readmeMtime) }
    }
    text = readHead(readme)
  } catch {
    /* 占位案卷没有 readme，只用文件夹名 */
  }

  const fm = frontmatterOf(text)
  const card = cardOf(text)
  const byFolder = parseFolderName(folder)
  const parties = fm ? partiesOf(fm) : { client: '', opponent: '' }

  const meta: Omit<CaseMeta, 'updatedAt'> = {
    firm: '',
    code: scalar(fm, 'internalCode') || byFolder.code,
    name: folder,
    cause: card['案由'] || byFolder.cause,
    stages: byFolder.stages,
    client: card['委托人'] || parties.client,
    opponent: card['对方'] || parties.opponent,
    status: scalar(fm, 'status'),
    matterType: scalar(fm, 'matterType'),
    authorization: card['授权范围'] || '',
  }
  fileCache.set(readme, { size: readmeSize, mtimeMs: readmeMtime, meta })
  return { ...meta, updatedAt: Math.max(mtime, readmeMtime) }
}

function fmtDay(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function caseIdOf(casePath: string): string {
  return crypto.createHash('sha1').update(casePath).digest('hex').slice(0, 12)
}

// ---- 扫描 ----

interface CaselistRecord {
  case_no?: string
  title?: string
  people?: Array<{ name?: string; role?: string }>
  tags?: string[]
  status?: string
  category_label?: string
  firm?: string
  updated_at?: string
  engagementScope?: { stages?: string[]; raw?: string }
  path?: string
  abs_path?: string
}

let caselistCache: { mtimeMs: number; size: number; cases: CaseEntry[] } | null = null

function dayMs(value: string | undefined): number {
  const m = (value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return 0
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
  return Number.isNaN(t) ? 0 : t
}

function dirMtime(dir: string): number {
  try {
    return fs.statSync(dir).mtimeMs
  } catch {
    return 0
  }
}

/** 标题括号里非阶段词的那一段当案由（文件夹名解析不到的补充） */
function causeOfTitle(title: string): string {
  const parens = [...title.matchAll(/[（(]([^）)]+)[）)]/g)].map((x) => x[1].trim())
  return parens.find((p) => !STAGE_WORDS.has(p)) ?? ''
}

/** 索引 tags 里排除分类/阶段/状态词后，最后一项多半是案由（典当纠纷、民间借贷…） */
const TAG_NOT_CAUSE = new Set([
  ...STAGE_WORDS,
  '民事',
  '刑事',
  '非诉',
  '代立案',
  '顾问',
  '专项',
  '公共',
  '执行中',
  '已结案',
  '结案',
  '归档',
  '待归档',
])

function causeOfTags(tags: string[] | undefined): string {
  const rest = (tags ?? []).map((t) => t.trim()).filter((t) => t && !TAG_NOT_CAUSE.has(t))
  return rest.length ? rest[rest.length - 1] : ''
}

function entryOfRecord(rec: CaselistRecord): CaseEntry | null {
  const abs = (rec.abs_path || (rec.path ? path.join(os.homedir(), rec.path) : '')).trim()
  if (!abs) return null
  const folder = path.basename(abs)
  const byFolder = parseFolderName(folder)
  const title = (rec.title ?? '').trim()
  const people = rec.people ?? []
  const namesOf = (role: string): string =>
    people
      .filter((p) => (p.role ?? '').toLowerCase() === role)
      .map((p) => (p.name ?? '').trim())
      .filter(Boolean)
      .join('、')
  const stages = byFolder.stages.length ? byFolder.stages : (rec.engagementScope?.stages ?? [])
  const updatedAt = dayMs(rec.updated_at) || dirMtime(abs)
  return {
    id: caseIdOf(abs),
    path: abs,
    folder,
    category: rec.category_label || '其他',
    firm: rec.firm ?? '',
    code: rec.case_no || byFolder.code,
    name: folder,
    cause: byFolder.cause || causeOfTitle(title) || causeOfTags(rec.tags),
    stages,
    client: namesOf('client'),
    opponent: namesOf('opposing'),
    status: rec.status ?? '',
    matterType: rec.category_label ?? '',
    authorization: rec.engagementScope?.raw ?? '',
    updatedAt,
    updatedLabel: fmtDay(updatedAt),
    agent: null,
  }
}

/** caselist 全量案件；文件按 mtime+size 缓存，索引一重建下个请求就换新 */
function scanCaselist(): CaseEntry[] {
  let st: fs.Stats
  try {
    st = fs.statSync(CASELIST_PATH)
  } catch {
    return []
  }
  if (caselistCache && caselistCache.mtimeMs === st.mtimeMs && caselistCache.size === st.size) {
    return caselistCache.cases
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CASELIST_PATH, 'utf8')) as CaselistRecord[]
    const byPath = new Map<string, CaseEntry>()
    for (const rec of Array.isArray(raw) ? raw : []) {
      const entry = entryOfRecord(rec)
      if (entry) byPath.set(path.resolve(entry.path), entry)
    }
    const cases = [...byPath.values()]
    caselistCache = { mtimeMs: st.mtimeMs, size: st.size, cases }
    return cases
  } catch (err) {
    log.warn(`读 caselist 索引失败：${err instanceof Error ? err.message : String(err)}`)
    return caselistCache?.cases ?? []
  }
}

/** Desktop 各案件根下还没进索引的新案卷（索引重建前的空窗期靠它兜底） */
function scanDesktopRoots(): CaseEntry[] {
  const out: CaseEntry[] = []
  for (const root of roots()) {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true })
    } catch (err) {
      log.warn(`读案件根失败 ${root.dir}：${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dir = path.join(root.dir, entry.name)
      if (!isCaseDir(dir)) continue
      const meta = metaOf(dir, entry.name)
      out.push({
        id: caseIdOf(dir),
        path: dir,
        folder: entry.name,
        category: root.label,
        ...meta,
        updatedAt: meta.updatedAt,
        updatedLabel: fmtDay(meta.updatedAt),
        agent: null,
      })
    }
  }
  return out
}

function scanCases(): CaseEntry[] {
  const now = Date.now()
  if (scanCache && now - scanCache.at < SCAN_TTL_MS) return scanCache.cases
  const indexed = scanCaselist()
  const seen = new Set(indexed.map((c) => path.resolve(c.path)))
  const out = [...indexed, ...scanDesktopRoots().filter((c) => !seen.has(path.resolve(c.path)))]
  out.sort((a, b) => b.updatedAt - a.updatedAt || a.folder.localeCompare(b.folder, 'zh-Hans-CN'))
  scanCache = { at: now, cases: out }
  return out
}

// ---- agent 绑定 ----

type Bindings = Record<string, { sessionId: string | null; assignedAt: number }>

let bindingsCache: { mtimeMs: number; data: Bindings } | null = null

/** 绑定表按 mtime 缓存：列表每个案卷都要查一次，别每次请求读 150 遍同一个文件 */
function readBindings(): Bindings {
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(BINDINGS_PATH).mtimeMs
    if (bindingsCache && bindingsCache.mtimeMs === mtimeMs) return bindingsCache.data
  } catch {
    return bindingsCache?.data ?? {}
  }
  try {
    const raw = JSON.parse(fs.readFileSync(BINDINGS_PATH, 'utf8')) as Bindings
    const data = raw && typeof raw === 'object' ? raw : {}
    bindingsCache = { mtimeMs, data }
    return data
  } catch {
    return bindingsCache?.data ?? {}
  }
}

function writeBindings(bindings: Bindings): void {
  const tmp = `${BINDINGS_PATH}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(bindings, null, 2), 'utf8')
  fs.renameSync(tmp, BINDINGS_PATH)
}

export function bindCaseAgent(casePath: string, sessionId: string | null): void {
  const bindings = { ...readBindings() }
  bindings[casePath] = { sessionId, assignedAt: Date.now() }
  writeBindings(bindings)
  try {
    bindingsCache = { mtimeMs: fs.statSync(BINDINGS_PATH).mtimeMs, data: bindings }
  } catch {
    bindingsCache = null
  }
}

const RUNNING = new Set(['running', 'spawning', 'stopping'])

/** 案卷 → 跟进 agent：显式绑定优先；没绑定就看哪个会话的 cwd 落在这个案卷里（最近的优先） */
export function resolveCaseAgent(casePath: string, sessions: SessionSummary[]): CaseAgent | null {
  const wanted = path.resolve(casePath)
  const inside = (cwd: string): boolean => {
    const p = path.resolve(cwd)
    return p === wanted || p.startsWith(wanted + path.sep)
  }
  const detail = (s: SessionSummary, source: 'bound' | 'cwd'): CaseAgent => ({
    sessionId: s.id,
    name: s.name,
    status: s.status,
    trafficState: s.trafficState,
    templateId: s.templateId,
    updatedAt: Math.max(s.trafficUpdatedAt ?? 0, s.startedAt ?? 0, s.createdAt),
    source,
  })

  const binding = readBindings()[casePath]
  if (binding?.sessionId) {
    const bound = sessions.find((s) => s.id === binding.sessionId)
    if (bound) return detail(bound, 'bound')
  }
  // 显式解绑（sessionId=null）后不再自动认领，避免刚解除又被同一个会话绑回来
  if (binding && binding.sessionId === null) return null

  const candidates = sessions.filter((s) => !s.archived && s.cwd && inside(s.cwd))
  if (!candidates.length) return null
  candidates.sort((a, b) => {
    const rank = (s: SessionSummary) => (RUNNING.has(s.status) ? 0 : 1)
    return (
      rank(a) - rank(b) ||
      Math.max(b.trafficUpdatedAt ?? 0, b.startedAt ?? 0, b.createdAt) -
        Math.max(a.trafficUpdatedAt ?? 0, a.startedAt ?? 0, a.createdAt)
    )
  })
  return detail(candidates[0], 'cwd')
}

// ---- 对外 ----

export function listCases(opts: { sessions: SessionSummary[]; q?: string; category?: string }): CaseListResult {
  const all = scanCases()
  const q = (opts.q ?? '').trim().toLowerCase()
  const byCategory: Record<string, number> = {}
  for (const c of all) byCategory[c.category] = (byCategory[c.category] ?? 0) + 1
  // 分类 tab 固定顺序（民事/刑事/代立案/咨询/非诉/顾问/专项 在前），其余按名字排在后面
  const PREFERRED = ['民事', '刑事', '代立案', '咨询', '非诉', '顾问', '专项']
  const categories = Object.keys(byCategory).sort((a, b) => {
    const ia = PREFERRED.indexOf(a)
    const ib = PREFERRED.indexOf(b)
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    return a.localeCompare(b, 'zh-Hans-CN')
  })

  const selected = opts.category && opts.category !== '全部' ? opts.category : ''
  const cases = all
    .filter((c) => !selected || c.category === selected)
    .filter((c) => {
      if (!q) return true
      return [c.code, c.name, c.folder, c.client, c.opponent, c.cause, c.path]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
    .map((c) => ({ ...c, agent: resolveCaseAgent(c.path, opts.sessions) }))
    // 排序按「跟进 agent 最后干活的时间」倒序（正在干活的最靠前）；没 agent 的排在后面按案卷修改时间
    .sort((a, b) => {
      const ka = a.agent?.updatedAt ?? 0
      const kb = b.agent?.updatedAt ?? 0
      if (ka || kb) {
        if (ka !== kb) return kb - ka
        if (a.agent && !b.agent) return -1
        if (!a.agent && b.agent) return 1
      }
      return b.updatedAt - a.updatedAt || a.folder.localeCompare(b.folder, 'zh-Hans-CN')
    })

  return {
    cases,
    categories,
    counts: { all: all.length, byCategory },
    updatedAt: scanCache?.at ?? Date.now(),
  }
}

/** 只接受扫描结果里的真实案卷目录：分配/解绑的 path 由前端回传，必须校验来源 */
export function findCase(casePath: string): CaseEntry | null {
  const wanted = path.resolve(casePath)
  return scanCases().find((c) => path.resolve(c.path) === wanted) ?? null
}
