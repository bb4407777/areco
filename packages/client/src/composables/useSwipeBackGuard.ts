/**
 * tab 根路由的「历史挡板」。
 *
 * iOS 壳（ios/Sources/WebAppView.swift）开了 allowsBackForwardNavigationGestures，
 * 边缘左→右滑＝浏览器后退一格。tab 之间是用 push 切的，所以停在「案件」列表再滑一下，
 * 退的就是上一个 tab（会话页）——看起来像点错。桌面端没有这个手势，只在手机上装挡板。
 *
 * 做法：进 tab 根时在它上面再压一条同 URL 的历史项（带 __arecoGuard 标记）。
 * 滑动先把这条压掉的项弹掉，URL 没变、vue-router delta=0 → 什么都不发生；
 * popstate 之后再压一条，于是无论滑几次都停在原 tab。详情页（/cases/:id）不装挡板，
 * 所以「详情 → 列表」这一层右滑照常退。
 */
import { nextTick } from 'vue'
import type { Router } from 'vue-router'
import { useUiStore } from '../stores/ui'

const GUARD = '__arecoGuard'
/** 一级 tab 的落地路由；带子路径的（session/:id、cases/:id…）不在其中，保持正常后退 */
const TAB_ROOTS = new Set([
  '/',
  '/history',
  '/tasks',
  '/projects',
  '/cases',
  '/wesaw',
  '/processes',
  '/opc',
  '/settings',
])

export function useSwipeBackGuard(router: Router): void {
  // iOS 壳里没用：WebKit 的 goBack 会跳过无用户手势 pushState 补的条目（bug 241885），
  // 手势直接落到上一个 tab。壳里改由原生按 tab 根路径拦导航（WebAppView.swift）。
  // 这里只给 Safari / PWA 这类真浏览器兜底。
  if ((window as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers?.arecoTheme) return

  const ui = useUiStore()

  const arm = (): void => {
    if (!ui.isMobile) return
    const state = window.history.state as Record<string, unknown> | null
    if (!state || state[GUARD]) return
    window.history.pushState({ ...state, [GUARD]: true }, '')
  }

  router.afterEach((to) => {
    if (TAB_ROOTS.has(to.path)) void nextTick(arm)
  })

  // 挡板被弹掉后补一条；放到下一拍，避开 vue-router 自己的 popstate 处理
  window.addEventListener('popstate', () => window.setTimeout(arm, 0))
}
