// 案件工作区：案卷扫描、readme/文件夹名解析、按 cwd 自动认领与显式绑定优先级。
// 隔离：先于 import 设 ARECO_ROOT + HOME，案件根与绑定表都落临时目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionSummary } from '../../../shared/protocol'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'areco-case-workspace-'))
process.env.ARECO_ROOT = root
process.env.HOME = root

const dataDir = path.join(root, 'data')
const civilRoot = path.join(root, 'Desktop', '民事案件')
const caseDir = path.join(civilRoot, '26民0445傅嘉vs中交第四航务工程局有限公司（劳动争议）（一审）')
const placeholderDir = path.join(civilRoot, '26民1010陈孟威vs蓬江区星际会酒吧（合伙份额债务纠纷）')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(caseDir, { recursive: true })
fs.mkdirSync(placeholderDir, { recursive: true })
fs.writeFileSync(path.join(placeholderDir, 'file.md'), '# 占位\n')
fs.writeFileSync(
  path.join(caseDir, 'readme.md'),
  [
    '---',
    'schema: 7',
    'internalCode: 26民0445',
    'status: OPEN',
    'matterType: CIVIL',
    'parties:',
    '  - name: 傅嘉',
    '    side: CLIENT',
    '    proceduralRole: 原告',
    '  - name: 中交第四航务工程局有限公司',
    '    side: OPPONENT',
    '    proceduralRole: 被告',
    '---',
    '# 26民0445',
    '',
    '## 案件卡片',
    '',
    '| 项目 | 内容 |',
    '|------|------|',
    '| 委托人 | 傅嘉 |',
    '| 对方 | 中交第四航务工程局有限公司 |',
    '| 案由 | 劳动争议 |',
    '| 授权范围 | 一审、执行 |',
    '| 下一步 | 等受理 |',
    '',
    '## 其他',
    '正文不应被当卡片。',
  ].join('\n')
)
fs.writeFileSync(
  path.join(dataDir, 'project-catalog.json'),
  JSON.stringify({ groups: [{ id: 'cases', roots: [civilRoot] }] })
)

const svc = await import('./case-workspace')

function session(over: Partial<SessionSummary> & { id: string; cwd: string }): SessionSummary {
  return {
    name: over.id,
    autoNamed: true,
    templateId: 'tpl',
    command: 'codebuddy',
    args: [],
    color: '#000',
    status: 'running',
    pid: null,
    epoch: 0,
    createdAt: 1,
    startedAt: 1,
    exitedAt: null,
    exitCode: null,
    exitReason: null,
    trafficState: 'idle',
    trafficUpdatedAt: 1,
    lastLine: '',
    cols: 80,
    rows: 24,
    claudeSessionId: null,
    claudeHome: null,
    transcriptDir: null,
    agentSessionId: null,
    agentBindingHash: null,
    promptCount: 0,
    outputChars: 0,
    archived: false,
    ...over,
  } as SessionSummary
}

test('扫描案件根：缺 readme 的占位夹也列，卡片字段优先于 parties', () => {
  const page = svc.listCases({ sessions: [] })
  assert.equal(page.counts.all, 2)
  assert.deepEqual(page.categories, ['民事'])
  assert.equal(page.counts.byCategory['民事'], 2)

  const hit = page.cases.find((c) => c.path === caseDir)
  assert.ok(hit)
  assert.equal(hit.code, '26民0445')
  assert.equal(hit.name, '傅嘉vs中交第四航务工程局有限公司')
  assert.equal(hit.cause, '劳动争议')
  assert.deepEqual(hit.stages, ['一审'])
  assert.equal(hit.client, '傅嘉')
  assert.equal(hit.opponent, '中交第四航务工程局有限公司')
  assert.equal(hit.authorization, '一审、执行')

  const placeholder = page.cases.find((c) => c.path === placeholderDir)
  assert.ok(placeholder)
  assert.equal(placeholder.code, '26民1010')
  assert.equal(placeholder.client, '')
})

test('agent：cwd 落在案卷里自动认领，显式绑定优先，解绑后不再自动认领', () => {
  const inside = session({ id: 's-inside', cwd: path.join(caseDir, '1立案材料'), status: 'running' })
  const outside = session({ id: 's-out', cwd: path.join(root, 'Desktop'), status: 'running' })
  assert.equal(svc.resolveCaseAgent(caseDir, [outside, inside])?.sessionId, 's-inside')

  svc.bindCaseAgent(caseDir, 's-out')
  assert.equal(svc.resolveCaseAgent(caseDir, [outside, inside])?.sessionId, 's-out')
  assert.equal(svc.resolveCaseAgent(caseDir, [outside, inside])?.source, 'bound')

  svc.bindCaseAgent(caseDir, null)
  assert.equal(svc.resolveCaseAgent(caseDir, [outside, inside]), null)
})

test('排序：按跟进 agent 最后一次干活时间倒序，没 agent 的垫底', () => {
  const recent = session({
    id: 's-recent',
    cwd: path.join(root, 'Desktop'),
    trafficUpdatedAt: Date.now(),
    startedAt: Date.now() - 1000,
  })
  svc.bindCaseAgent(placeholderDir, 's-recent')
  const page = svc.listCases({ sessions: [recent] })
  assert.equal(page.cases[0].path, placeholderDir)
  assert.equal(page.cases[0].agent?.sessionId, 's-recent')
  assert.equal(page.cases[1].agent, null)
  svc.bindCaseAgent(placeholderDir, null)
})

test('findCase 只认扫描到的案卷目录', () => {
  assert.ok(svc.findCase(caseDir))
  assert.equal(svc.findCase(path.join(root, 'Desktop')), null)
  assert.equal(svc.findCase('/etc'), null)
})
