import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import os from 'node:os'
import { test } from 'node:test'
import type { Session as SessionType } from './session'
import type { SpawnSpec } from './templates'

// session.ts 经 ESM 加载会撞上 @xterm/headless（UMD 包）无具名导出的限制，测试走 CJS require 绕过
const { Session } = createRequire(import.meta.url)('./session.ts') as typeof import('./session')

const STOP_GRACE_MS = 5000 // 与 session.ts 内部常量一致

function makeSession(): SessionType {
  return new Session({
    id: 'test-session',
    name: 'test',
    templateId: 'test',
    command: 'cat',
    args: [],
    cwd: os.tmpdir(),
    color: '#fff',
    claudeSessionId: null,
  })
}

const catSpec: SpawnSpec = { file: '/bin/cat', args: [], cwd: os.tmpdir(), env: {} }

test('sendline validates running state before marking working', () => {
  const session = makeSession()
  assert.equal(session.trafficState, 'exited')
  assert.throws(() => session.sendline('hello'), /会话未在运行/)
  // 已退出会话不得留下持久化的假 working 状态
  assert.equal(session.trafficState, 'exited')
})

test('repeated stop leaves no orphan SIGKILL timer behind', async () => {
  const session = makeSession()
  try {
    session.spawnProcess(catSpec)
    session.stop()
    session.stop() // 第二次 stop 覆盖句柄前必须清掉旧定时器
    await once(session, 'exit')
    assert.equal(session.exitReason, 'user-stop')
    // restart 出新进程后，孤定时器到点会 SIGKILL 新进程并记为 crash：
    // 真实等待超过兜底宽限期，确认新进程仍存活（不用 mock timers——会卡死 node-pty 内部定时器）
    session.spawnProcess(catSpec)
    await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS + 1000))
    assert.equal(session.isRunning, true)
  } finally {
    session.dispose()
  }
})

// ---- 输入框识别（2026-11-10 mcode 实测：提示符是 ›，空框显示占位提示语）----

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless')

/** 造一屏 mcode TUI 画面（144 列，够宽不折行） */
async function mcodeScreen(lines: string[]): Promise<InstanceType<typeof Terminal>> {
  const term = new Terminal({ cols: 144, rows: 31, allowProposedApi: true })
  term.write(lines.join('\r\n'))
  await new Promise((r) => setTimeout(r, 30))
  return term
}

const MCODE_HINT = '    Message · Enter send · Ctrl+J newline'
const MCODE_SEPARATOR = '    ──────────────────────────────────────────'
const MCODE_FOOTER = '  /private/tmp │ Full access │ ✦ M3.1-Flash · Effort default │ Context 512K'

test('inputBoxText：认得 mcode 的 › 提示符（U+203A），尾字能对上', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
    MCODE_HINT,
    MCODE_SEPARATOR,
    '  ›  测试文字ABC',
    MCODE_SEPARATOR,
    '',
    MCODE_FOOTER,
  ])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.notEqual(box, null)
  assert.equal(box?.replace(/\s+/g, ''), '测试文字ABC')
})

test('inputBoxText：claude 系 > 提示符仍认得（回归护栏）', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen(['  >  hello world'])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.equal(box?.replace(/\s+/g, ''), 'helloworld')
})

test('submitUntilAccepted：mcode 占位符空框不盲按回车（终端里打的字不会被自动发送）', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
      MCODE_HINT,
      MCODE_SEPARATOR,
      '  ›  Ask Mcode to do anything',
      MCODE_SEPARATOR,
      '',
      MCODE_FOOTER,
    ])
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const submit = (session as unknown as {
      submitUntilAccepted: (snippet: string, body: string, absent: boolean, boxBefore: string | null) => void
    }).submitUntilAccepted
    submit.call(session, '测试文字ABC', '测试文字ABC', false, 'Ask Mcode to do anything')
    await new Promise((r) => setTimeout(r, 3500))
    assert.equal(writes.filter((w) => w === '\r').length, 0)
  } finally {
    session.dispose()
  }
})

test('submitUntilAccepted：认得输入框且尾字在框里 → 补按回车提交', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
      MCODE_HINT,
      MCODE_SEPARATOR,
      '  ›  测试文字ABC',
      MCODE_SEPARATOR,
      '',
      MCODE_FOOTER,
    ])
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const submit = (session as unknown as {
      submitUntilAccepted: (snippet: string, body: string, absent: boolean, boxBefore: string | null) => void
    }).submitUntilAccepted
    submit.call(session, '测试文字ABC', '测试文字ABC', false, 'Ask Mcode to do anything')
    await new Promise((r) => setTimeout(r, 1500))
    assert.ok(writes.filter((w) => w === '\r').length >= 1)
  } finally {
    session.dispose()
  }
})

// ---- pi 的输入框没有提示符（2026-11-26 报障：对话栏发出的命令挂在框里、发送不出去）----
// pi 的编辑器是两条满宽横线夹正文，底边之下固定三行（cwd／上下文占比／模型），
// 顶边忙的时候写成「── ⠇ Working ───」。旧正则只认 > ❯ ›，pi 会话一律认不出框。

const PI_RULE = '─'.repeat(100)
const PI_FOOTER = ['/Users/gao', '0.0%/300k (auto)                              (wb2api) deepseek-v4.1-flash • medium', '🔌 MCP: 1 server enabled']

