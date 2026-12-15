# areco 驻场工作纪要

> 多 agent 交接上下文。新条目在最上、带日期。对外说明以 SKILL.md 为准，本文件只放工作过程记录。

## 工作纪要

### 2026-12-15 微信栏数据源：cc-connect 会话存档 → weSaw 6131（高律师报「linger 桥不是实时同步，会有延迟」）
- **起因**：cc-connect 的 CodeBuddy 项目现挂 Linger 桥（`linger-acp-bridge.mjs`、`LINGER_ASYNC=1`），微信消息要等桥转一圈才进存档，座舱看到的永远落后一截；weSaw 直读微信库，落库即见。
- **唯一识别号**：weSaw 会话 md5 `40690434d2f39f2df95cb4bded1b73cb`（m_nsUsrName `mmo9cq8025-8R_AChlaH0eD-KhWwuk@weclaw`，昵称 DeepSeek）。两种写法都能喂 `/chatlog?talker=`。「Linger」在微信侧没有独立会话号——它是 cc-connect 背后回答的桥，微信里的对话对象就是上面这个「DeepSeek」。两边同一条会话已互证（用户消息时间戳逐条一致）。
- **改法**：`services/weixin-sessions.ts` 整体重写为读 weSaw 6131（token 同 `services/wesaw.ts`）；会话清单默认只挂 DeepSeek，可由 `ARECO_WESAW_WEIXIN_TALKERS` 覆盖；图片/文件/语音出占位（文件带原名）；搜索走 weSaw 知识库 FTS5。
- **weSaw 取数口径（实测踩坑）**：只有 `time` 参数生效，`startTime/endTime` 独立参数被忽略；`time` 只吃 epoch（自该时刻起不限上界）与 `YYYY-MM-DD/HH:MM~...` 闭区间（端点含整分钟），`epoch~epoch` 被 400 拒；同一窗口只回「最新 N 条」，故往前翻页要主体段上界压到上一分钟、边界分钟另取一次（否则更晚的消息吃掉取数额度，滤完就空）。
- **契约**：游标从条序号改 epoch 毫秒——`cursor=0` 首载 / `cursor≥1e11` 增量 / `before=<ms>` 更早一页 / `at=<ms>` 命中窗口；旧版小整数游标当首载处理。前端：首载不再整段翻完（weSaw 侧 5000+ 条），改滚顶自动翻更早一页并保视口；搜索命中按时刻取窗口落位；自动播报与 iOS 壳交接游标都改毫秒（壳只当不透明 token，Swift 侧无需改）。
- **验证**：新增单测 9 例（假 weSaw 复刻真实 time 口径）全绿；全量 361 通过 0 失败；typecheck 0 错；build 过。真接口实跑：清单 DeepSeek（最后消息 22:02:02）、首载 5 条、更早一页 5 条（21:51:50…21:52:17）、再往前 5 条（21:46:40…21:51:12）、增量 5 条、命中窗口 97 条、搜索命中 1 条，全程 945ms。HTTP 层另起临时实例（ARECO_ROOT=/tmp/areco-verify、8799、临时口令，验完即关，未碰生产）复跑：清单 1 条、首载 80 条 hasMore、before 一页 3 条、搜索 1 命中、未知会话 exists:false，全 ok。档案 `data/handoff/2026-12-15-weixin-source-wesaw.md`。
- **部署**：服务端 dist 需重启 8790（`com.areco`）才生效——按仓规不自己重启，只出包；前端 dist 刷新即生效。依赖 weSaw app 在跑（6131），未跑时微信栏报「weSaw 本地接口不可达」。
- **未办**：图片/文件只出占位不出字节；会话总条数没做（列表 messageCount=null）；同一分钟内的边界翻页靠两次查询拼回。

### 2026-11-20 weSaw 页加「自动跟进／已停止」开关（高律师令，两处落点）
- **令**：「在 areco 的 weSaw 里面加上 weSaw 里面的『自动跟进／已停止』的按钮到发送上面；weSaw 的 agent 对话那边也是放到发送上面」。
- **改法**：areco `WesawView` 的 composer 右侧改为纵向列（开关在上、发送在下），开关走新端点 `GET/POST /api/wesaw/sessions/:id/autowake` 转 weSaw 6131；weSaw 侧把开关的读写从 IPC handler 抽成模块级函数，新增 `GET/POST /api/v1/agent_autowake` 与注入桥，对话栏那颗按钮从工具栏挪进输入行右侧（`.agent-chat-send-col`）。
- **为什么走 6131 不直改 JSON**：weSaw 的 toggle service 只在启动时读盘，外部改文件看不到、下次写盘还会覆盖；走主进程才是唯一写者。默认态沿用 weSaw 的类别折算，areco 不重算。
- **验证**：weSaw 双 tsconfig 0 错、`npm run build` 过、autowake 单测 64/64；出包替换 `/Applications/weSaw.app`（旧包 `~/.backups/20261119-wesaw-autowake/`）。areco `npm run build` 全过。**两处均未重启/重开，未真机点按验证**。
- **部署**：重开 weSaw 后 6131 才有新端点；areco 需重启 8790（`com.areco`），前端硬刷即出新按钮。档案 `data/handoff/2026-11-20-wesaw-autowake-toggle.md`。

