import assert from 'node:assert/strict'
import test from 'node:test'
import { applyOrientation } from './orientation'

type AnyRecord = Record<string, unknown>

function stubEnv(opts: { webkit?: AnyRecord; coarse?: boolean; orientation?: AnyRecord }) {
  const posted: unknown[] = []
  const calls: string[] = []
  const g = globalThis as unknown as AnyRecord
  g.window = {
    webkit: opts.webkit ?? undefined,
  }
  g.matchMedia = () => ({ matches: opts.coarse ?? true })
  g.screen = {
    orientation: opts.orientation ?? {
      lock: (o: string) => {
        calls.push(`lock:${o}`)
        return Promise.resolve()
      },
      unlock: () => {
        calls.push('unlock')
      },
    },
  }
  return { posted, calls }
}

function cleanup() {
  const g = globalThis as unknown as AnyRecord
  delete g.window
  delete g.matchMedia
  delete g.screen
}

test('iOS 壳有 arecoOrientation 桥：关 = portrait、开 = auto，不走浏览器 API', () => {
  const posted: unknown[] = []
  const { calls } = stubEnv({
    webkit: { messageHandlers: { arecoOrientation: { postMessage: (b: unknown) => posted.push(b) } } },
  })
  try {
    applyOrientation(false)
    applyOrientation(true)
    assert.deepEqual(posted, ['portrait', 'auto'])
    assert.deepEqual(calls, []) // 有原生桥就不再调 Screen Orientation API
  } finally {
    cleanup()
  }
})

test('手机浏览器无桥：关时锁竖屏、开时解锁', () => {
  const { calls } = stubEnv({})
  try {
    applyOrientation(false)
    applyOrientation(true)
    assert.deepEqual(calls, ['lock:portrait', 'unlock'])
  } finally {
    cleanup()
  }
})

test('桌面浏览器不动方向（避免全屏时被锁）', () => {
  const { calls } = stubEnv({ coarse: false })
  try {
    applyOrientation(false)
    applyOrientation(true)
    assert.deepEqual(calls, [])
  } finally {
    cleanup()
  }
})

test('系统拒绝 lock / 无 Screen Orientation 时不抛错', () => {
  const { calls } = stubEnv({
    orientation: {
      lock: () => {
        calls.push('lock:rejected')
        return Promise.reject(new Error('not fullscreen'))
      },
    },
  })
  try {
    assert.doesNotThrow(() => applyOrientation(false))
    assert.doesNotThrow(() => applyOrientation(true))
  } finally {
    cleanup()
  }

  ;(globalThis as unknown as AnyRecord).window = {}
  ;(globalThis as unknown as AnyRecord).matchMedia = () => ({ matches: true })
  delete (globalThis as unknown as AnyRecord).screen
  try {
    assert.doesNotThrow(() => applyOrientation(false))
  } finally {
    cleanup()
  }
})
