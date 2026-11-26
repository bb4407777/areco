// 单会话对象：pty + @xterm/headless 影子终端 + produced/shadowProcessed 双计数器 + drain 内同步快照。
// 同一份字节流同时喂影子终端与浏览器，快照 offset 永远落在 chunk 边界（实现模式署名见仓根 NOTICE）。
import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import type { IPty } from 'node-pty'
import { spawn as ptySpawn } from 'node-pty'
import { Terminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import type { ExitReason, SessionStatus, SessionSummary } from '../../../shared/protocol'
import { terminalInputStartsTask, screenHasPendingChoice, type TrafficState } from '../../../shared/traffic'
import type { SpawnSpec } from './templates'
import { promptLabel } from './history'
import { isNameWorthy } from './session-namer'
import { prepareSubmitAck, submitAckSeen, type SubmitAck } from './submit-ack'
import { createLogger } from '../logger'

const log = createLogger('session')

const SHADOW_SCROLLBACK = 5000
const SERIALIZE_SCROLLBACK = 1000
const LAST_LINE_THROTTLE_MS = 1000
const STOP_GRACE_MS = 5000
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30

/**
 * 按 stdin 行切任务的 stand 适配器 harness：一条任务必须是「一行」，多行正文会被切碎成
 * 多次独立派发（2026-08-10 hy3 长输入被切成 3 段实证）。sendline 对这类 harness 把内部
 * 换行压成「；」——与房间注入的「多行→单行」口径一致。
 */
const LINE_DISPATCH_HARNESSES = new Set(['workbuddy-stand', 'openclaw'])

/**
 * 输入框提示符：'>'（claude/codex 系）、'❯'、'›'（mcode TUI，U+203A）。
 * 认不出提示符 = 认不出输入框 = 提交逻辑退化成盲按回车，5 分钟能补按几十次，
 * 把用户正在打的字抢先发出去（2026-11-10 mcode 实测：服务日志「补按 47 次」）。
 */
const INPUT_PROMPT_RE = /^\s*[>❯›](\s|$)/
const INPUT_PROMPT_STRIP_RE = /^\s*[>❯›]\s?/
/**
 * 边框式输入框（pi 的口径）：没有提示符，靠整行横线收口——底边是一条满宽横线，
 * 顶边也是一条（pi 忙时画成「── ⠇ Working ─────」），底边下面紧跟 cwd／上下文占比／模型状态三行。
 * 只认提示符的旧逻辑在 pi 会话里永远认不出框（日志「框认不出 harness=-」「输入框未画出」），
 * 提交复看全程退化成盲按：字挂在框里发不出去、首条消息被启动重绘吞掉也发现不了（2026-11-26 实锤）。
 */
const BORDER_LINE_RE = /^[─━═]{4,}$/
/** 边框带标签：↑/↓ N more（正文过长卷动）、「⠇ Working」（顶边状态） */
const BORDER_LABEL_RE = /^[─━═]{2,}\s*\S[─━═]{0,2}\s+\S.*[─━═]{4,}$/
/** 边框式框的旁证：底边之下那条状态行（「0.0%/300k (auto)  (wb2api) deepseek-v4.1-flash • medium」） */
const BORDER_FOOTER_RE = /\d+%\/\d+k/
/** pi 运行中把「已受理、等这轮跑完再插队」的正文画在框里：「Steering: 正文」+「↳ Option+Up to edit …」 */
const BORDER_STEERING_RE = /(^|\n)\s*Steering:\s/

export interface SessionSnapshot {
  epoch: number
  data: string
  offset: number
  cols: number
  rows: number
  savedAt: number
}

export interface SessionInit {
  id: string
  name: string
  /** true = 名称是自动占位，首条 sendline 用第一句话替换 */
  autoNamed?: boolean
  templateId: string
  command: string
  args: string[]
  cwd: string
  color: string
  claudeSessionId: string | null
  claudeHome?: string | null
  /** claude 布局 transcript 的 projects 根（模板声明/自动探测解析结果；null = 无对话视图） */
  transcriptDir?: string | null
  /** 模板声明的 harness（claude/kimi/openclaw/…）：MIN_BOOT 分档等按它判，别再猜 command basename */
  harness?: string | null
  /** 项目归属（room id）：项目内 spawn 的专属会话；缺省/null = 游离会话 */
  roomId?: string | null
  /** hermes-bridge harness 的模型覆盖（模板 model 字段；'provider/model' 可连 provider 一起给） */
  bridgeModel?: string | null
  createdAt?: number
}

/**
 * 事件：
 *  - 'output' (data, offset, epoch)：pty 原始输出（offset = 块末尾累计位置）
 *  - 'update'：summary 字段变化（状态/lastLine/…）
 *  - 'exit'：进程退出（update 之外单发，供落盘快照）
 */
export class Session extends EventEmitter {
  readonly id: string
  name: string
  autoNamed: boolean
  readonly templateId: string
  readonly command: string
  readonly args: string[]
  cwd: string
  readonly color: string
  claudeSessionId: string | null
  // 可回填：claude 包装器无 id 的存量会话，原生恢复重启时按定位文件转正（见 manager.restart）
  claudeHome: string | null
  /** claude 布局 transcript 的 projects 根（spawn 时从模板解析并钉死） */
  transcriptDir: string | null
  /** 模板声明的 harness（spawn/restore 时钉死；null = 模板未声明，回落 command basename 猜测） */
  readonly harness: string | null
  agentSessionId: string | null
  agentBindingHash: string | null
  readonly createdAt: number

  status: SessionStatus = 'exited'
  pid: number | null = null
  epoch = 0
  startedAt: number | null = null
  exitedAt: number | null = null
  exitCode: number | null = null
  exitReason: ExitReason = null
  trafficState: TrafficState = 'exited'
  trafficUpdatedAt = Date.now()
  /** 本次 working 是终端键入（裸回车/粘贴）触发的：transcript 若无动静，监视器隔 2s 按尾部重算兜底 */
  workingFromInput = false
  lastLine = ''
  /** 提交回车复看的世代号：新一轮 sendline 或会话退出即作废上一轮的复看 */
  private enterGen = 0
  /** 提交回执基线：写正文前取，之后只认这之后新落的 user 消息（见 submit-ack.ts） */
  private submitAck: SubmitAck | null = null
  /** 上次按可靠通道重投的时刻：框空而转写无记录时用它压住连环重投 */
  private lastRedeliveryAt = 0
  /** 键盘直输回车复看的世代号：再按一次回车即作废上一轮（见 guardTypedSubmit） */
  private rawEnterGen = 0
  /** 终端直输最近键入的文字（剥掉 ESC 序列）：回车后核对是否还挂在输入框 */
  private typedInput = ''
  cols = DEFAULT_COLS
  rows = DEFAULT_ROWS
  promptCount = 0
  /** 首条 prompt 已落地命名过：之后 sendline 不再动名，演化交给 session-namer */
  firstPromptNamed = false
  totalOutputChars = 0
  /** 最近一次 pty 输出时间（无 transcript 的通用会话红绿灯兜底用：干活必有输出，静默即闲） */
  lastOutputAt = 0
  archived = false
  /** 钉选为「总台」：房间加成员列表置顶，改名不影响（命名演化可能改掉「总台」前缀） */
  pinned = false
  /** 项目归属（room id）：项目内 spawn 的专属会话随项目级联删除；null = 游离会话 */
  roomId: string | null
  /** hermes-bridge 会话的模型覆盖（模板 model 字段透传；非 bridge 会话恒 null） */
  readonly bridgeModel: string | null

  /** 本进程生命周期内是否有过活的影子终端（restored 会话没有，attach 走落盘快照） */
  hasLiveShadow = false

  protected pty: IPty | null = null
  protected shadow: Terminal | null = null
  protected serializer: SerializeAddon | null = null
  protected produced = 0
  protected shadowProcessed = 0
  protected killedBy: 'stop' | 'kill' | null = null
  protected stopTimer: NodeJS.Timeout | null = null
  protected lastLineTimer: NodeJS.Timeout | null = null
  protected disposed = false

  constructor(init: SessionInit) {
    super()
    this.id = init.id
    this.name = init.name
    this.autoNamed = init.autoNamed ?? false
    this.templateId = init.templateId
    this.command = init.command
    this.args = init.args
    this.cwd = init.cwd
    this.color = init.color
    this.claudeSessionId = init.claudeSessionId
    this.claudeHome = init.claudeHome ?? null
    this.transcriptDir = init.transcriptDir ?? null
    this.harness = init.harness ?? null
    this.agentSessionId = null
    this.agentBindingHash = null
    this.roomId = init.roomId ?? null
    this.bridgeModel = init.bridgeModel ?? null
    this.createdAt = init.createdAt ?? Date.now()
  }

  /** 启动（或 restart 后再启动）。调用前必须处于非运行态。 */
  spawnProcess(spec: SpawnSpec) {
    if (this.pty) throw new Error(`会话 ${this.id} 已在运行`)
    this.epoch += 1
    this.produced = 0
    this.shadowProcessed = 0
    this.killedBy = null
    this.exitCode = null
    this.exitReason = null
    this.exitedAt = null
    this.setTrafficState('idle')
    this.cwd = spec.cwd
    this.rebuildShadow()

    this.status = 'spawning'
    try {
      this.pty = ptySpawn(spec.file, spec.args, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: spec.cwd,
        env: spec.env as { [key: string]: string },
      })
    } catch (err) {
      this.status = 'error'
      this.exitReason = 'crash'
      this.exitedAt = Date.now()
      this.setTrafficState('exited')
      this.emitUpdate()
      throw err
    }

    this.pid = this.pty.pid
    this.startedAt = Date.now()
    this.status = 'running'

    const currentEpoch = this.epoch
    this.pty.onData((data) => {
      if (this.epoch !== currentEpoch) return
      this.produced += data.length
      this.totalOutputChars += data.length
      this.lastOutputAt = Date.now()
      this.emit('output', data, this.produced, currentEpoch)
      this.shadow?.write(data, () => {
        if (this.epoch === currentEpoch) this.shadowProcessed += data.length
      })
      this.scheduleLastLine()
    })
    this.pty.onExit(({ exitCode }) => {
      if (this.epoch !== currentEpoch) return
      this.handleExit(exitCode)
    })

    log.info(`spawn ${this.name}（${this.id.slice(0, 8)}）pid=${this.pid} cwd=${spec.cwd} epoch=${this.epoch}`)
    this.emitUpdate()
  }

  protected rebuildShadow() {
    this.shadow?.dispose()
    this.shadow = new Terminal({
      cols: this.cols,
      rows: this.rows,
      scrollback: SHADOW_SCROLLBACK,
      allowProposedApi: true,
    })
    this.serializer = new SerializeAddon()
    this.shadow.loadAddon(this.serializer)
    this.hasLiveShadow = true
  }

  /**
   * drain 后同步序列化：write('', cb) 的 cb 触发时，影子终端已消化到 shadowProcessed，
   * 且回调内同步取值+序列化期间不会有新块插入（JS 单线程），快照精确覆盖到 offset。
   */
  snapshot(): Promise<SessionSnapshot> {
    return new Promise((resolve, reject) => {
      if (!this.shadow || !this.serializer) {
        reject(new Error('无活动影子终端'))
        return
      }
      const shadow = this.shadow
      const epoch = this.epoch
      shadow.write('', () => {
        try {
          resolve({
            epoch,
            offset: this.shadowProcessed,
            data: this.serializer!.serialize({ scrollback: SERIALIZE_SCROLLBACK }),
            cols: this.cols,
            rows: this.rows,
            savedAt: Date.now(),
          })
        } catch (err) {
          reject(err as Error)
        }
      })
    })
  }

  resize(cols: number, rows: number) {
    const c = Math.max(2, Math.min(500, Math.floor(cols)))
    const r = Math.max(2, Math.min(200, Math.floor(rows)))
    if (c === this.cols && r === this.rows) return
    this.cols = c
    this.rows = r
    try {
      this.pty?.resize(c, r)
    } catch {
      /* pty 可能刚退出 */
    }
    this.shadow?.resize(c, r)
  }

  write(data: string, opts?: { markWorking?: boolean }) {
    if (this.status !== 'running' && this.status !== 'spawning') {
      throw new Error('会话未在运行')
    }
    if (opts?.markWorking !== false && terminalInputStartsTask(data) && this.trafficState !== 'working') {
      this.setTrafficState('working')
      this.workingFromInput = true
    }
    // 拆帧防粘贴误判：「文本+回车同帧到达」时 kimi/codebuddy 等 TUI 按粘贴处理，
    // 回车被当换行插入而非提交（手机端 IME 上屏后立刻点发送，两条 WS 消息极易并入
    // 同一 TCP 帧，用户表现为"字被吞/发送没反应"，2026-07-20 协议级复现）。
    // 与 sendline 同口径：尾回车延迟 300ms 单独写，模拟真实键入。单独一个 '\r' 不拆。
    if (data.length > 1 && data.endsWith('\r')) {
      this.noteTypedInput(data.slice(0, -1))
      const line = this.typedInput.replace(/\s+/g, ' ').trim()
      const snippet = this.takeTypedSnippet()
      log.info(`[typed] 同帧回车 ${this.id.slice(0, 8)} 正文 ${data.length - 1} 字，尾字「${snippet}」`)
      this.pty?.write(data.slice(0, -1))
      setTimeout(() => {
        try {
          if (this.isRunning) {
            this.pty?.write('\r')
            this.guardTypedSubmit(snippet, line)
          }
        } catch {
          /* 会话可能已退出 */
        }
      }, 300)
      return
    }
    // 键盘直输的回车同样要复看：TUI 会把「紧跟文字的回车」当粘贴的换行吞掉，
    // 字停在输入框、屏幕上看得见却发不出去（2026-11-14 报障）。sendline 有
    // submitUntilAccepted 兜底，这条直输路径此前一次都没兜。
    if (data === '\r') {
      const line = this.typedInput.replace(/\s+/g, ' ').trim()
      const snippet = this.takeTypedSnippet()
      // 现场取证（一次回车一行）：回车有没有到、输入框认不认得出、尾字在不在框里。
      // 下次再有人报「卡住」，看这一行就能定位是没到、认不出框、还是框里确实挂着没提交。
      const box = this.inputBoxText()
      const flatBox = box === null ? null : box.replace(/\s+/g, '')
      const state = box === null ? '认不出' : flatBox!.includes(snippet.replace(/\s+/g, '')) ? '含尾字' : '空/异'
      log.info(
        `[typed] 回车 ${this.id.slice(0, 8)} 尾字「${snippet}」框${state} harness=${this.harness ?? '-'}`,
      )
      this.pty?.write(data)
      this.guardTypedSubmit(snippet, line)
      return
    }
    this.noteTypedInput(data)
    this.pty?.write(data)
  }

  /**
   * TUI 是否要了括号粘贴（ESC[?2004h）。它自己会发这个开关，影子终端如实记下——
   * 这是 TUI 亲口说的「我支持粘贴边界」，不用猜。
   */
  private bracketedPaste(): boolean {
    return !!this.shadow?.modes.bracketedPasteMode
  }

  /**
   * 正文按括号粘贴送出去：ESC[200~ 正文 ESC[201~。
   *
   * 不包边界时，codebuddy/kimi 的 InputParser 把「一整段字符 + 紧随的回车」当成一次粘贴合帧，
   * 回车落在粘贴里就只是换行——字整段停在输入框、屏幕看得见却发不出去，之后再按一下才提交
   * （2026-11-16 手机端截图实锤：框里挂着「好」，回车没落地）。真实终端粘贴也是这么包的：
   * 有了 201~ 这个边界，后面的 \r 就是明确的击键，不再是粘贴内容的一部分。
   */
  private wrapPaste(body: string): string {
    if (!body || !this.bracketedPaste()) return body
    if (body.includes('\x1b[200~') || body.includes('\x1b[201~')) return body
    return `\x1b[200~${body}\x1b[201~`
  }

  /** 记下终端直输的文字（剥掉 ESC 序列/控制字符），回车时取尾字核对是否还挂在输入框 */
  private noteTypedInput(data: string) {
    // eslint-disable-next-line no-control-regex
    const text = data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, '')
    if (!text) return
    this.typedInput = (this.typedInput + text).slice(-200)
  }

  /** 取刚敲的尾字（回车提交前的最后一段文字），取完即清，避免下一轮误判 */
  private takeTypedSnippet(): string {
    const tail = this.typedInput.replace(/\s+/g, ' ').trim().slice(-8)
    this.typedInput = ''
    return tail
  }

  sendline(text: string, opts?: { autoName?: boolean }) {
    // 先校验运行态再置 working（与 write() 同顺序）：已退出会话走到这里会抛错，
    // 若先置状态会留下持久化的假 working，无任何路径复位
    if (this.status !== 'running' && this.status !== 'spawning') {
      throw new Error('会话未在运行')
    }
    // 发送这一刻 agent 是否已经在跑一轮：codebuddy 自 v2.111 起「运行中 Enter＝实时 steer」，
    // 不必等这轮结束；只有旧版才吞回车。据此决定「即时提交」还是「等 pty 安静再补回车」。
    const busyAtSend = this.trafficState === 'working'
    this.setTrafficState('working')
    this.workingFromInput = false // 明确提交任务：transcript 随即落盘，不做空转兜底重算
    // 走程序化提交通道了，键盘直输那条路的复看作废，免得两套补按抢同一个输入框
    this.rawEnterGen += 1
    this.typedInput = ''
    // 尾部 CR/LF 一律剥掉，回车由本方法统一补一个：否则文本带尾回车时 write() 的尾回车
    // 拆分分支（见下）会再补一个，两个 \r 前后脚到达——codex 表现为"要按两次 enter"，
    // 或两回车并帧被 TUI 当粘贴、后一个沦为换行（2026-07-23 维护者报障 #1/#2 同源）。
    let body = text.replace(/[\r\n]+$/, '')
    // 行派发 stand 适配器（codebuddy-stand/qclaw-stand）按 stdin 行切任务：内部换行会切成
    // 多次独立派发（2026-08-10 hy3 长输入切成 3 段实证）。压成「；」保持「一条 sendline =
    // 一条任务」；官方 TUI（claude/workbuddy 等）自带多行编辑器，不动。
    if (body && LINE_DISPATCH_HARNESSES.has(this.harness ?? '')) {
      body = body.replace(/\s*\r?\n\s*/g, '；')
    }
    // 写正文这一刻输入框是否已经画出来：没画出来（恢复会话重放首屏/启动画面）时正文会被
    // TUI 丢掉，后面要凭这个标记补写一次——必须在这里取，不能等几秒后再判。
    // 连输入框正文一起留快照：空框时 TUI 会显示占位提示语（mcode 的「Ask Mcode to do anything」），
    // 提交后框又变回同一句占位语——「框内容 == 写入前」= 我们的字没落地 / 已提交，
    // 不能当成「有内容却认不出尾字」反复盲按回车（会把用户正在打的字也发出去，2026-11-10 实测）。
    const boxBefore = this.inputBoxText()
    const boxAtWrite = boxBefore !== null
    // 写正文之前先取转写基线：agent 提交那一刻会在自己的转写里落一条 user 消息，
    // 那是「字到底进去了没有」的唯一确凿证据，屏幕只是渲染结果（见 submit-ack.ts）
    this.submitAck = body ? prepareSubmitAck(this, body) : null
    // 正文走括号粘贴（TUI 支持时）：边界一收，回车才是击键，不被合帧成换行
    const pasted = !!body && this.bracketedPaste()
    // markWorking:false —— working 态本方法已显式置好，且 body 已无尾回车不触发 write 拆分
    if (body) this.write(pasted ? this.wrapPaste(body) : body, { markWorking: false })
    // write(body) 会把正文记进直输缓冲；程序化通道的提交由 submitUntilAccepted 管，这里清掉，
    // 免得下一轮用户敲回车时把这条正文的尾字当成「自己刚敲的」
    this.typedInput = ''
    this.emitSubmitState(busyAtSend ? 'queued' : 'pending')
    this.writeEnterWhenSettled(body, boxAtWrite, boxBefore, busyAtSend, pasted)
    this.promptCount += 1
    if (!this.agentSessionId) this.setAgentBindingPrompt(text)
    // 占位名会话：第一句话即会话名（与历史对话标题同口径）。程序化注入（交接档案提示等）传 autoName:false 跳过。
    // 只在首条「有意义」prompt 命名（好/ok/继续 等确认词不够格，占位名等下一条）；autoNamed 保持 true——
    // 之后由 session-namer 跟随 agent 原生标题/最新 prompt 演化，用户手动 rename 才把 autoNamed 转 false 永久锁定
    if (this.autoNamed && !this.firstPromptNamed && opts?.autoName !== false) {
      const label = promptLabel(text)
      if (label && isNameWorthy(label)) {
        this.firstPromptNamed = true
        this.name = label
        this.emitUpdate()
      }
    }
    this.emitUpdate()
  }

  /** 提交状态广播：前端据此挂横幅（重试中／已排队／已受理／未送达），不再靠人盯着框猜 */
  private emitSubmitState(state: 'pending' | 'queued' | 'ok' | 'failed', attempts = 0, elapsedMs = 0) {
    this.emit('submit-state', {
      type: 'submit-state',
      sessionId: this.id,
      state,
      attempts,
      elapsedMs,
    })
  }

  /**
   * 文本写完后补一个提交回车。旧实现固定延迟 300ms——pty 忙/TUI 重绘慢时 \r 与残余文本并帧，
   * 被 kimi/codebuddy 等按粘贴处理、回车沦为换行（2026-07-23 报障 #2「enter 变换行」）。
   * 改为等 pty 输出安静一小段（TUI 已消化完文本、光标停稳）再补回车，使其作为独立击键被判为提交。
   * ENTER_QUIET_MS 远小于 onceQuiet 的首屏 1200ms：只需跨过 TUI 的粘贴合帧窗口（实测数十 ms）。
   * ENTER_MAX_WAIT_MS 兜底：持续输出的会话不会让回车无限拖着不发。
   */
  private writeEnterWhenSettled(
    body = '',
    boxAtWrite = true,
    boxBefore: string | null = null,
    busy = false,
    pasted = false,
  ) {
    const snippet = body.replace(/\s+/g, ' ').trim().slice(-8)
    // 长 prompt（带附件的长路径等）TUI 逐字回显要好几秒，固定 2s 上限会在还在"粘贴"时
    // 就把回车塞进去、被判成换行（2026-11-08 报障的形态）。上限随长度放宽到 8s。
    const maxWait = Math.min(8000, Session.ENTER_MAX_WAIT_MS + body.length * 10)
    const startedTs = Date.now()
    // 运行中提交（steer）：agent 一直在输出，pty 永远等不到「安静」，等下去只会把字挂在
    // 输入框里（旧版吞回车时代的对策）。写完隔一小段就让回车作为独立击键落地，
    // codebuddy ≥2.111 会把它当实时 steer 插进当前轮。
    if (busy) {
      setTimeout(() => {
        if (!this.isRunning) {
          log.warn(`[submit] steer 注入时会话已退出（尾字「${snippet}」）`)
          return
        }
        this.submitUntilAccepted(snippet, body, !boxAtWrite, boxBefore, true, pasted)
      }, Session.ENTER_STEER_DELAY_MS)
      return
    }
    const tryFire = () => {
      // 会话正瞬断/重启时不能把回车丢掉：字已经写进 PTY，丢掉就永远挂在输入框里
      // （2026-11-14 手机端实锤：恢复后注入只写进正文，回车一次没按，日志里连复看记录都没有）
      if (!this.isRunning) {
        if (Date.now() - startedTs < maxWait + 10_000) {
          setTimeout(tryFire, Session.ENTER_QUIET_MS)
        } else {
          log.warn(`[submit] 会话未在运行，补回车放弃（尾字「${snippet}」）`)
        }
        return
      }
      const quietFor = Date.now() - this.lastOutputAt
      const waited = Date.now() - startedTs
      // 除了"输出安静"，还要看见刚写的尾字已进输入框（文本真的落地了）再按回车。
      // 括号粘贴已把整段一次交出去，边界之后的渲染只是回声，不再拿尾字当准入门槛。
      // 等满兜底上限也不再盲目按：交给 submitUntilAccepted 看输入框决定——恢复会话首屏
      // 还没画完时按下去只会变成换行（2026-11-09 报障，见该方法注释）。
      const accepted = pasted || snippet.length < 2 || this.inputBoxHasTail(snippet)
      if ((quietFor >= Session.ENTER_QUIET_MS && accepted) || waited >= maxWait) {
        this.submitUntilAccepted(snippet, body, !boxAtWrite, boxBefore, false, pasted)
        return
      }
      setTimeout(tryFire, Session.ENTER_QUIET_MS)
    }
    setTimeout(tryFire, Session.ENTER_QUIET_MS)
  }

  /**
   * 提交到底（2026-11-08 实测复现：codebuddy TUI 会吞掉紧跟文本的第一下回车——文本停在
   * 输入框里不动，隔一两秒再按一下才真提交；恢复会话时首屏慢、第一下更容易被吞）。
   *
   * 另外 agent 正在干活时 TUI 根本不收回车（文本先挂着，等这一轮结束才可能提交），
   * 30s 的复看窗口会在「还在跑长任务」时提前放弃、留一条挂在输入框里的消息（2026-11-08
   * 「用户确认是否在线」实锤，用户手动补了回车）。所以窗口放宽到 5 分钟、间隔逐步放慢；
   * 每次按键前都要求输入框里仍是刚写入的尾字，已提交（框里没了）立刻收手。
   */
  private submitUntilAccepted(
    snippet: string,
    body = '',
    boxAbsentAtWrite = false,
    boxBefore: string | null = null,
    busy = false,
    pasted = false,
  ) {
    const gen = ++this.enterGen
    const startedTs = Date.now()
    log.info(
      `[submit] 复看开始（${body.length} 字，尾字「${snippet}」，输入框${boxBefore === null ? '未画出' : '已画出'}）`,
    )
    // 运行中走 steer：回车下得去就算送达，不需要 5 分钟长跑；窗口留 1 分钟够复看一轮。
    const deadline = startedTs + (busy ? 60_000 : 300_000)
    let seenInBox = false
    // 尾字第一次被看见在输入框里的时刻：用来判「一直挂着没被受理」
    let seenSince = 0
    let attempt = 0
    let rewrites = 0
    let lastPressAt = 0
    let lastRewriteAt = 0
    // 写入前的输入框正文（去空白）：空框占位语与「我们的字没落地」都表现为
    // 「框内容 == 写入前」，据此把占位符框当空框处理
    const flatBefore = boxBefore === null ? null : boxBefore.replace(/\s+/g, '')
    /**
     * 补回车。默认要求 pty 已安静一小段再按：TUI 还在重绘（恢复会话重放首屏）时，
     * 回车会跟残帧并成一次粘贴、沦为换行——这正是「按住回车只出换行、命令发不出去」的形态
     * （2026-11-09 报障）。force 只给「认不出输入框」的盲按兜底用。
     * busy（运行中 steer）不设安静门槛：这轮一直在输出，等安静等于永远不按。
     * stale：尾字在框里滞留超时——长任务刷屏的会话永远等不到安静窗，旧逻辑在这里一次都
     * 不按，字就永远挂在输入框（2026-11-11 日志「补按 0 次；输入框一直挂着该文本」）。
     */
    const press = (force = false) => {
      // 两下回车至少隔这么久：早期轮询已缩到 150ms 一拍，没这道闸会把 \r 连珠炮打进去
      if (!force && Date.now() - lastPressAt < Session.ENTER_PRESS_GAP_MS) return
      const stale = seenSince > 0 && Date.now() - seenSince >= Session.SUBMIT_FORCE_AFTER_MS
      if (!force && !busy && !stale && Date.now() - this.lastOutputAt < Session.SUBMIT_QUIET_MS) return
      attempt++
      lastPressAt = Date.now()
      try {
        this.pty?.write('\r')
      } catch {
        /* 会话可能已退出 */
      }
    }
    const rewrite = () => {
      rewrites++
      lastRewriteAt = Date.now()
      try {
        this.pty?.write(pasted ? this.wrapPaste(body) : body)
      } catch {
        /* 会话可能已退出 */
      }
    }
    // 尾字太短判不出输入框：维持老做法，直接补一下回车（权限框的 continue / 裸回车场景）
    if (snippet.length < 2) {
      press()
      return
    }
    const tick = () => {
      if (!this.isRunning || gen !== this.enterGen) {
        // 旧实现静默 return：字挂在框里、日志一个字都没有，事后无从查（2026-11-14 手机端实锤）。
        // 复看被中止只可能是会话退出或被新一轮提交接管，两种都该留痕。
        log.info(`[submit] 复看中止（${this.isRunning ? '被新一轮提交接管' : '会话退出'}，尾字「${snippet}」）`)
        return
      }
      const box = this.inputBoxText()
      let flatBox = box === null ? null : box.replace(/\s+/g, '')
      const flatSnippet = snippet.replace(/\s+/g, '')
      // pi 的框里出现「Steering: 正文」＝这句已被受理、等这一轮跑完插入：不是「挂在框里没提交」，
      // 再补按只会往空编辑器塞回车，最后还误报未送达（2026-11-26 实测：回车 1 秒内就变 Steering）。
      if (this.steeringAccepted(box, snippet)) {
        log.info(`[submit] 已受理（steer 待插队，${Date.now() - startedTs}ms，尾字「${snippet}」）`)
        this.emitSubmitState('ok', attempt, Date.now() - startedTs)
        return
      }
      // 转写里出现这条消息＝agent 真的收下了。以它为准立刻收工，不再往下看屏幕：
      // 屏幕只是渲染，长文回显慢、框认错都会误判（2026-11-16，见 submit-ack.ts）。
      if (this.submitAck && submitAckSeen(this.submitAck)) {
        log.info(
          `[submit] 转写已确认（${Date.now() - startedTs}ms，补按 ${attempt} 次，尾字「${snippet}」）`,
        )
        this.emitSubmitState('ok', attempt, Date.now() - startedTs)
        return
      }
      // 占位符空框：TUI 空输入框显示提示语（mcode 的「Ask Mcode to do anything」），
      // 框非空但内容与写入前一致 = 我们的字没落地（回车提交后框也回到同一句占位语）。
      // 不当空框处理就会掉进下面「有内容却认不出尾字」分支，每秒盲按回车——
      // 用户在终端里正在打的字会被这些回车抢先发出去（2026-11-10 mcode 实测报障）。
      if (flatBox !== null && !seenInBox && flatBefore !== null && flatBox === flatBefore) flatBox = ''
      if (flatBox !== null && flatBox.includes(flatSnippet)) {
        // 尾字还在输入框里＝没提交（第一下回车被 TUI 吞了/还在粘贴合帧），再按
        if (!seenInBox) {
          seenInBox = true
          seenSince = Date.now()
        }
        press()
      } else if (seenInBox) {
        log.info(`[submit] 已提交（补按 ${attempt} 次，${Date.now() - startedTs}ms）`)
        this.emitSubmitState('ok', attempt, Date.now() - startedTs)
        return
      } else if (flatBox === null) {
        // 输入框还没画出来：绝不按回车（按下去就是换行，2026-11-09 报障）。
        // 非 TUI harness 认不出输入框的，过了等待窗才慢慢盲按兜底。
        if (Date.now() - startedTs > Session.ENTER_BOX_WAIT_MS && Date.now() - lastPressAt > 5000) press(true)
      } else if (flatBox === '') {
        // 框是空的：写在启动画面里的正文被 TUI 丢掉了，重写一次；正常已提交的不要重发
        if (
          boxAbsentAtWrite &&
          !seenInBox &&
          rewrites < 5 &&
          Date.now() - startedTs >= 2500 &&
          Date.now() - lastRewriteAt > 3000
        ) {
          // 正文从没在框里出现过、框又空着——只可能是启动画面把它丢了；补写不算重发
          log.info(`[submit] 正文未落地，重写第 ${rewrites + 1} 次（尾字「${snippet}」）`)
          rewrite()
        } else if (!boxAbsentAtWrite && Date.now() - startedTs >= 3000) {
          // 框空了不等于送达：能读转写时，只有转写里落了这一句才算收下。
          // 屏幕 3 秒就清空、转写 0 字节、agent 一个请求都没收到——2026-11-18「Cindy」会话
          // 正是这个形态（新拉起 10 秒就注入，CLI 还在加载插件，正文被启动重绘冲掉，
          // 旧写法看到框空就宣告 success，那条话就此消失）。
          if (this.submitAck && !busy && !submitAckSeen(this.submitAck)) {
            const quietFor = Date.now() - startedTs
            if (quietFor >= Session.SUBMIT_ACK_GRACE_MS && Date.now() - this.lastRedeliveryAt > Session.SUBMIT_REDELIVER_GAP_MS) {
              // 走可靠通道（括号粘贴 + 自带复看）重投：由新一代复看接管，本条收工
              this.lastRedeliveryAt = Date.now()
              log.warn(`[submit] 框空了但转写里没有这一句，按可靠通道重投（尾字「${snippet}」）`)
              try {
                this.sendline(body)
              } catch {
                /* 会话可能已退出 */
              }
              return
            }
            // 宽限期内：继续看，不宣告成功也不重投
          } else {
            log.info(`[submit] 已提交（补按 ${attempt} 次，${Date.now() - startedTs}ms）`)
            this.emitSubmitState('ok', attempt, Date.now() - startedTs)
            return
          }
        }
      } else {
        // 框里有内容但认不出尾字（折行/附件 chip/宽字符）：继续按，成功为止。
        // 2026-11-08 高律师令「每次回复都弄一个 5 分钟不断点的，反正成功为止」
        if (Date.now() - lastPressAt >= 1000) press()
      }
      if (Date.now() >= deadline) {
        log.warn(
          `[submit] 5 分钟仍未提交，放弃补按（补按 ${attempt} 次；重写 ${rewrites} 次；输入框${seenInBox ? '一直挂着该文本' : '从未见到该文本'}；尾字「${snippet}」）\n${this.screenTail(12).join('\n')}`,
        )
        this.emitSubmitState('failed', attempt, Date.now() - startedTs)
        return
      }
      // 前 10 秒看勤一点（吞回车多发生在开头），之后放慢到 3 秒一拍，别把终端刷爆
      // 前 3 秒密看（150ms 一拍）：正文回显一到位就按，用户不用盯着字停在框里等一秒；
      // 之后再放慢到 1 秒、3 秒，别把终端刷爆。按键节奏由 press() 的间隔闸管。
      const elapsed = Date.now() - startedTs
      setTimeout(tick, elapsed < 3000 ? Session.ENTER_POLL_MS : elapsed < 10_000 ? Session.ENTER_RETRY_MS : 3000)
    }
    setTimeout(tick, busy ? 0 : Session.ENTER_FIRST_TICK_MS)
  }

  /**
   * 键盘直输的回车复看（终端模式下用户自己敲的命令）。
   * 症状：命令字已经画在输入框里、屏幕看得见，就是发不出去——TUI 把紧随其后的回车当粘贴
   * 换行吞了，第一下回车只落成换行，之后再没人补按（sendline 有 submitUntilAccepted，
   * 直输这条路径此前没有任何兜底，2026-11-14 报障）。
   * 做法：按回车时记下刚敲的整行与尾字，随后看输入框——尾字还在框里 = 这下车没被受理，
   * 等 pty 安静再补按，直到框里内容变了/被清空；尾字根本没出现过就看转写：
   * 转写里有这一句 = 早就进去了，收手；转写里没有、框也空了 = 整行被 TUI 吞了，
   * 按可靠通道（sendline）重投一次，不让用户打的字凭空消失。
   * 只认得出 agent 输入框（`>`/`❯`/`›` 提示符）的会话才启动，裸 shell、vim、菜单类不碰。
   */
  private guardTypedSubmit(snippet: string, line = '', probeOverride?: SubmitAck | null) {
    if (snippet.length < 2) return
    if (!this.harness) return // 非 agent 会话（裸 shell 等）不猜
    // 能读转写的 harness 才有「这一句到底进去了没有」的判据；读不到就退回屏幕判断，绝不重投
    // （重投一条已经进了的消息，比让用户重打一遍更贵）
    const probe = probeOverride !== undefined ? probeOverride : line.length >= 2 ? prepareSubmitAck(this, line) : null
    const gen = ++this.rawEnterGen
    const flatSnippet = snippet.replace(/\s+/g, '')
    const flatLine = line.replace(/\s+/g, '')
    const startedTs = Date.now()
    let seenInBox = false
    let seenSince = 0
    let attempts = 0
    let recovered = false
    const schedule = () => {
      const elapsed = Date.now() - startedTs
      if (elapsed >= Session.TYPED_SUBMIT_WINDOW_MS) {
        log.warn(
          `[typed-submit] ${Math.round(Session.TYPED_SUBMIT_WINDOW_MS / 60_000)} 分钟仍未提交，放弃补按（补按 ${attempts} 次；尾字「${snippet}」）\n${this.screenTail(12).join('\n')}`,
        )
        return
      }
      // 前 10 秒看勤一点，之后放慢到 3 秒一拍（与 submitUntilAccepted 同节奏，别刷爆终端）
      setTimeout(tick, elapsed < 10_000 ? Session.TYPED_SUBMIT_RETRY_MS : 3000)
    }
    const tick = () => {
      if (!this.isRunning || gen !== this.rawEnterGen) {
        log.info(`[typed-submit] 复看中止（${this.isRunning ? '被新一轮提交接管' : '会话退出'}，尾字「${snippet}」）`)
        return
      }
      const box = this.inputBoxText()
      // 认不出输入框（界面已切走/切到对话框）：不猜，收手
      if (box === null) {
        // 旧写法静默收手：事后连「为什么没补按」都查不到（2026-11-14 手机端实锤）。界面认不出
        // 时可能正停在权限框/菜单上，回车会误触，所以只留痕不盲按。
        log.warn(`[typed-submit] 认不出输入框，停止复看（尾字「${snippet}」）\n${this.screenTail(6).join('\n')}`)
        return
      }
      const flatBox = box.replace(/\s+/g, '')
      // 转写里已有这一句＝回车确实被受理，屏幕怎么画都不再管（2026-11-16 起以转写为准）
      if (probe && submitAckSeen(probe)) {
        log.info(`[typed-submit] 已提交（转写已确认，补按 ${attempts} 次）`)
        return
      }
      if (this.steeringAccepted(box, snippet)) {
        // 已是 steer 待插队＝受理了（pi 把待插队的正文画在框里，容易被当成「还挂着」）
        log.info(`[typed-submit] 已提交（steer 待插队，补按 ${attempts} 次）`)
        return
      }
      if (flatBox.includes(flatSnippet)) {
        // 尾字还在框里＝这下车被吞了，补按（忙/刷屏时不等安静窗）
        if (!seenInBox) {
          seenInBox = true
          seenSince = Date.now()
        }
        const stale = Date.now() - seenSince >= Session.SUBMIT_FORCE_AFTER_MS
        if (
          (Date.now() - this.lastOutputAt >= Session.SUBMIT_QUIET_MS || stale) &&
          attempts < Session.TYPED_SUBMIT_MAX_PRESS
        ) {
          attempts++
          try {
            this.pty?.write('\r')
          } catch {
            return
          }
          log.info(`[typed-submit] 回车未受理，补按第 ${attempts} 次`)
        }
      } else if (seenInBox) {
        // 尾字从框里消失＝已提交，收手
        log.info(`[typed-submit] 已提交（补按 ${attempts} 次）`)
        return
      } else if (Date.now() - startedTs >= Session.TYPED_SUBMIT_FIRST_SEEN_MS) {
        // 尾字从没在框里出现过、框已经空了：两种可能——早就提交了，或 TUI 把这一行吞了。
        // 2026-11-18 00:07 实锤：按回车那一刻框里还有整行，两秒多后框空、转写里没有这句，
        // 用户看到的就是「字在输入栏里凭空消失」。有转写判据就以转写为准：转写里没有＝真的
        // 没进去，改走可靠通道重投一次（sendline 自带回执、括号粘贴、提交复看），
        // 不再像旧写法那样把整行留在黑洞里、只留一句「从未见到尾字」。
        if (probe && !recovered && !flatBox.includes(flatLine)) {
          recovered = true
          log.warn(
            `[typed-submit] 回车未被受理、转写里也没有这一句（${line.length} 字，补按 ${attempts} 次）→ 按可靠通道重投一次`,
          )
          try {
            this.sendline(line)
          } catch (err) {
            log.warn(`[typed-submit] 重投失败：${err instanceof Error ? err.message : String(err)}`)
          }
          return
        }
        // 没有转写判据：文字可能被 TUI 丢了或从未上屏，盲按只会往框里塞换行
        log.warn(`[typed-submit] 框里从未见到尾字「${snippet}」，停止复看`)
        return
      }
      schedule()
    }
    schedule()
  }

  /**
   * 输入框正文（提示符之后、底部分隔线之前的内容）；认不出输入框形态时返回 null。
   * 窗口取 16 行：TUI 底部还有分隔线、快捷键提示等，只取 6 行会够不着输入框。
   * 认不出提示符的 TUI（pi）走边框式兜底，见 borderedBoxText()。
   */
  private inputBoxText(): string | null {
    const tail = this.screenTail(16)
    let promptIdx = -1
    for (let i = 0; i < tail.length; i++) {
      if (INPUT_PROMPT_RE.test(tail[i] ?? '')) promptIdx = i
    }
    if (promptIdx < 0) return this.borderedBoxText()
    const out = [(tail[promptIdx] ?? '').replace(INPUT_PROMPT_STRIP_RE, '')]
    for (let i = promptIdx + 1; i < tail.length; i++) {
      const line = tail[i] ?? ''
      if (/^[─━═-]{4,}$/.test(line.trim())) break
      if (/shift\+Tab|bypass permissions|for agents/.test(line)) break
      out.push(line)
    }
    return out.join('\n')
  }

  /**
   * 框里出现「Steering: 正文」＝这句已经作为 steer 被受理（pi 运行中插队），只是还没轮到插入。
   * CodeBuddy ≥2.111 的实时 steer 同一形态：运行中回车下得去就算送达，不再等框清空。
   */
  private steeringAccepted(box: string | null, snippet: string): boolean {
    if (box === null || !BORDER_STEERING_RE.test(box)) return false
    // 只认「待插队的就是这一句」：别人的 steer 还挂在框里时，不能替本条宣告送达
    return box.replace(/\s+/g, '').includes(snippet.replace(/\s+/g, ''))
  }

  /**
   * 边框式输入框正文（pi 形态）：屏幕最下面那条满宽横线＝输入框底边，正文在它与上一条横线之间。
   * 三条旁证一起认，缺一条就返回 null（宁可不认，也不要把正文里的分隔线当输入框乱按回车）：
   * ① 底边是满宽横线；② 底边之下还有状态行且含「x%/yk」的上下文占比；③ 上一条横线在底边之上。
   */
  private borderedBoxText(): string | null {
    const tail = this.screenTail(24)
    const isBorder = (line: string) => {
      const t = line.trim()
      return BORDER_LINE_RE.test(t) || BORDER_LABEL_RE.test(t)
    }
    let bottom = -1
    for (let i = tail.length - 1; i >= 0; i--) {
      if (isBorder(tail[i] ?? '')) {
        bottom = i
        break
      }
    }
    if (bottom <= 0) return null
    const below = tail.slice(bottom + 1)
    if (!below.some((line) => BORDER_FOOTER_RE.test(line))) return null
    let top = -1
    for (let i = bottom - 1; i >= 0; i--) {
      if (isBorder(tail[i] ?? '')) {
        top = i
        break
      }
    }
    if (top < 0) return null
    return tail.slice(top + 1, bottom).join('\n')
  }

  /** 输入框里是否还留着刚写入的尾字；按去空白后比对，折行／CJK 宽字符切断也能认出来 */
  private inputBoxHasTail(snippet: string): boolean {
    const flat = snippet.replace(/\s+/g, '')
    const box = this.inputBoxText()
    if (box === null) return this.screenTail(6).join('\n').replace(/\s+/g, '').includes(flat)
    return box.replace(/\s+/g, '').includes(flat)
  }

  /** 演化改名（session-namer 专用）：未被手动 rename 锁定才生效；autoNamed 保持 true 可持续演化 */
  evolveName(label: string): boolean {
    if (!this.autoNamed) return false
    const name = label.trim()
    if (!name || name === this.name) return false
    this.name = name
    this.emitUpdate()
    return true
  }

  bindAgentSession(id: string) {
    if (!id || this.agentSessionId === id) return
    this.agentSessionId = id
    this.emitUpdate()
  }

  setAgentBindingPrompt(text: string) {
    if (this.agentSessionId || this.agentBindingHash || !text.trim()) return
    this.agentBindingHash = crypto.createHash('sha256').update(normalizeBindingText(text)).digest('hex')
    this.emitUpdate()
  }

  clearAgentBinding() {
    if (!this.agentSessionId && !this.agentBindingHash) return
    this.agentSessionId = null
    this.agentBindingHash = null
    this.emitUpdate()
  }

  setTrafficState(state: TrafficState) {
    if (this.trafficState === state) return
    this.trafficState = state
    this.trafficUpdatedAt = Date.now()
    this.emitUpdate()
  }

  pause() {
    try {
      this.pty?.pause()
    } catch {
      /* ignore */
    }
  }

  resume() {
    try {
      this.pty?.resume()
    } catch {
      /* ignore */
    }
  }

  stop() {
    if (!this.pty) return
    this.killedBy = this.killedBy ?? 'stop'
    this.status = 'stopping'
    this.emitUpdate()
    try {
      this.pty.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    // 重复 stop 会覆盖 stopTimer 句柄：先清掉旧定时器，否则孤定时器到点 SIGKILL 误伤 restart 后的新进程
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = setTimeout(() => {
      if (this.pty) {
        log.warn(`${this.name} SIGTERM ${STOP_GRACE_MS}ms 未退出，升级 SIGKILL`)
        try {
          this.pty.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
    }, STOP_GRACE_MS)
  }

  kill() {
    if (!this.pty) return
    this.killedBy = 'kill'
    try {
      this.pty.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }

  get isRunning(): boolean {
    return this.status === 'running' || this.status === 'spawning' || this.status === 'stopping'
  }

  /**
   * 输出安静 quietMs 后回调一次（TUI 首屏画完的近似）：交接提示等程序化注入用它
   * 替代固定延时——冷启动 10s+ 的 agent，固定 3s 会把提示打进启动画面丢失。
   * maxWaitMs 兜底：一直有输出（spinner 动画等）也最迟在此时限触发；会话提前退出即取消。
   */
  /** trust 确认页特征（与 session-manager.TRUST_PROMPT 一致）；onceQuiet 遇它不计 quiet */
  private static readonly TRUST_PAGE_RE = /Trust folder only|Enter to confirm • Esc to exit/
  /** 启动下限：spawn 后多久内不允许 onceQuiet fire。codex 经 zsh -ilc 冷启动有数秒静默窗口，
   *  quiet 若在此期间 fire，注入文本会落在 TUI 接管 tty（raw mode）之前——canonical 模式下
   *  \r 被 ICRNL 转成 \n，只换行不提交，agent 一直等用户手动回车（2026-07-21 实锤） */
  private static readonly MIN_BOOT_MS = 8000
  /** 启动下限按 harness 分档（2026-07-26 StandCode 提速批件）：8s 一刀切是给 codex 的
   *  zsh -ilc 冷启动定的；claude TUI 实测 1-2s 内接管 tty，降到 4s——每单派发少等 4s。
   *  判据用模板声明的 harness（2026-07-30 诊断 F3：旧判据看 command basename，
   *  claude-fable5=bin/c5、claude-opus5=bin/cfm 明明是 claude harness 却落 8s 档，
   *  4s 优化只惠及两个裸 claude 模板）；模板未声明 harness 时回落 basename 猜测。
   *  就算注入真落在 TUI 接管前（\r 不提交），dispatch 回执的回显校验会重发（3 次 ×8s），
   *  风险有底（注意：caller 三闸 2026-07 已全关，旧注释说的空转自愈重投不再存在）。
   *  env ARECO_MIN_BOOT_MS 全局覆盖（毫秒）。 */
  protected minBootMs(): number {
    const env = Number(process.env.ARECO_MIN_BOOT_MS)
    if (Number.isFinite(env) && env > 0) return env
    if (this.harness === 'claude') return 4000
    if (this.harness) return Session.MIN_BOOT_MS // 声明了非 claude harness：不再猜 basename
    const base = (this.command ?? '').split('/').pop() ?? ''
    if (base === 'claude' || base.startsWith('claude')) return 4000
    return Session.MIN_BOOT_MS
  }
  /** 提交回车的安静窗口：跨过 TUI 粘贴合帧窗口即可（实测数十 ms），取 120ms 留裕量 */
  private static readonly ENTER_QUIET_MS = 120
  /** 提交回车兜底上限：持续输出的会话不让回车无限拖着；到点无条件补 \r */
  private static readonly ENTER_MAX_WAIT_MS = 2000
  /** 提交复看间隔：第一下回车被 TUI 吞掉后，隔这么久再看一眼输入框、必要时再按一下 */
  private static readonly ENTER_RETRY_MS = 1000
  /** 提交复看的第一拍：正文写完只隔这么久就去看输入框（旧值是整整 1 秒，字停在框里肉眼可见） */
  private static readonly ENTER_FIRST_TICK_MS = 120
  /** 前 3 秒的密看节奏：回显一落地就按回车，别让用户等满 1 秒 */
  private static readonly ENTER_POLL_MS = 150
  /** 两下提交回车的最小间隔：密看时防止 \r 连发被 TUI 当粘贴并帧 */
  private static readonly ENTER_PRESS_GAP_MS = 600
  /** 等输入框画出来的时限：恢复会话重放首屏时回车按早了只会变成换行，这段窗口内不盲按 */
  private static readonly ENTER_BOX_WAIT_MS = 20_000
  /** 运行中（steer）提交的起手延迟：与 write() 的尾回车拆分同口径，让 \r 作为独立击键落地 */
  private static readonly ENTER_STEER_DELAY_MS = 300
  /** 补按回车的安静门槛：比首按更严，确保 TUI 已画完这一帧，回车才被当成独立击键 */
  private static readonly SUBMIT_QUIET_MS = 250
  /** 尾字在输入框滞留超过这个时长即放开安静门槛强按（持续输出的会话永远等不到安静窗） */
  private static readonly SUBMIT_FORCE_AFTER_MS = 1500
  /** 框空了之后的宽限：转写落盘比屏幕慢，等满这段时间还见不到这一句才算「没送达」 */
  private static readonly SUBMIT_ACK_GRACE_MS = 10_000
  /** 同一条消息两次重投的最小间隔：防止复看连环重投把一条话投成三条 */
  private static readonly SUBMIT_REDELIVER_GAP_MS = 30_000
  /** 键盘直输回车的复看节奏：前 10s 每秒看一次，之后 3s 一拍；窗口 5 分钟（长任务挂着也等轮末） */
  private static readonly TYPED_SUBMIT_RETRY_MS = 1000
  private static readonly TYPED_SUBMIT_WINDOW_MS = 300_000
  /** 直输复看的补按上限：5 分钟 3s 一拍的封顶，别无限按 */
  private static readonly TYPED_SUBMIT_MAX_PRESS = 100
  /** 按完回车多久内还没在输入框见到尾字，就不再盲按换行（有转写判据时改走重投，见 guardTypedSubmit） */
  private static readonly TYPED_SUBMIT_FIRST_SEEN_MS = 5000
  onceQuiet(fn: () => void, quietMs = 1200, maxWaitMs = 30_000) {
    let quietTimer: ReturnType<typeof setTimeout> | null = null
    let done = false
    const fire = () => {
      if (done) return
      // 启动下限未满足则延后重试，不消耗这次 fire（maxTimer 早 fire 同理被兜住）
      const bootElapsed = Date.now() - (this.startedAt ?? this.createdAt)
      const minBoot = this.minBootMs()
      if (bootElapsed < minBoot) {
        quietTimer = setTimeout(fire, minBoot - bootElapsed)
        return
      }
      done = true
      cleanup()
      if (this.isRunning) fn()
    }
    const cleanup = () => {
      if (quietTimer) clearTimeout(quietTimer)
      clearTimeout(maxTimer)
      this.off('output', onOutput)
      this.off('exit', onExit)
    }
    // trust 页检测用滚动窗口（剥 ANSI 后的最近 2KB）：TUI 渲染的转义码可能插在
    // 文字中间、长文本也可能被切成多个 chunk——直接对原始 data 匹配会双双落空
    //（maybeConfirmTrustPage 同坑，那边先剥 ANSI 才匹配得上）。2026-07-21 实锤：
    // 未剥 ANSI 时此修复形同虚设，note 照样在 trust 等待期 fire 被吞。
    let trustTail = ''
    // eslint-disable-next-line no-control-regex
    const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
    const onOutput = (data: string) => {
      // trust 确认页等待期不算 quiet：note 若在此 fire 会被打进 trust 页吞掉
      //（codebuddy resume 踩过：note 进 trust 输入被吞，agent 进对话后空待命）。
      // trust 页输出停表（缴械已武装计时器），等 trust 确认后的下一段输出（进对话）再重新倒计时
      // eslint-disable-next-line no-control-regex
      trustTail = (trustTail + data.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')).slice(-2000)
      if (Session.TRUST_PAGE_RE.test(trustTail)) {
        if (quietTimer) {
          clearTimeout(quietTimer)
          quietTimer = null
        }
        return
      }
      // 纯 OSC 序列（如 codex 空转 spinner 的窗口标题刷新，~100ms 一次）不算活动：
      // 既不重置也不缴械已武装的计时器，让它继续走完。旧写法先 clearTimeout 再在这里
      // return，一个 OSC-only chunk 就把计时器永久缴械，注入恒拖满 maxWaitMs（2026-07-30 诊断 F0）
      if (!data.replace(OSC_RE, '').trim()) return
      if (quietTimer) clearTimeout(quietTimer)
      quietTimer = setTimeout(fire, quietMs)
    }
    const onExit = () => {
      done = true
      cleanup()
    }
    const maxTimer = setTimeout(fire, maxWaitMs)
    this.on('output', onOutput)
    this.on('exit', onExit)
    // 注册即武装：spawn 后不再产生输出的会话（qclaw-stand 空闲零输出、hermes 类适配器同理）
    // 也从现在起算 quiet；fire 内的 minBoot 下限兜底注入不早于 8s/4s。旧写法 onOutput('')
    // 想表达同一意图，但空串被上面的空白守卫吃掉，计时器从未武装，只能干等 maxWaitMs
    // 兜底——qclaw 每单白等 ~29s（2026-07-30 诊断 F0 实锤，死代码修复）
    quietTimer = setTimeout(fire, quietMs)
  }

  protected handleExit(exitCode: number) {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer)
      this.stopTimer = null
    }
    this.pty = null
    this.pid = null
    this.exitedAt = Date.now()
    this.exitCode = exitCode
    this.exitReason =
      this.killedBy === 'stop' ? 'user-stop' : this.killedBy === 'kill' ? 'user-kill' : exitCode === 0 ? 'exit' : 'crash'
    this.status = 'exited'
    this.setTrafficState('exited')
    this.computeLastLine()
    log.info(`exit ${this.name}（${this.id.slice(0, 8)}）code=${exitCode} reason=${this.exitReason}`)
    this.emitUpdate()
    this.emit('exit')
  }

  /** 影子终端屏幕尾部若干行（对话模式「终端尾屏」面板用）：只读 buffer，不 attach、不扰动 pty 尺寸 */
  screenTail(maxLines = 16): string[] {
    if (!this.shadow) return []
    const buffer = this.shadow.buffer.active
    const lines: string[] = []
    let seenContent = false
    for (let y = buffer.length - 1; y >= 0 && lines.length < maxLines; y--) {
      const line = buffer.getLine(y)?.translateToString(true) ?? ''
      if (!seenContent && !line.trim()) continue // 跳过底部空白，保留内容区内部空行（菜单排版）
      seenContent = true
      lines.unshift(line)
    }
    return lines
  }

  /**
   * 影子终端当前可见的一屏（不含回滚历史）。
   * 对话面板「完整画面」用这个而不是 screenTail：TUI 原地重绘留下的旧行只在回滚区，
   * 读尾部会把它们一起读进来，看着就是残影。
   */
  screenViewport(): string[] {
    if (!this.shadow) return []
    const buffer = this.shadow.buffer.active
    const rows = Math.max(1, this.rows)
    const top = Math.max(0, Math.min(buffer.baseY, Math.max(0, buffer.length - rows)))
    const lines: string[] = []
    for (let y = top; y < top + rows && y < buffer.length; y++) {
      lines.push(buffer.getLine(y)?.translateToString(true) ?? '')
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
    return lines
  }

  /** 影子终端已渲染的字节数（视作帧号）：轮询时没变化就不用重画，省得旧帧挂在那儿显残影 */
  shadowSeq(): number {
    return this.shadowProcessed
  }

  /** 尾屏是否停在选择/确认对话框（claude 权限框/信任页只画在 TUI 里、不进 transcript）：黄灯兜底用 */
  hasPendingChoiceOnScreen(): boolean {
    return screenHasPendingChoice(this.screenTail(10))
  }

  /** 从影子终端 buffer 自底向上取第一个非空行（alt-screen 感知，替代 raw 流剥 ANSI） */
  protected computeLastLine() {
    if (!this.shadow) return
    const buffer = this.shadow.buffer.active
    for (let y = buffer.length - 1; y >= 0; y--) {
      const line = buffer.getLine(y)?.translateToString(true).trim()
      if (line) {
        if (line !== this.lastLine) {
          this.lastLine = line.slice(0, 200)
          this.emitUpdate()
        }
        return
      }
    }
  }

  protected scheduleLastLine() {
    if (this.lastLineTimer) return
    this.lastLineTimer = setTimeout(() => {
      this.lastLineTimer = null
      if (!this.disposed) this.computeLastLine()
    }, LAST_LINE_THROTTLE_MS)
  }

  protected emitUpdate() {
    this.emit('update')
  }

  /** 恢复自持久化（服务器重启后）：无进程、无影子终端，attach 走落盘快照 */
  restoreFrom(persisted: Partial<SessionSummary>) {
    this.status = 'exited'
    this.pid = null
    this.epoch = persisted.epoch ?? 0
    this.startedAt = persisted.startedAt ?? null
    this.exitedAt = persisted.exitedAt ?? Date.now()
    this.exitCode = persisted.exitCode ?? null
    this.exitReason = persisted.exitReason ?? null
    this.trafficState = 'exited'
    this.trafficUpdatedAt = persisted.trafficUpdatedAt ?? Date.now()
    this.lastLine = persisted.lastLine ?? ''
    this.cols = persisted.cols ?? DEFAULT_COLS
    this.rows = persisted.rows ?? DEFAULT_ROWS
    this.promptCount = persisted.promptCount ?? 0
    // 重启前已发过 prompt 的占位名会话，首句命名已发生，sendline 不再抢 namer 的演化
    this.firstPromptNamed = this.promptCount > 0
    this.totalOutputChars = persisted.outputChars ?? 0
    this.archived = persisted.archived ?? false
    this.pinned = persisted.pinned ?? false
    this.autoNamed = persisted.autoNamed ?? false
    this.agentSessionId = persisted.agentSessionId ?? null
    this.agentBindingHash = persisted.agentBindingHash ?? null
    this.roomId = persisted.roomId ?? null // 旧 sessions.json 无此字段：补 null（游离），下一次落盘自然迁移
    this.hasLiveShadow = false
  }

  dispose() {
    this.disposed = true
    if (this.stopTimer) clearTimeout(this.stopTimer)
    if (this.lastLineTimer) clearTimeout(this.lastLineTimer)
    try {
      this.pty?.kill('SIGKILL')
    } catch {
      /* ignore */
    }
    this.pty = null
    this.shadow?.dispose()
    this.shadow = null
  }

  toSummary(): SessionSummary {
    return {
      id: this.id,
      name: this.name,
      autoNamed: this.autoNamed,
      templateId: this.templateId,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      color: this.color,
      status: this.status,
      pid: this.pid,
      epoch: this.epoch,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      exitedAt: this.exitedAt,
      exitCode: this.exitCode,
      exitReason: this.exitReason,
      trafficState: this.trafficState,
      trafficUpdatedAt: this.trafficUpdatedAt,
      lastLine: this.lastLine,
      cols: this.cols,
      rows: this.rows,
      claudeSessionId: this.claudeSessionId,
      claudeHome: this.claudeHome,
      transcriptDir: this.transcriptDir,
      agentSessionId: this.agentSessionId,
      agentBindingHash: this.agentBindingHash,
      promptCount: this.promptCount,
      outputChars: this.totalOutputChars,
      archived: this.archived,
      pinned: this.pinned,
      roomId: this.roomId,
    }
  }
}

function normalizeBindingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