### 2026-11-19 对话输入框「投递失败」：单字消息没有复看兜底 + 前端重发窗口太窄（高律师报障）
- **报障**：「刚刚 areco 又出现投递失败」，定位到对话输入框：那个「好」卡了好久没响应，他去终端手动按了一次。
- **现场**：`14:43:54 [submit] 复看开始（1 字，尾字「好」）`之后**再无任何 submit 日志**；`14:51:37 [typed] 回车 c881bb19 尾字「」`＝用户自己去终端补按。同晚 22:51 前后 WS 全断一次，之后每 20–40 秒客户端主动重连一次。
- **根因**：① `submitUntilAccepted` 开头 `snippet.length < 2` 直接 `press(); return`——按一次回车就退出，不查框、不查转写、失败无日志，agent 忙时这一下被 TUI 吞掉整条消失（11-18 只修了 ≥2 字分支）；② 前端 `sendlineWithRetry` 只重试 1 次、ws 非 OPEN 直接返回 false，5.5 秒窗口撞上抖动就把原文退回输入框。
- **改法**：短文本有转写判据就照常进复看；新增 `tailMatchable`，短文本不参与含尾字匹配、只有「框里整段就是它」才补按；busy/steer 不再假报成功、转写没见就等到 deadline 报 `failed`（不重投防重复）。`ws.ts`：非 OPEN 先等 3 秒，重试 1→2 次（同 id，服务端幂等）。
- **验证**：服务端 tsc 过、`npm run build` 过；新增用例「单字消息（「好」）被吞也要重投」；全量 326 通过 / 0 失败。
- **部署**：前端 dist/client 已出、刷新即生效；服务端 dist/server 需重启 8790 生效，**未重启**。档案 `data/handoff/2026-11-19-short-submit-and-ws-retry.md`。
- **未定位**：连接为何每 20–40 秒主动重连一次（服务端侧全是客户端 close、无心跳踢人日志）；下次要在 `ws.on('close')` 打 close code，随重启带。

### 2026-11-19 微信从顶栏 tab 移进会话列表（高律师令）
- **要求**：「微信 tab 放到会话列表这里，做个类似『活动中（2）』的『微信』分栏放在顶上，电脑端点击右侧就是现在的微信 tab 内容」。
- **改法**：`/weixin` 由顶层路由移入 `SessionLayout` children（URL 不变），桌面侧栏 `.sidebar-list` 顶部加「微信」栏（绿点＋›，选中态同侧栏项），点击后右侧出微信会话正文、侧栏常驻；手机无侧栏，看板顶部加同款整行入口；顶栏「微信」nav 删除。`WeixinView.vue` 逻辑零改动。
- **验证**：`npm run build` 全过；免密临时实例（`ARECO_ROOT=/tmp`、8799）桌面实测 390/1280 两端——桌面侧栏在、`#/weixin` 186 条消息渲染、nav 已无微信；手机看板 44px 入口正常、点入全宽渲染。档案 `data/handoff/2026-11-19-weixin-sidebar-entry.md`。
- **部署**：纯前端，dist 已出，无需重启 8790，硬刷即生效。
- **追补（同日）**：手机端微信顶栏太挤 → 会话选择框 / 搜索（含命中 ↑↓）/ 模型·时间·段数 拆 3 行（`@media (max-width:768px)`，桌面保持 1 行）；390×844 实测三段 y=93/127/161，桌面 1277 单行。
- **追补二（同日）**：微信会话加「自动播报」按钮（放模型行末尾）。开＝全局 `speech.setAutoEnabled(true)` ＋每 5 秒轮询 `transcript?cursor=已载条数` 取增量，新到 assistant 正文排播报队列（只念新消息不重放历史，id 同 ChatMessage 口径）；关/离开页面清定时器。实测：开 5 秒内出增量请求、无 tts 重放；守到真实新回复（188→189 条）后 tts 分句请求正常、无报错。

