import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, test } from 'node:test'

/**
 * 微信栏数据源＝weSaw 6131（直读微信原始消息）。这里用一台假 weSaw 验证分页与归一：
 * 首载取最近一页、增量按毫秒游标、更早一页按 before 窗口、命中窗口按 at、未知会话直接 exists:false。
 *
 * 假 weSaw 的口径照真接口：/chatlog 同一窗口里给「最新 N 条」，startTime/endTime 为 epoch 毫秒。
 */

interface FakeMsg {
  id: string
  isSender: boolean
  type: string
  content: string
  createTime: number
  contentData?: Record<string, unknown>
}

const TALKER_MD5 = '40690434d2f39f2df95cb4bded1b73cb'

function msg(i: number, base: number, opts: Partial<FakeMsg> = {}): FakeMsg {
  return {
    id: `${base}:${i}`,
    isSender: i % 2 === 0,
    type: '普通文本',
    content: `第${i}条`,
    createTime: base + i,
    ...opts,
  }
}

interface FakeServer {
  port: number
  close: () => Promise<void>
  setMessages: (msgs: FakeMsg[]) => void
}

/**
 * 假 weSaw 的口径照真接口：
 * - 只有 time 参数生效；startTime/endTime 独立参数被忽略
 * - time＝13 位 epoch 毫秒 → 自该时刻起、不限上界
 * - time＝"YYYY-MM-DD/HH:MM~YYYY-MM-DD/HH:MM" → 闭区间，端点含整分钟
 * - 同一窗口里给「最新 N 条」（limit 生效）
 */
function parseTimeParam(v: string): { start?: number; end?: number } {
  if (!v) return {}
  if (/^\d{10,13}$/.test(v)) {
    const n = Number(v)
    return { start: v.length <= 10 ? n * 1000 : n }
  }
  const m = v.match(
    /^(\d{4}-\d{2}-\d{2})\/(\d{2}):(\d{2})~(\d{4}-\d{2}-\d{2})\/(\d{2}):(\d{2})$/,
  )
  if (!m) return {}
  return {
    start: new Date(`${m[1]}T${m[2]}:${m[3]}:00`).getTime(),
    end: new Date(`${m[4]}T${m[5]}:${m[6]}:59.999`).getTime(),
  }
}

/** 起一台假 weSaw：/chatlog 按窗口取最新 N 条，/knowledge/search 回固定命中。 */
async function startFakeWesaw(initial: FakeMsg[]): Promise<FakeServer> {
  let messages = initial
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/api/v1/chatlog') {
      const talker = url.searchParams.get('talker') ?? ''
      if (talker !== TALKER_MD5) return send(404, { error: `未找到会话: ${talker}` })
      const limit = Number(url.searchParams.get('limit') ?? 0)
      const { start, end } = parseTimeParam(url.searchParams.get('time') ?? '')
      let rows = messages
      if (start !== undefined) rows = rows.filter((m) => m.createTime * 1000 >= start)
      if (end !== undefined) rows = rows.filter((m) => m.createTime * 1000 <= end)
      if (limit > 0 && rows.length > limit) rows = rows.slice(-limit) // 同一窗口给最新 N 条
      return send(200, {
        contact: { m_nsUsrName: 'mmo9cq8025-8R_AChlaH0eD-KhWwuk@weclaw', m_nsNickName: 'DeepSeek', md5: TALKER_MD5, type: 'user' },
        count: rows.length,
        messages: rows,
      })
    }
    if (url.pathname === '/api/v1/knowledge/search') {
      return send(200, {
        source: 'knowledge',
        state: 'ready',
        count: 1,
        results: [
          {
            conversationId: TALKER_MD5,
            conversation: 'mmo9cq8025-8R_AChlaH0eD-KhWwuk@weclaw',
            sender: 'DeepSeek',
            timestamp: 1786509699000,
            time: '2026-08-12T04:41:39.000Z',
            kind: 'text',
            snippet: '命中片段',
            score: 1,
          },
        ],
      })
    }
    if (url.pathname === '/api/v1/resolve') {
      return send(200, { m_nsUsrName: 'mmo9cq8025-8R_AChlaH0eD-KhWwuk@weclaw', m_nsNickName: 'DeepSeek', md5: TALKER_MD5, type: 'user' })
    }
    return send(404, { error: '端点不存在' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    setMessages: (next: FakeMsg[]) => {
      messages = next
    },
  }
}

const BASE = 1_767_225_600 // 2026-01-01 前后

const svc = await (async () => {
  const fake = await startFakeWesaw([])
  process.env.ARECO_WESAW_API = `http://127.0.0.1:${fake.port}/api/v1`
  process.env.ARECO_WESAW_WEIXIN_TALKERS = TALKER_MD5
  const mod = await import('./weixin-sessions')
  return { fake, mod }
})()

// 假服务器不关，进程不会退出
after(async () => {
  await svc.fake.close()
})

