import { createRouter, createWebHashHistory } from 'vue-router'

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      component: () => import('./layouts/SessionLayout.vue'),
      children: [
        { path: '', component: () => import('./views/DashboardView.vue') },
        { path: 'session/:id', component: () => import('./views/SessionView.vue') },
        { path: 'session/:id/chat', component: () => import('./views/TranscriptView.vue') },
        // 微信会话（只读）：读 cc-connect 会话存档（services/weixin-sessions.ts）。
        // 2026-11-19 从顶栏 tab 移进会话列表——桌面由侧栏顶上的「微信」栏进入，右侧出会话正文；
        // 手机端由看板顶部同款入口进入。挂在 SessionLayout 下才能与侧栏共存。
        { path: 'weixin', component: () => import('./views/WeixinView.vue') },
      ],
    },
    {
      path: '/history',
      component: () => import('./layouts/HistoryLayout.vue'),
      children: [
        { path: '', component: () => import('./views/HistoryView.vue') },
        { path: ':source/:project/:id', component: () => import('./views/HistoryTranscriptView.vue') },
      ],
    },
    // 任务/项目分家（2026-07-26）：同一房间体系按 kind 分两个 tab。「项目」拿回 /projects
    // （项目=驻扎在文件夹里的常驻域），原任务房迁 /tasks；旧 /projects 书签落到项目 tab，属预期。
    { path: '/tasks', component: () => import('./views/GroupChatView.vue'), meta: { roomKind: 'task' } },
    { path: '/projects', component: () => import('./views/GroupChatView.vue'), meta: { roomKind: 'project' } },
    { path: '/messages', redirect: '/tasks' },
    // weSaw 会话（只读，2026-11-19）：会话名 + agent 对话正文，数据源是 weSaw 工作区的会话绑定
    { path: '/wesaw', component: () => import('./views/WesawView.vue') },
    // weSaw 单个会话（2026-11-23）：手机单栏点进会话就换这条路由，iOS 壳边缘右滑＝退回列表
    { path: '/wesaw/:id', component: () => import('./views/WesawView.vue') },
    // 案件工作区（2026-11-24）：桌面案件文件夹为主工作区，每个案卷可绑一个跟进 agent
    { path: '/cases', component: () => import('./views/CasesView.vue') },
    // 手机单栏：点进案卷换这条路由，右滑退回列表（同 weSaw）
    { path: '/cases/:id', component: () => import('./views/CasesView.vue') },
    // 旧叫法兼容：caselist → 案件
    { path: '/caselist', redirect: '/cases' },
    // 进程页（2026-11-07）：全机进程一屏，孤儿进程与 OPC 后台任务分色标出，可清孤儿
    { path: '/processes', component: () => import('./views/ProcessesView.vue') },
    // OPC 后台（2026-11-07）：轨道健康 + 看板在办 + 最近跑单，只读
    { path: '/opc', component: () => import('./views/OpcView.vue') },
    // 手机单栏：点进工单/岗位换这条路由，右滑退回轨道列表（同 weSaw、案件）
    { path: '/opc/:id', component: () => import('./views/OpcView.vue') },
    // 待办看板（2026-11-18）：iPhone 待办网页版内嵌，页面走服务端 /todo 反代到本机 :8023
    { path: '/todo', component: () => import('./views/TodoView.vue') },
    // 抖音私信工作台（2026-11-19）：douyin-im-export 的 serve.py 内嵌，服务端 /douyin 反代到本机 :8021
    { path: '/douyin', component: () => import('./views/DouyinView.vue') },
    { path: '/settings', component: () => import('./views/SettingsView.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

// 重新部署后旧页面懒加载 chunk 404（旧 index.html 引用已删除的旧哈希文件）→ 导航静默失败。
// 检测到该错误就带着目标路由强刷一次拿新包；同一目标只刷一次，防止服务端真坏时死循环。
const CHUNK_RELOAD_KEY = 'ar-chunk-reload'
router.onError((err, to) => {
  const msg = String((err as Error)?.message ?? err)
  if (!/dynamically imported module|Importing a module script failed/i.test(msg)) return
  if (sessionStorage.getItem(CHUNK_RELOAD_KEY) === to.fullPath) return
  sessionStorage.setItem(CHUNK_RELOAD_KEY, to.fullPath)
  location.hash = `#${to.fullPath}`
  location.reload()
})
router.afterEach(() => sessionStorage.removeItem(CHUNK_RELOAD_KEY))