### 2026-11-07 微信栏数据源 Hermes state.db → cc-connect 会话存档
- **现象**：微信 tab 最新停在 10-01。查实非渲染/缓存问题——`~/.hermes/state.db` 的 weixin 会话最后一条就是 `2026-10-01 12:20`（库文件 10-10 后未再写），`hermes gateway` 早已停用（`Gateway is not running`），微信入站自 10 月起改由 cc-connect 承接，Hermes 不再记微信会话。
- **改法**：`services/weixin-sessions.ts` 整体改读 `~/.cc-connect/sessions/*.json`——取 `user_sessions` 里 `weixin:` 前缀的会话（`chatId` 形如 `weixin:dm:<openid>@im.wechat`），`history` 已是纯 `{role,content,timestamp}`；对外 id 用 `<agent>:<sN>`（如 `CodeBuddy:s696`）跨 agent 文件不撞号；标题优先 `name`，空则取首条用户消息前 30 字；消息为空/无会话的壳按原口径过滤。`/api/weixin/sessions|search|transcript` 三个端点契约不变（分页、搜索、snippet 均照旧），客户端只改了注释与 `agent-label`（取当前会话的 agent 名）。
- **验证**：真实数据 tsx 直调——会话 59 段、最新 `CodeBuddy:s696`（11-07 18:27，61 条）；transcript 61 条尾页正确、`hasMore=false`；搜索「恩平」命中当日消息。`npm run build` 全过；临时实例（`ARECO_ROOT=/tmp/areco-verify`、8799、免密）复跑三个端点全 `ok:true`，验完即关；生产 8790 已于 22:33 由 launchd 重启，dist 22:31 新产物在跑。
- **影响面**：仅微信栏；其他渠道（sms/telegram 等）不混入。目录不存在（换机器/未装 cc-connect）返回空列表，不抛错。

### 2026-08-04 微信页气泡统一 + 跨会话查找（kimi CLI 会话起，08-05 Fable5 收尾核验；本条为终态，覆盖中途各版定调）
- **气泡统一**：高律师令「微信界面气泡跟会话对话模式不一样，换好看的」。WeixinView.vue 删掉自绘 .bubble/.msg/.tool 约 90 行 CSS，改为直接复用会话对话模式同一个 `ChatMessage.vue` 组件（WxMsg→TranscriptMessage 映射：tool_use 的 text→input、秒/毫秒时间戳→ISO）。气泡样式从此单源，对话模式再调样式微信页自动跟上。容器间距对齐 TranscriptView `.stream`（padding 10px 0、无 gap）。
- **查找（终态：跨会话、新→旧）**：头部搜索框**输入即搜**（防抖 300ms），服务端 `GET /api/weixin/search?q=` 跨全部微信会话搜正文——SQL 只搜 `role IN ('user','assistant')` 的 content，**不搜 tool 角色与 tool_calls**（初版双列 LIKE 命中 75% 是工具 JSON 噪音，按「搜索匹配不准确」反馈收窄；`%_` ESCAPE 字面化），按消息时间新→旧返回 ≤100 条。命中自动跳对应会话并滚动到关键词：全部命中黄底 `mark.hl`、当前命中红底白字 `mark.hl-now`；定位 = timestamp±1s + role + text 段含词三重匹配（只看 text part——工具折叠块不高亮、不参与定位）。**回车/↑ = 更早的命中，↓ = 更新的命中**（循环、n/N 计数；08-05 收尾时修正 ↑/↓ tooltip 与两处注释文案方向写反的笔误，行为未动）。ChatMessage.vue 新增可选 `highlight`/`highlightActive` prop（不传零影响其他页面），高亮在 md 渲染（html:false 已转义）之后做标签感知替换、只碰标签间纯文本。
- **全量加载 + 分页 bug 根修**：打开会话即 `before=start` 链式向前翻完所有页（删「加载更早」按钮）。根因：前端原用 `cursor=N` 续页，而服务端 paginate 协议是首页 cursor=0、后续必须 `before=start`——cursor=132 时 slice(132)=空数组，132 条永远只显示尾页 80 条。修后实测 132/132 全量可见。
- **验证**：`npm run build`（vue-tsc+vite+server）全过；tsx 直调服务实测角色过滤/通配符字面化/空词空返回。08-05 收尾线上核验：8790 已于 13:47 重启（携新端点，无重启遗留）——工具专属词 `tbliXPMNN3`/`DatabaseSync` 实测 0 命中、正文词正常命中；dist server bundle 含 `/weixin/search`、client chunk 含 `hl-now`。
- **改动 5 文件，deploy 树与 dev 仓 `/Users/gao/Code/StandCode/areco/` 已逐字同步、均未 commit**：WeixinView.vue、ChatMessage.vue、services/weixin-sessions.ts、controllers/weixin.ts、routes/api.ts。**下次向 deploy rsync/部署前先在 dev 仓 commit 这 5 个文件，否则搜索功能会被旧产物覆盖。**

