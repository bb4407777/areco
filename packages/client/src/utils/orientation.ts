/**
 * 手机端屏幕方向（设置页「允许横屏」开关，默认关闭 = 锁竖屏）。
 *
 * iOS 壳注册了 WKScriptMessageHandler "arecoOrientation"：原生按消息改
 * supportedInterfaceOrientations（Info.plist 仍四种方向都开着，运行时锁不锁由这条消息定），
 * 这样 App 内不需要重签名/重装就能切。
 * 浏览器/PWA 退到 Screen Orientation API——只有安卓全屏/PWA 且需用户手势，iOS Safari
 * 没有 lock，调用失败静默（系统照旧允许旋转，页面本身不受影响）。
 */
interface OrientationHandler {
  postMessage(body: unknown): void
}

type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: string) => Promise<void>
  unlock?: () => void
}

export function applyOrientation(allow: boolean) {
  const handler = (window as unknown as {
    webkit?: { messageHandlers?: Record<string, OrientationHandler> }
  }).webkit?.messageHandlers?.arecoOrientation
  if (handler) {
    handler.postMessage(allow ? 'auto' : 'portrait')
    return
  }
  // 桌面浏览器不做任何事：Chrome 桌面也有 lock，但全屏时锁死方向毫无意义
  if (typeof matchMedia === 'function' && !matchMedia('(pointer: coarse)').matches) return
  const orientation = (globalThis as { screen?: { orientation?: LockableOrientation } }).screen?.orientation
  if (!orientation) return
  try {
    if (allow) {
      orientation.unlock?.()
    } else {
      const pending = orientation.lock?.('portrait')
      if (pending && typeof pending.catch === 'function') pending.catch(() => { /* 非全屏/非 PWA/不支持：忽略 */ })
    }
  } catch {
    /* 系统不支持：忽略 */
  }
}
