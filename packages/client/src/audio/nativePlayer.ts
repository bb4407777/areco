import { EmptyAudioError, PcmCancelledError, PcmPlayer, type SpeechPlayer } from './pcmPlayer'

/**
 * 原生播放通道（iOS 壳）。
 *
 * 壳里注册了 WKScriptMessageHandler "arecoAudio"：网页把 TTS 的 PCM16LE 分片发过去，
 * 由 AVAudioEngine 播。比 Web Audio 强在锁屏/切后台能继续出声——WKWebView 的
 * AudioContext 一进后台就被挂起（2026-11-19 实测）。
 * 浏览器里没有这个 handler，回落 PcmPlayer。
 */
interface NativeAudioHandler {
  postMessage(body: unknown): void
}

/** 锁屏是否继续播报：设置页可改，随每条 config 消息告知原生 */
let backgroundAudio = true
/** 自动播报开关：原生据此决定后台要不要留静音循环保活（不然播完就被挂起，新消息推不动） */
let autoSpeak = false

/** 同步后台播放开关到原生（浏览器里没有桥，静默跳过） */
export function syncNativeAudioConfig(enabled: boolean) {
  backgroundAudio = enabled
  nativeHandler()?.postMessage({ t: 'config', background: enabled })
}

/** 同步自动播报开关到原生（浏览器里静默跳过） */
export function syncNativeAudioAuto(enabled: boolean) {
  autoSpeak = enabled
  nativeHandler()?.postMessage({ t: 'config', auto: enabled })
}

/**
 * 语音输入开关同步给原生：收麦期间别去抢音频会话（会被打断），
 * 停录后原生自己把会话复位回 playback，否则播报一直哑着。
 */
export function syncNativeMic(on: boolean) {
  nativeHandler()?.postMessage({ t: 'mic', on })
}

/** 原生在后台代播过的最大时间戳（毫秒）：前台补载时按它跳过，免得重念 */
let nativeSpokenUntil = 0
/** 网页念完、已回报给原生的最大时间戳（毫秒）：随 wxwatch 一起下发，原生轮询据此跳过 */
let webSpokenUntil = 0
/** 网页此刻正在念的那一条（毫秒）：只这一条例外放行，念到一半锁屏时原生接着念 */
let webSpeaking: number = 0
/** 等原生回报水位的等待者（轮询前主动问水位用） */
let spokenWaiters: Array<() => void> = []
/** 最近一次收到原生水位的时刻：刚收到就别再问，省一次往返 */
let lastSpokenSyncAt = 0

/** 原生水位是否刚报过（ms 内）：前台连续轮询时用它跳过问价 */
export function spokeSyncedWithin(ms: number): boolean {
  return Date.now() - lastSpokenSyncAt < ms
}

export function getNativeSpokenUntil(): number {
  return nativeSpokenUntil
}

/** 网页已念完的最大时间戳：进后台交接游标时用它算「念到第几条」 */
export function getWebSpokenUntil(): number {
  return webSpokenUntil
}

/**
 * 等原生把「后台念到哪儿」报回来再补载。
 *
 * 回前台时网页轮询和原生的 `__arecoWxSpoken` 谁先到不确定：网页先念、原生后报，
 * 同一条就念两遍。这里等那一次回报（最多 timeoutMs，浏览器里没有桥直接返回）。
 */
/**
 * 主动向壳要一次「后台念到哪儿」：每次轮询前问一遍，拿到的是原生刚刚记账的值，
 * 不依赖切前后台事件是否触发——这是两边不重念的硬保证。浏览器里没有桥直接返回。
 */
export function queryNativeSpoken(timeoutMs = 400): Promise<void> {
  const handler = nativeHandler()
  if (!handler) return Promise.resolve()
  handler.postMessage({ t: 'wxquery' })
  return waitSpoken(timeoutMs)
}

function waitSpoken(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      spokenWaiters = spokenWaiters.filter((fn) => fn !== finish)
      resolve()
    }
    spokenWaiters.push(finish)
    window.setTimeout(finish, timeoutMs)
  })
}

/** 网页每轮轮询都报一次「我还活着」：原生据此判断前台网页在跑，两三秒内不接手 */
export function pingWxAlive() {
  nativeHandler()?.postMessage({ t: 'wxalive' })
}

/** 网页每念完一条就回报时间戳：原生后台轮询跳过它，锁屏后不再重念 */
export function reportWxSpoken(ts: number) {
  if (!ts || !Number.isFinite(ts)) return
  webSpokenUntil = Math.max(webSpokenUntil, ts)
  if (webSpeaking === ts) webSpeaking = 0
  nativeHandler()?.postMessage({ t: 'wxspoken', ts })
}

/** 网页开念某一条（ts）/ 停下（0）：只有正在念的这条，锁屏后原生才会接着念 */
export function reportWxSpeaking(ts: number) {
  webSpeaking = Number.isFinite(ts) ? ts : 0
  nativeHandler()?.postMessage({ t: 'wxspeaking', ts: webSpeaking })
}

/**
 * 把「当前微信会话 + 已载条数 + 已念水位」交给壳：网页一进后台定时器就停，
 * 壳据此自己轮询新消息并在后台直接播（前台仍由网页轮询，原生不动）。
 */