test('inputBoxText：认得 pi 的边框式输入框（无提示符）', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
    PI_RULE,
    ' Package Updates Available',
    PI_RULE,
    '',
    PI_RULE,
    '这条是测试文字ABC',
    PI_RULE,
    ...PI_FOOTER,
  ])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.notEqual(box, null, 'pi 的框必须认得出，认不出＝提交复看全程盲按')
  assert.equal(box?.replace(/\s+/g, ''), '这条是测试文字ABC')
})

test('inputBoxText：pi 空框返回空串（不是 null），已提交能被判成「框空了」', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([PI_RULE, '', PI_RULE, ...PI_FOOTER])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.equal(box, '')
})

test('inputBoxText：pi 忙时顶边带 Working 也认得出', async () => {
  const session = makeSession()
  const top = `── ⠇ Working ${'─'.repeat(86)}`
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([top, '这条是测试文字ABC', PI_RULE, ...PI_FOOTER])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.equal(box?.replace(/\s+/g, ''), '这条是测试文字ABC')
})

test('inputBoxText：没有 pi 状态行（x%/yk）时不当输入框——正文分隔线不能被误认', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
    'assistant 正文第一行',
    PI_RULE,
    'assistant 正文第二行',
    PI_RULE,
  ])
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.equal(box, null)
})

type SubmitFn = (snippet: string, body: string, absent: boolean, boxBefore: string | null) => void

test('submitUntilAccepted（pi 故障注入）：尾字挂在框里 → 补按回车', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([
      PI_RULE,
      '这条是测试文字ABC',
      PI_RULE,
      ...PI_FOOTER,
    ])
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const submit = (session as unknown as { submitUntilAccepted: SubmitFn }).submitUntilAccepted
    submit.call(session, '这条是测试文字ABC', '这条是测试文字ABC', false, '')
    await new Promise((r) => setTimeout(r, 1500))
    assert.ok(writes.filter((w) => w === '\r').length >= 1, '认不出框就一次都不会按')
  } finally {
    session.dispose()
  }
})

test('submitUntilAccepted（pi 故障注入）：启动重绘吞掉首条消息（框空、无回执）→ 重写一次', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    // 写入那一刻框还没画出来（boxBefore=null → 交出去时按 boxAbsent 处理），随后框是空的
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen([PI_RULE, '', PI_RULE, ...PI_FOOTER])
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const submit = (session as unknown as { submitUntilAccepted: SubmitFn }).submitUntilAccepted
    submit.call(session, '看下areco这边', '看下areco这边', true, null)
    await new Promise((r) => setTimeout(r, 5000))
    assert.ok(writes.some((w) => w.includes('看下areco这边')), '首条被吞掉的正文必须补写，不能挂在黑洞里')
  } finally {
    session.dispose()
  }
})

// ---- pi 运行中的 steer 形态（2026-11-26 实测）----
// 回车 1 秒内框里就变成两行：` Steering: 正文` + ` ↳ Option+Up to edit all queued messages`，
// 这一轮跑完正文才被消耗。这不是「挂在框里没提交」，补按回车只会往空编辑器里塞、
// 最后还误报未送达（CodeBuddy ≥2.111 的实时 steer 同一口径：回车下得去就算送达）。

const steerBox = (text: string) => [PI_RULE, ` Steering: ${text}`, ' ↳ Option+Up to edit all queued messages', PI_RULE, ...PI_FOOTER]

test('inputBoxText：pi 的 Steering 待插队块也能认出框', async () => {
  const session = makeSession()
  ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen(steerBox('STEER-B 只回收到'))
  const box = (session as unknown as { inputBoxText: () => string | null }).inputBoxText()
  assert.notEqual(box, null)
  assert.ok(box?.includes('Steering: STEER-B'))
})

test('submitUntilAccepted（pi 故障注入）：框里是本条的 Steering 待插队 → 直接判已受理，不再补按', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen(steerBox('STEER-B 只回收到'))
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const states: string[] = []
    session.on('submit-state', (e: { state: string }) => states.push(e.state))
    const submit = (session as unknown as { submitUntilAccepted: SubmitFn }).submitUntilAccepted
    submit.call(session, '只回收到', 'STEER-B 只回收到', false, '')
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(writes.filter((w) => w === '\r').length, 0, '已受理还补按＝往空编辑器塞回车')
    assert.deepEqual(states, ['ok'])
  } finally {
    session.dispose()
  }
})

test('submitUntilAccepted（pi 故障注入）：框里是别人的 Steering（不含本条尾字）→ 不算受理，照常补按', async () => {
  const session = makeSession()
  session.spawnProcess(catSpec)
  try {
    ;(session as unknown as { shadow: unknown }).shadow = await mcodeScreen(steerBox('上一条别人的插队'))
    const writes: string[] = []
    ;(session as unknown as { pty: { write: (d: string) => void } }).pty.write = (d: string) => {
      writes.push(d)
    }
    const submit = (session as unknown as { submitUntilAccepted: SubmitFn }).submitUntilAccepted
    submit.call(session, '这条是测试文字ABC', '这条是测试文字ABC', false, '')
    await new Promise((r) => setTimeout(r, 3500))
    assert.ok(writes.filter((w) => w === '\r').length >= 1)
  } finally {
    session.dispose()
  }
})