### 2026-08-01 Hermes：角色统一 + 新建会话固定模板 + 自动保存
- 高律师令：角色统一为 Caller/Thinker/Worker（快速/重活 Worker 退役，重活并入 Thinker=kimi-k3）；新建会话去掉角色模式只留模板；角色设置改完自动保存（删保存按钮）
- 改动（dev 仓 commit）：SpawnDialog.vue 重写为纯模板；SettingsView.vue 角色砍 3 行+@update:value 自动保存+删新建会话模式选项；ui.ts 默认 spawnMode=template 且不再读服务端残留键+删 setSpawnMode；useSpawnWorker.ts HANDOFF_ROLES 砍两档
- 服务端：PUT /api/standcode/defaults 清 fastWorker/heavyWorker+thinker 锚 kimi-k3（写 deploy config.json 即时生效，无需重启）
- **关键教训：8790 服务真身是 StandCode-deploy/areco（部署副本），不是 dev 仓！前端 build 后必须 rsync dist/client 到 deploy 才生效；vite build 须在仓根跑（monorepo）**
- 验收：bundle grep 旧字符串 0 匹配；8790 实测吐新 chunk；config 三向回读一致


### 2026-08-01 kimi 对话模式空白根治：历史恢复必须启动前钉死原生会话 id（Fable5，commit 76ffc87）
- **报障**：kimi 卡片对话模式一直空白。根因链：用户走「历史→kimi→恢复」，api.ts 只传 `extraArgs:['-S',id]` **不传 resumeAgentSessionId**→卡片 agentSessionId=null→kimi `-S` 续写的是旧 wire.jsonl（birth 在本卡启动前 80 分钟）→locate 时间窗认亲（startedAt±60s）永远排除它→transcript 永远 exists:false。日志实锤：locate 每 750ms 双行刷屏「未找到」（ff490705）。
- **修法（commit 76ffc87，3 文件 +40）**：① historyResume kimi/codex 传 `resumeAgentSessionId`，spawn 对非 workbuddy harness 也 `bindAgentSession`（复用重复绑定守卫）；② restart(resume) kimi/codex 从定位文件推出 sid 后回写绑定（否则恢复换 epoch 后同样丢档）；③ codex 附带修：resume 用**同一 session id 回放历史写新 rollout**（磁盘实证 1 id×4 文件），locate 同 id 多文件旧序取最旧=恢复后冻结，改为取最新 + 运行中缓存命中 epoch 前出生文件视为陈旧重扫。
- **验证**：211 测试全过、typecheck 过；staged 内容在临时 worktree 独立编译过（工作区满是并行 WIP，用 `git apply --cached` 选择性提交，**P2-10 退避/harness 字段/ENOENT 降噪等他人未提交 hunk 一律未动**——其中 agent-transcript.ts 有一个我的+P2-10 熔合 hunk 是手拆的）。存量 6 卡（qclaw×2/workbuddy×2/claude×2）transcript API 全部有内容。
- **部署**：deploy 分支 ff 到 76ffc87、deploy 树已 build。因本会话自身跑在 areco pty 里（kickstart=自杀），走 detached 脚本 `data/deploy-restart-verify-20260801.sh`：等全卡空闲（≤30min）→kickstart→API 恢复 kimi 历史会话 session_e433091e（用户被删卡片的原对话）→验证预绑定+transcript 非空，结果写 `data/logs/deploy-verify-20260801.log`。
- **遗留**：reasonix historyResume 走交互 `--resume` 选择器无法预置 id，同样的时间窗洞理论存在；本机无任何 reasonix 会话数据，未盲修。kimi 二进制 08-01 11:42 自更新过，本次空白与其无关（wire 格式未变）。
- **教训**：凡「原生恢复续写旧文件」的 agent（kimi wire 追加、codex 同 id 换文件），绑定都不能靠时间窗事后认亲，必须在 spawn/restart 时把确定性 id 钉进卡片。

