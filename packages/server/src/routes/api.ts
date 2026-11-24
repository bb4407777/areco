// /api/* 路由声明：只做 URL → controller 映射，零业务
import Router from '@koa/router'
import type { ApiControllers } from '../controllers/api'
import type { RoomControllers } from '../controllers/rooms'
import type { TtsController } from '../controllers/tts'
import type { ProcessControllers } from '../controllers/processes'
import type { OpcControllers } from '../controllers/opc'
import type { CaseControllers } from '../controllers/cases'
import { weixinList, weixinSearch, weixinTranscript } from '../controllers/weixin'
import {
  wesawAutowakeStatus,
  wesawAutowakeToggle,
  wesawAvatar,
  wesawChat,
  wesawList,
  wesawSend,
  wesawTranscript,
} from '../controllers/wesaw'

export function createApiRouter(
  c: ApiControllers,
  rc: RoomControllers,
  tc: TtsController,
  pc: ProcessControllers,
  oc: OpcControllers,
  cc: CaseControllers
): Router {
  const router = new Router({ prefix: '/api' })

  // 浏览器同源 + cookie 会话由全局 Host/Origin 与 sessionGuard 保证；API key 不在此端点放行。
  router.post('/tts', tc.synthesize)

  router.get('/system', c.system)
  router.put('/settings', c.updateSettings)
  router.post('/server/restart', c.restartServer)
  router.get('/config/whitelist', c.whitelist)

  // StandCode 角色默认模板（caller/thinker/worker/fastWorker/heavyWorker）：设置页编辑，caller.py 消费
  router.get('/standcode/defaults', c.getStandcodeDefaults)
  router.get('/standcode/catalog', c.getStandcodeCatalog)
  router.put('/standcode/defaults', c.updateStandcodeDefaults)
  // worker/thinker 角色 → 模板实时映射（新建会话角色模式卡片 + role spawn 预览）
  router.get('/standcode/roles', c.getStandcodeRoles)

  // 对话模式显示开关（showThinking/showToolUse/showToolResult）：服务端为 SoT，localStorage 仅缓存
  router.get('/ui/prefs', c.getUiPrefs)
  router.put('/ui/prefs', c.updateUiPrefs)

  // StandCode 任务管理：列出 caller.py 后台任务状态 / 提交新任务（subprocess 调 caller.py run --bg）
  router.get('/tasks', c.listTasks)
  router.post('/tasks/submit', c.submitTask)

  router.get('/templates', c.listTemplates)
  router.post('/templates', c.createTemplate)
  router.post('/templates/reorder', c.reorderTemplates)
  router.put('/templates/:id', c.updateTemplate)
  router.delete('/templates/:id', c.removeTemplate)

  router.get('/sessions', c.listSessions)
  router.post('/sessions', c.spawnSession)
  router.post('/sessions/cleanup-exited', c.cleanupExitedSessions)
  router.get('/sessions/:id', c.getSession)
  router.post('/sessions/:id/stop', c.stopSession)
  router.post('/sessions/:id/handoff', c.sessionHandoff)
  router.post('/sessions/:id/kill', c.killSession)
  router.post('/sessions/:id/restart', c.restartSession)
  router.post('/sessions/:id/rename', c.renameSession)
  router.post('/sessions/:id/archive', c.archiveSession)
  router.post('/sessions/:id/pin', c.pinSession)
  router.post('/sessions/:id/unarchive', c.unarchiveSession)
  router.delete('/sessions/:id', c.removeSession)

  router.get('/sessions/:id/transcript', c.transcript)
  router.get('/sessions/:id/screen', c.screen)
  router.post('/sessions/:id/input', c.sessionInput)
  router.get('/stats', c.stats)

  // 进程页（2026-11-07）：全机进程快照 + 孤儿清理；kill 仅限孤儿，服务端复核 PPID
  router.get('/processes', pc.list)
  router.post('/processes/kill-orphans', pc.killOrphans)
  router.post('/processes/:pid/kill', pc.kill)

  // OPC 后台页（2026-11-07）：轨道工单台账 + 看板在办 + 轨道健康；日志只读尾部
  // 2026-11-08 加常驻会话对话：POST 一句话 → 入看板派给该岗，worker 用同一条会话续聊
  router.get('/opc', oc.list)
  router.get('/opc/tasks/:id/log', oc.taskLog)
  router.post('/opc/sessions/:dept/message', oc.sessionMessage)
  // 2026-11-11 各轨积分：手动刷新一次采集器（只读平台接口）
  router.post('/opc/credits/refresh', oc.refreshCredits)

  // Hermes 微信会话只读视图（作业单 A，2026-08-04）：只读 state.db，不回填本地表。
  // 独立 controller 模块（不并入 ApiControllers），仅新增只读端点，不改既有路由/控制器。
  router.get('/weixin/sessions', weixinList)
  router.get('/weixin/search', weixinSearch)
  router.get('/weixin/sessions/:id/transcript', weixinTranscript)

  // weSaw 会话只读视图（2026-11-19）：扫 ~/Documents/weSaw/document 的会话绑定，
  // 正文读 kimi/pi 会话文件；纯只读，不碰 weSaw 进程。
  router.get('/wesaw/sessions', wesawList)
  router.get('/wesaw/sessions/:id/transcript', wesawTranscript)
  // 会话头像：weSaw 启动缓存里的 qlogo 直链/内嵌图，缩到 128px 落 ~/Documents/weSaw/avatars
  router.get('/wesaw/avatar/:id', wesawAvatar)
  // 对话框：GET 取本路往返、POST 投一条消息给该工作区的 agent（CodeBuddy 无头）
  router.get('/wesaw/sessions/:id/chat', wesawChat)
  router.post('/wesaw/sessions/:id/message', wesawSend)
  // 自动跟进开关：状态与切换都转给 weSaw 6131，两个界面共用同一份清单
  router.get('/wesaw/sessions/:id/autowake', wesawAutowakeStatus)
  router.post('/wesaw/sessions/:id/autowake', wesawAutowakeToggle)

  // 案件工作区（2026-11-24）：桌面案件文件夹做主工作区，每个案卷可绑一个跟进 agent
  router.get('/cases', cc.list)
  router.post('/cases/agent', cc.assign)
  router.post('/cases/agent/unbind', cc.unbind)

  router.get('/history', c.historyList)
  router.get('/history/:source/:project/:id/transcript', c.historyTranscript)
  router.post('/history/:source/:project/:id/resume', c.historyResume)
  router.post('/history/:source/:project/:id/continue', c.historyContinue)

  router.get('/files/meta', c.fileMeta)
  router.get('/files/raw', c.fileRaw)
  router.post('/files/upload', c.fileUpload)
  router.post('/files/open', c.fileOpen)
  router.post('/files/locate-dir', c.fileLocateDir)
  router.post('/files/locate-files', c.fileLocateFiles)

  // 项目协作（Phase 6：项目 = 人 + 活会话，@mention 投递终端，消息 SoT 在项目消息库）
  router.get('/rooms', rc.list)
  router.post('/rooms', rc.create)
  // 一键清理（2026-08-02）：批量删 kind 下无活跃会话的房间+消息库记录；注册在 /:id 路由前
  router.post('/rooms/cleanup', rc.cleanup)
  router.get('/projects/catalog', rc.catalog)
  router.post('/projects/open', rc.openProject)
  router.post('/projects/groups', rc.createGroup)
  router.post('/projects/groups/:id/rename', rc.renameGroup)
  router.post('/projects/groups/:id/members', rc.addGroupMember)
  router.post('/projects/groups/:id/members/remove', rc.removeGroupMember)
  router.post('/projects/groups/:id/delete', rc.deleteGroup)
  router.post('/rooms/:id/archive', rc.archive)
  router.post('/rooms/:id/unarchive', rc.unarchive)
  router.delete('/rooms/:id', rc.remove)
  router.post('/rooms/:id/members', rc.addMember)
  router.delete('/rooms/:id/members/:name', rc.removeMember)
  router.get('/rooms/messages/search', rc.search)
  router.get('/rooms/:id/messages', rc.messages)
  router.post('/rooms/:id/messages', rc.send)
  // 房间调度（确定性轮转）：列表 / 切模式 / 取消
  router.get('/rooms/:id/dispatches', rc.listDispatches)
  router.post('/rooms/:id/root', rc.setRoot)
  router.get('/rooms/:id/files', rc.files)
  router.post('/rooms/:id/dispatches/:dispatchId/cancel', rc.cancelDispatch)

  return router
}