export function syncWxWatch(state: {
  on: boolean
  session?: string
  cursor?: number
  since?: number
  spoken?: number
  /** 进后台交接：原生收到即立刻接手，不再等心跳静默 */
  takeover?: boolean
}) {
  nativeHandler()?.postMessage({ t: 'wxwatch', spoken: webSpokenUntil, speaking: webSpeaking, ...state })
}

/** 原生回调登记表：一句播完由原生 __arecoAudioDone(id) 唤醒对应的 await */
const waiters = new Map<string, (error?: string) => void>()
let hooksInstalled = false

function nativeHandler(): NativeAudioHandler | null {
  const bridge = (window as unknown as {
    webkit?: { messageHandlers?: Record<string, NativeAudioHandler> }
  }).webkit?.messageHandlers?.['arecoAudio']
  return typeof bridge?.postMessage === 'function' ? bridge : null
}

function installHooks() {
  if (hooksInstalled) return
  hooksInstalled = true
  const w = window as unknown as Record<string, unknown>
  w.__arecoAudioDone = (id: string) => {
    const settle = waiters.get(id)
    waiters.delete(id)
    settle?.()
  }
  w.__arecoWxSpoken = (ts: number) => {
    nativeSpokenUntil = Number(ts) || 0
    lastSpokenSyncAt = Date.now()
    // 轮询前的那次问价在等这个回报，收到即放行
    const list = spokenWaiters
    spokenWaiters = []
    for (const fn of list) fn()
  }
  w.__arecoAudioFail = (id: string, message?: string) => {
    const settle = waiters.get(id)
    waiters.delete(id)
    settle?.(message || '原生播放失败')
  }
}

/** Uint8Array → base64；分块拼接，避免大数组一次 apply 爆栈 */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

export class NativePcmPlayer implements SpeechPlayer {
  private readonly handler: NativeAudioHandler
  private generation = 0
  private seq = 0
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private interrupt: (() => void) | null = null

  constructor(handler: NativeAudioHandler) {
    this.handler = handler
    installHooks()
  }

  /** 原生播放不受自动播放策略限制，无需用户手势 */
  async unlock(): Promise<void> {}

  async play(stream: ReadableStream<Uint8Array>): Promise<void> {
    this.stop()
    const generation = this.generation
    const id = `a${++this.seq}-${Date.now()}`
    const handler = this.handler
    const reader = stream.getReader()
    this.reader = reader

    const cancelled = new Promise<never>((_, reject) => {
      this.interrupt = () => reject(new PcmCancelledError())
    })
    cancelled.catch(() => {})

    const done = new Promise<void>((resolve, reject) => {
      waiters.set(id, (error) => (error ? reject(new Error(error)) : resolve()))
    })

    let bytes = 0
    /** 网络分片按字节切，可能落在半个采样上；攒到下一片再发，别让原生读成噪声 */
    let pending: number | null = null
    // 每次开播带上当前偏好，避免页面刷新后原生还按旧值走
    handler.postMessage({ t: 'config', background: backgroundAudio, auto: autoSpeak })
    handler.postMessage({ t: 'start', id })
    try {
      while (true) {
        const { done: finished, value } = await reader.read()
        if (finished) break
        if (generation !== this.generation) throw new PcmCancelledError()
        if (!value?.byteLength) continue
        let chunk = value
        if (pending !== null) {
          const merged = new Uint8Array(chunk.byteLength + 1)
          merged[0] = pending
          merged.set(chunk, 1)
          chunk = merged
          pending = null
        }
        if (chunk.byteLength % 2 === 1) {
          pending = chunk[chunk.byteLength - 1]!
          chunk = chunk.subarray(0, chunk.byteLength - 1)
        }
        if (!chunk.byteLength) continue
        bytes += chunk.byteLength
        handler.postMessage({ t: 'chunk', id, b64: toBase64(chunk) })
      }
      if (generation !== this.generation) throw new PcmCancelledError()
      // 一句里一个样本都没有（纯标点）：服务端没合成出音频，跳过这一句
      if (!bytes) {
        handler.postMessage({ t: 'stop', id })
        waiters.delete(id)
        throw new EmptyAudioError()
      }
      handler.postMessage({ t: 'end', id })
      await Promise.race([done, cancelled])
    } catch (err) {
      waiters.delete(id)
      if (generation !== this.generation) {
        handler.postMessage({ t: 'stop', id })
        throw new PcmCancelledError()
      }
      throw err
    } finally {
      this.interrupt = null
      if (this.reader === reader) this.reader = null
    }
  }

  stop(): void {
    this.generation++
    const interrupt = this.interrupt
    this.interrupt = null
    const reader = this.reader
    this.reader = null
    interrupt?.()
    if (reader) void reader.cancel().catch(() => {})
    this.handler.postMessage({ t: 'stopAll' })
  }
}

/** 壳里用原生通道，浏览器里用 Web Audio */
export function createSpeechPlayer(): SpeechPlayer {
  const handler = nativeHandler()
  return handler ? new NativePcmPlayer(handler) : new PcmPlayer()
}