### 2026-07-31 设置页重排补记：src 改动实为本会话（Hermes 微信房）所作，已入 git（Hermes）
- **订正上条**：上条称「本轮零改动零提交」是从接力房视角——实际 src 重排（SettingsView.vue 两 patch：Agent 模板 n-card 从 StandCode 默认角色上方移到对话模式下方）由本会话 11:05–11:10 完成并跑 `npm run build`；11:10:59 接力房提交 e8220dd（角色模式 handoff）时把该 hunk 捎带入 git，故工作树==HEAD、无独立 commit。
- **终态验证**（本会话实测）：dist/client SettingsView-CCE1I1b7.js 渲染序 对话模式<Agent 模板<输入诊断；8790 HTTP 拉取 chunk 与磁盘 MD5 一致 = 线上已生效，硬刷可见。
- **教训**：共库并行期 `git status -- <file>` 无 diff ≠ 没改上，先 `git log -1 --format=%ci -- <file>` 查是否刚被别人捎带提交；两个 Hermes 会话同接一条微信指令时，完工后先看 PROJECT.md 是否已有对方条目，补订正不覆盖。

### 2026-07-31 设置页「Agent 模板移到对话模式下方」= 现状已满足（Hermes）
- **经过**：高律师 11:0x 令把 Agent 模板挪到对话模式下面。排查发现 8790 一直在吃**旧 dist**（src 旧树 `areco/web/`，板块顺序 Agent模板在对话模式上）；11:10 并行接力会话从 `packages/client` 重跑 `npm run build`，新产物上线后实页顺序已为 系统→StandCode默认角色→对话模式→**Agent模板**→输入诊断，无需我再改。
- **架构定谳**：areco 前端源码 SoT = `areco/packages/client/`（git 跟踪，e271049 起）；`areco/web/` 旧树 07-31 上午已被移除——**别再读/改 web/，看到即 stale**。构建 = areco 根 `npm run build`（typecheck+vite+build-server），产物 `areco/dist/client`，纯前端硬刷生效无需重启 8790。
- **本轮零改动零提交**（并行会话 WIP 满工作区，不抢 commit）。

### 2026-07-31 「＋新建会话→＋worker」接力验收（Hermes）
- **前情**：codebuddy 会话 f8a03c79（handoff/f8a03c79-….md）实现角色模式下「＋ 新建」按钮直拉 Worker（不弹 SpawnDialog、无 Thinker 选项、不二次确认）；spawnMode 迁入 ui store（服务端 SoT，GET/PUT /api/ui/prefs，跨设备生效）。会话在收尾验证时被打断。
- **本轮验收结论（全绿）**：client vue-tsc ✅、server tsc ✅、vite build ✅（dist 10:50 已上线，硬刷即生效，无需重启 8790）；`/api/ui/prefs` PUT→GET→config.json 三向回读实证（8790 进程 08:18 起已含服务端 SoT）；SettingsView 无残留 spawnMode 本地 ref。
- **未提交，勿抢**：工作区 10:58–11:01 有**并行会话**在同一批文件上加「角色模式 handoff 只给 用 worker 接手」（SessionSidebar/DashboardView/SessionCard/useSpawnWorker/controllers handoff role）。同一功能族仍在施工，commit 留给该会话整体提，避免切碎 + 撞车。外来 WIP（heavyWorker/deleteGroup/pathGroups/删确认弹窗/SpawnDialog 改下拉）与本功能无关，提交时勿混入。
- **改动清单（待提交）**：client api.ts / stores/ui.ts / main.ts / SettingsView.vue（spawnMode 3 hunk，heavyWorker hunk 除外）/ SessionSidebar.vue / DashboardView.vue / composables/useSpawnWorker.ts（新）+ server config.ts ui 白名单 hunk + controllers handoff-role。

### 2026-07-31 小屏导航栏修复（Hermes）
- **问题**：iPhone SE3（375px）顶部导航栏变"两行"——实为 brand+nav 超宽后 flex 压缩 nav-link，CJK 两字标签（会话/任务…）逐字竖排。
- **修法**：`packages/client/src/App.vue` ① .nav-link 加 `white-space:nowrap + flex-shrink:0` ② 新增 ≤520px 媒体查询（header padding 10px、字号 12.5、nav 可横滑兜底）。commit c858881（StandCode 仓）。
- **部署**：`npm run build` 即生效，**无需 kickstart 8790**——koa-static 按请求读盘 + index.html no-store；在线 pty 会话（当时 Fable5 在跑）零中断。
- **验证坑**：Chrome headless `--window-size=375` 实际最小视口 500px，模拟不了 SE3；要小屏真实几何用 CDP `Runtime.evaluate` 量 getBoundingClientRect，或直接要真机截图。
- **调试残留**：调试完记得杀 headless Chrome（当时挂 9222 端口，已杀）。