test('首载：取最近一页，游标落成毫秒时间戳，isSender 映射成 user/assistant', async () => {
  const { fake, mod } = svc
  fake.setMessages(Array.from({ length: 120 }, (_, i) => msg(i, BASE + 86_400 * 3)))
  const page = await mod.readWeixinTranscript(TALKER_MD5, { limit: 80 })
  assert.equal(page.exists, true)
  assert.equal(page.messages.length, 80)
  // 尾页＝最新 80 条
  assert.equal(page.messages[0].id, `${BASE + 86_400 * 3}:40`)
  assert.equal(page.messages[79].id, `${BASE + 86_400 * 3}:119`)
  assert.equal(page.messages[0].role, 'user') // i=40 偶数＝我方
  assert.equal(page.messages[1].role, 'assistant') // i=41 奇数＝对方
  // 游标＝最新一条的 epoch 毫秒
  assert.equal(page.cursor, (BASE + 86_400 * 3 + 119) * 1000)
  assert.equal(page.start, (BASE + 86_400 * 3 + 40) * 1000)
  assert.equal(page.hasMore, true)
})

test('增量：cursor 为毫秒时间戳时只回该时刻起的消息', async () => {
  const { fake, mod } = svc
  fake.setMessages(Array.from({ length: 10 }, (_, i) => msg(i, BASE)))
  const cursor = (BASE + 5) * 1000
  const page = await mod.readWeixinTranscript(TALKER_MD5, { cursor })
  assert.equal(page.exists, true)
  assert.equal(page.messages.length, 5) // 边界时刻含在内
  assert.equal(page.messages[0].id, `${BASE}:5`)
  assert.equal(page.cursor, (BASE + 9) * 1000)
})

test('更早一页：before 取更早消息，凑满一页且标出还有更早的', async () => {
  const { fake, mod } = svc
  fake.setMessages(Array.from({ length: 200 }, (_, i) => msg(i, BASE + 86_400 * 5)))
  const first = await mod.readWeixinTranscript(TALKER_MD5, { limit: 80 })
  const older = await mod.readWeixinTranscript(TALKER_MD5, { before: first.start ?? 0, limit: 80 })
  assert.equal(older.exists, true)
  assert.equal(older.messages.length, 80)
  // 更早一页全在首载之前，且紧挨着（不重不漏）
  const olderLast = Number(older.messages[79].id.split(':')[1])
  const olderFirst = Number(older.messages[0].id.split(':')[1])
  const firstFirst = Number(first.messages[0].id.split(':')[1])
  assert.ok(olderLast < firstFirst)
  assert.equal(olderFirst, olderLast - 79)
  assert.equal(older.hasMore, true)
})

test('更早一页：翻到会话开头时收尾，hasMore 转 false', async () => {
  const { fake, mod } = svc
  fake.setMessages(Array.from({ length: 120 }, (_, i) => msg(i, BASE + 86_400 * 7)))
  const first = await mod.readWeixinTranscript(TALKER_MD5, { limit: 80 })
  const older = await mod.readWeixinTranscript(TALKER_MD5, { before: first.start ?? 0, limit: 80 })
  assert.equal(older.messages.length, 40) // 开头剩下的全在这一页
  assert.equal(older.messages[0].id, `${BASE + 86_400 * 7}:0`)
  assert.equal(older.hasMore, false)
})

test('命中窗口：at 取命中时刻前后一段', async () => {
  const { fake, mod } = svc
  fake.setMessages(Array.from({ length: 100 }, (_, i) => msg(i, BASE)))
  const at = (BASE + 50) * 1000
  const page = await mod.readWeixinTranscript(TALKER_MD5, { at })
  assert.equal(page.exists, true)
  assert.ok(page.messages.length > 0)
  assert.equal(page.messages[0].id, `${BASE}:0`)
  assert.equal(page.messages[page.messages.length - 1].id, `${BASE}:99`)
})

test('未知会话：不在清单里直接 exists:false', async () => {
  const { mod } = svc
  const page = await mod.readWeixinTranscript('deadbeefdeadbeefdeadbeefdeadbeef', {})
  assert.equal(page.exists, false)
  assert.equal(page.messages.length, 0)
})

test('图片/文件消息：出占位，文件带原文件名', async () => {
  const { fake, mod } = svc
  fake.setMessages([
    msg(0, BASE, { type: '图片', content: '', isSender: false }),
    msg(1, BASE, { type: '文件', content: '', isSender: false, contentData: { title: '传票.pdf' } }),
  ])
  const page = await mod.readWeixinTranscript(TALKER_MD5, {})
  const texts = page.messages.map((m) => m.parts[0].kind === 'text' ? m.parts[0].text : '')
  assert.deepEqual(texts, ['[图片]', '[文件：传票.pdf]'])
})

test('会话清单：只列挂载的会话，末条消息时间落成毫秒', async () => {
  const { fake, mod } = svc
  fake.setMessages([msg(7, BASE)])
  const list = await mod.listWeixinSessions({})
  assert.equal(list.total, 1)
  assert.equal(list.sessions[0].id, TALKER_MD5)
  assert.equal(list.sessions[0].title, 'DeepSeek')
  assert.equal(list.sessions[0].endedAt, (BASE + 7) * 1000)
  assert.equal(list.sessions[0].messageCount, null)
})

test('搜索：走 weSaw 知识库索引，命中带毫秒时间戳', async () => {
  const { mod } = svc
  const hits = await mod.searchWeixinMessages('命中', { limit: 10 })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].sessionId, TALKER_MD5)
  assert.equal(hits[0].timestamp, 1786509699000)
  assert.equal(hits[0].snippet, '命中片段')
})
