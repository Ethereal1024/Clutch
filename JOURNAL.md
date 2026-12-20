# 事实作者化：把"谁的会话在跑"从推理改成查表

> 目标：让窗口里每一个真假判断都由**做出那个动作的人**说出，UI 只是它的投影。
> 基线：HEAD `d8435fb` + `ui/src/host/journal.ts`（第 0 步已落地）。
> 本文件是这次重构的计划与进度；做完即删，不留没人读的计划。

---

## 0. 为什么不是"更好的聚合表"

上一版方案是 `SlotState`：一张由六路信号合成、带文档的聚合表。它仍然是**推理**——只是把六个猜测搬到一个屋子里开会，仍然要在"页面静默 45s"和"服务端真死了"之间投票。

真正的病在变量语义：`apiBase` / `busy` / `claimed` 每个都同时是**传输状态**和**语义结论**。

| 变量 | 它真的表示的 | UI 用它的断言 |
| --- | --- | --- |
| `apiBase` | 一个 base URL 指针 | "我有会话" |
| `busy` | 最近一帧 `execution_status` | "turn 在跑" |
| `claimed` | 某个进程持有 `.clc` 的 OS 写锁 | "另一个窗口在跑" |

于是每个观测者都必须自己把信号翻译成结论：SSE 静默、watchdog 的两窗、后台 tab 的第二个 EventSource、hop 结束、`run:state` 的 fetch 失败、模型流重试——六条独立路径，各自下结论，没有仲裁者。用户看到的"断连 → 自动重连 → 又说你没有权限"是这个拓扑的必然后果，不是三个 bug。

## 1. 不变量

| # | 规则 |
| --- | --- |
| U1 | **一个事实一个作者**，且只有作者能回答它；`writer()` 只交出该作者的那一条通道，"替别人发言"没有拼写方式 |
| U2 | **结论不独立存在**：UI 上每个词都是某个事实的纯函数投影，没有 UI 元素拥有自己的检测器 |
| U3 | **不确定不是结论**：没听见就是 `null`/`unheard`，沉默不得升级成死亡；只有作者执行的转换能说"结束" |

## 2. 五通道事实表（已冻结，见 `ui/src/host/journal.ts`）

| 通道 | 作者 | 动作 | 因果（作者能自己命名） | 身份 |
| --- | --- | --- | --- | --- |
| `viewer` | `page` | watching / away | shown / hidden / frozen / resumed / unloaded / restored | — |
| `hop` | `tunnel` | dialing / up / down | opened / closed-by-us / closed-by-peer / closed-by-wire | where, detail |
| `turn` | `loop` | opened / stepped / closed | user_message / step / final | status（**引**日志的 final） |
| `binding` | `session` | bound / unbound | claimed / replaced / released | session, where |
| `claim` | `lock` | acquired / released | run / released / expired | session, slot, project |

必须身份：`binding:bound` 带 session；`claim:acquired` 带 session + project；`turn:closed` 带 status。词汇里没有 lost / dead / failed / unknown，`TURN_STATUS` 里的 `error` 只能作为日志的引文出现。

## 3. 进度

- [x] **第 0 步 — 定义事实**（完成）：`ui/src/host/journal.ts`（作者表 / 封闭词汇 / epoch 单调 / fold / subscribe / 冻结的表），`ui/journal.js` 就地构建，`tests/journal.test.js`（136 项）+ `tests/journal-authors.test.js`（58 项宪法测试：表逐字固定、结论词不得进入 act/cause、导出面封闭、`writer("x")` 只能出现在 `SITE[x]`、renderer 不得构造 journal）。
- [x] **第 1 步 — 锁记录命名会话**（完成）：`project_lock.OWNER_FIELDS` 增 `session`；`agent/server.py` 的 `--session-id` 写进 `set_lock_context`；`agent/supervisor.start_session` 先产 id 再拼 cmd。`tests/project_lock_test`（+2 项：`session` 随记录出现 / 无名记录不提 `session`）与 `tests/supervisor_test`（argv 末尾 `--port 0 --session-id <sid>`、`record["session"] == sid`）全绿，`lock_reconcile_test`、`claim_watch_test` 行为不变。
- [x] **第 2 步 — 客户端从"裁决"改成"查表"**（完成）：`ui/src/host/claim-owner.ts`（纯函数 `claimOwner(record, known)`，只认 `session`，对 pid/start/hostname/port 一律不读）与其 `tests/claim-owner.test.js`（0 处依赖内核/文件/时钟，含"端口相同也不算我"的陷阱用例）；`host-core.settleClaim` 首分支 `ours`（`boundSessions()` 由 `windowBackends` 投影），`tests/host-core.test.js` 新增"自己的会话优先于 pid/hostname 推理"三条断言；`project.ts` 用 `ownClaim()` 记住"ours"这一答案，药丸从"帧的读数"改成"宿主答案的投影"（重连重发帧不会把药丸再点亮），`tests/claim-pill-test.js` 钉住。`scripts/sync-android-host.sh` 的 `UI_NODE` 增 `claim-owner.js`。
- [x] **第 3 步 — 五作者接线**（完成）：五个作者各在自己的 SITE 文件里说话（表见第 6 节）；`journal:now` 是页面唯一的提问通道，`journal:fold` 是 host 唯一的推送；preload 方法名 `foldOf`；安卓宿主同一条路（`android/host/src/android-host.ts` 与桌面共用 `host-core` 的 journals）。
- [x] **第 4 步 — 删除二手叙述者**（完成，两处按理由延后，见第 7 节）：conn-lost 整条叙事（模块 629 行 / modal / exit-note / `sseDegrade`）、retry chip、SSE 的两个静默窗结论全部删除；页面现在只画 fold + 跟随 `onBaseChanged`。
- [ ] **第 5 步 — 真机验收**（本机无设备/ADB，改为交付“临时日志上传补丁”并入下一个 release，见第 8 节）

### 为什么顺序是这个顺序

"另一个窗口在跑"这句话今天删不掉：药丸的判据要换成"这把锁属于哪个会话"的**查表**，而查表要求锁记录先带上会话身份。先删药丸，等于把"另一个窗口在跑"换成"谁都能写"。

而身份离我们已经只差一步：锁记录里本来就有 `port`（`project_lock.set_context` 由会话自己写入），客户端也已经持有每个 slot 的 `sessionId` + `sessionPort`。端口能回答"是不是我这一路的会话"，但端口不是身份——会话死了端口会被别人复用。所以第 1 步把真正的身份 `session_id` 写进记录。

---

## 4. 第 1 步：锁记录命名会话

**改哪里**

| 文件 | 改动 |
| --- | --- |
| `agent/core/project_lock.py` | `OWNER_FIELDS` 增 `session`：记录说出"哪个会话"（id），而不只是"哪个进程"（host, pid, start） |
| `agent/server.py` | 新参数 `--session-id`，进 `set_lock_context(session=…)`，随每次写记录落盘 |
| `agent/supervisor.py` | `start_session` **先生成** `session_id`，再拼命令行（`--session-id`），`spawn(session_id, spec)`——今天的顺序是先拼 cmd、后 `uuid` |

**为什么是"先生成"**：`spawn(uuid.uuid4().hex[:12], spec)` 在命令行拼好之后才拿到 id，所以子进程无从知道自己是谁。把生成提到拼命令行之前，id 才是会话自己的名字，而不是 supervisor 的记事。

**验收**

- `python3 -m tests.supervisor_test`：子进程 argv 带 `--session-id <sid>`；`/api/session/start` 返回的 `session_id` 与 argv 里的相同；起一次 run 后 `.clc` 的记录 `session == sid`（与既有的 `claim_pid` / `claim_start` / `port` 三条断言并列）。
- `python3 -m tests.project_lock_test`：`owner_summary` 仍是 `OWNER_FIELDS` 的子集，`session` 随记录出现。
- `python3 -m tests.lock_reconcile_test`、`python3 -m tests.claim_watch_test`：reclaim/witness 不看 `session`，行为不变。

## 5. 第 2 步：客户端从"裁决"改成"查表"

**新增** `ui/src/host/claim-owner.ts`——纯函数，不读 fs、不读 `/proc`：

```
claimOwner(record, known) -> { holder, session, slot }
  holder: "mine" | "unknown"
  // mine  = 记录里的 session 是我这个客户端手里某个 slot 的会话
  // unknown = 记录没名字、名字不是我认识的会话、或没有记录
```

`known` 是 `windowBackends` 的投影（`{session, slot, winId, remote}`）。它回答的是一个**只有客户端能答**的问题："这把锁是不是我自己的会话拿的"——不需要 pid、不需要 `claim_host`、不需要问内核。

**`host-core.settleClaim` 加首分支**：记录里的 session 属于本客户端 → `verdict: "ours"`，带上 slot 与 winId，不 reclaim（自己的会话不是孤儿）。之后那六个 verdict（elsewhere / live / unknown / doubt / reclaimed / kept）只剩"别人的锁"这一种情形，pid 推理的用武之地缩到它真正能回答的范围。

**验收**：新增 `tests/claim-owner.test.js`（纯函数：认识的名字 → mine，不认识/缺字段 → unknown，绝不出现"另一个窗口"这种结论）；`tests/host-core.test.js` 的 settleClaim 段加 ours 分支。

**落地结果（已做）**

| 文件 | 结果 |
| --- | --- |
| `ui/src/host/claim-owner.ts` | 导出面只有 `claimOwner`；`known` 是数组（`{session, slot}`），非对象/非数组/垃圾项一律退化成 unknown；记录无 `session` 时连名字都不回声（`session: null`）；`holder` 的字面量集合只有 `mine`/`unknown` |
| `tests/claim-owner.test.js` | 35 项。除形状/纯函数（无 `require("fs")`、无时钟、无 `procstat`/`os.hostname` 调用、不改输入、冻结输入可跑）外，专门钉住**端口陷阱**：记录的 `port` 与某个绑定相同而 `session` 不同 → 仍然 unknown；只有 pid/start/host/port 没有 `session` 的老记录 → unknown |
| `ui/src/host/host-core.ts` | `boundSessions()` 把 `windowBackends` 投影成 `{session, slot}`；`settleClaim` 第一句就是 `claimOwner(rec, boundSessions())`，`mine` → `{verdict: "ours", session, slot}`，**在任何 pid / hostname 判断之前**（自己的会话重启后留下死 pid，不会因此被当成孤儿回收）。注释里写明这条优先级的原因 |
| `tests/host-core.test.js` | "自己的会话"三条：记录 `claim_host` 是别的机器也给 `ours`（在哪跑不属于"是谁"）；记录进程就在本机活着也给 `ours`（查表优先于进程表）；名字不认识 → 落回 `elsewhere`（没有捷径） |
| `ui/src/renderer/project.ts` | `settledClaims` 从 `Set` 变成 `Map<claim 身份, verdict>`：`ownClaim()` 记住"ours"，`clutch:project-claim` 里 `setClaimed(!!d.claimed && !mine)` —— 药丸从"帧的读数"变成"宿主答案的投影"，并且**扛得住重连**（状态帧每次连接都重发 `running_elsewhere`，没有这份记忆就会把药丸再点亮，正是现场顺序"断连 → 重连 → 另一个窗口在跑"）。`ours` 分支不 reload（什么都没结束） |
| `tests/claim-pill-test.js` | 新增 4 项：`ownClaim` 用与提问相同的身份键；verdict 与 claim 一起被记住；`ours` → `setClaimed(false)` 后 `return`；该分支排在 reclaim 分支之前 |
| `scripts/sync-android-host.sh` | `UI_NODE` 增 `claim-owner.js`（`host-core.js` 现在 require 它，`tests/android-assets.test.js` 的"require 到的模块必须随包发出"就是这条棘轮） |


## 6. 第 3 步：五作者接线

每个作者只在自己的文件里说话（宪法测试的 `SITE` 表，已按真实归属修正）：

| 作者 | 文件 | 事实 |
| --- | --- | --- |
| `page` | `ui/src/host/main.ts` | 页面自报的 visibilitychange / freeze / pagehide，经 IPC 转发 |
| `tunnel` | `ui/src/host/ssh-tunnel.ts` | 隧道自己拨号、自己关socket |
| `loop` | `ui/src/host/run.ts` | 日志里那条 durable 线（opened / stepped / closed） |
| `session` | `ui/src/host/host-core.ts` | `windowBackends` 的绑定，会话 id 由会话自己说 |
| `lock` | `ui/src/host/run-session.ts` | 自己 POST `/api/run/state` 拿锁、续租、释放 |

每个 slot 一个 journal（`createJournal({ of: slotKey })`），host 把 `fold()` 作为**唯一**推送（`journal:fold`）发给页面；页面不再有第二个 EventSource、不再有自己的 watchdog。

**验收**：`tests/journal-authors.test.js` 的扫描必须仍然绿（`writer("x")` 只在 `SITE[x]`）；新增 `tests/journal-push.test.js` 钉住"一次 emit → 一次推送 → 一次重绘"。

**为什么必须一次做完（下一轮的第一条纪律）**

journal 只接一个作者时，页面上就同时存在两套叙述：旧的帧仍在说，fold 里只有五分之一。这正是 U1 反对的局面——同一事实有两个叙述者，而其中一个还是"部分真相"，比两个完整的猜测更难查。所以第 3 步的原子单位是"**五作者 + 页面只画 fold**"：在页面开始渲染 fold 之前，不要把 `journal:fold` 接到页面上（推送通道可以先建，但别让任何 UI 读它）。

**结构性决定（下一轮的起手式，已确认约束）**

1. **journal 在哪里被创建**：宪法测试只允许 `createJournal(` 出现在五个 SITE 文件里。`ui/src/host/host-core.ts` 是唯一同时满足"两个 shell 共用"（桌面 `ui/src/host/main.ts` + 安卓宿主）与"持有 `windowBackends`（slot 的出生与死亡）"的 SITE 文件，所以每个 slot 的 journal 在那里创建（`createJournal({ of: slotKey })`），`session` 作者也在那里说话。**不要在 `main.ts` 里创建**：安卓宿主有自己的 `main`，那样手机端根本没有 journal。
2. **其余四个作者怎么拿到 journal**：不能 `require("./host-core")`——它是工厂、没有单例，且 `run-session.ts` 本来就是由 `main` 注入依赖的。走注入：`deps.journalFor(slotKey) -> journal`（`main` 把 `hostCore.journalFor` 传下去），每个作者在自己的文件里写 `journal.writer("tunnel")` —— 字面量仍落在 `SITE[x]`，扫描才守得住。
3. **`ssh-tunnel.ts` 目前是模块级单例**（不是工厂）：它需要一个最小的注入点（现有代码里有 `keepPrimaryHop/adoptPrimary` 这类"宿主告诉隧道一件事"的写口，照那个样子加一个 `setJournalSource(fn)` 即可）。**不要让它 require host-core**：`host-core → executors → ssh-tunnel` 已经是一个方向，反向依赖会成环。
4. **`turn` 作者的边界**：`run.ts` 只从 durable 行说话（opened / stepped / closed），`turn:closed` 的 `status` 必须是日志里那条 `final` 的**引文**，不是 loop 自己的判断——这是 `TURN_STATUS` 只有三个值（completed / cancelled / error）的原因。


## 7. 第 4 步：删除二手叙述者

删掉的东西（每删一处跑一次相关测试）：

| 位置 | 今天在猜什么 | 处置 |
| --- | --- | --- |
| `ui/src/renderer/conn-lost.ts`（整文件，629 行） | 六个调用点共用一个漏斗，先把 base 扔掉再修 | **已删**；连同 modal、exit-note、`ui/index.html` 的出口与 `tests/conn-lost-modal-test.js` |
| `ui/src/renderer/sse-stream.ts` 的两窗 | 流静默两窗 → `connectionLost` / `sseDegrade` | **已删**（`sseDegrade`/`sseSilentWindows`/`sseErrorsSince`/`SSE_ERROR_WINDOW_MS`）；watchdog 只剩 heal + `reconnectSSE()` |
| retry chip（`setRetryNote` 那条通道） | `fetch failed — retrying (n/…)` | **已删**（整条通道，含 DOM 与测试） |
| `ui/src/renderer/backend-lifecycle.ts` 的 `onEnd` | hop 结束 = 会话没了 | **已删**该结论；现在只做三件事：`refreshHopMirror()`（`info.lost === false` 提前返回）→ `unwatchAll()` → `fsIsOpen() && refreshPicker()` |
| `ui/src/renderer/render-events.ts` 的失败分支 | fetch 失败 → `connectionLost` | **已删**该结论；改写成 inline `addEvent` / `notice`（`run failed: ` 前缀保留在 L412） |
| `ui/src/renderer/stream-view.ts:209-284` 的 `claimed` / `readOnly` | 从帧里推断“谁在跑” | **保留，但已不是猜测**：`claimed` 是 host 对 `clutch:project-claim` 的回答（`ownClaim`），`readOnly` 是 open 自身的动作 → 该行以“已是投影”收口 |
| `ui/src/renderer/slots.ts` 后台 tab 的第二个 EventSource（`watchTab`） | 同一会话的第二个叙述者 | **暂不删**（理由见下） |
| `ui/src/renderer/titlebar.ts` 的 `runBlocked` | 两处“能不能跑”的猜测 | **保留**：它等的是用户动作的结果，不是状态推断 |
| `ui/src/renderer/project.ts` 药丸点击 | 点击 = reload + 自动 `drive()` | **保留**：用户动作；药丸的**状态**已在第 2 步改成宿主答案 |
| `ui/src/host/host-core.ts` 的 `boundSessions` + `settleClaim` | 六 verdict 表 | 第 2 步已收到只剩“别人的锁”一情形 |

**为什么 `slots.ts` 的 `watchTab` 还不能删**

`turn` 通道今天只覆盖 running / ended 两种状态，而**权限等待（needsInput）没有作者**：`run.ts` 只从 durable 的 `.clc` 行说话，权限询问不是 durable 行。删掉第二个 EventSource 会让后台 tab 上“等你回答”的那个点静默消失——那不是删掉一个猜测，而是删掉一条事实的唯一来源。正确顺序是先扩 `turn` 词汇（或新增一个 `ask` 作者），再删这一路。

**为什么 `stream-view` 的 `claimed` / `readOnly` 不删**

它们已经是查表的投影（host 的 `ownClaim` 回答 + open 自己的动作），不是“帧的读数 + 按钮置灰”那套推断。第 4 步要删的是**第二条推断路径**，不是删掉所有读这两个词的地方。

替代它们的是 fold 的投影：`hop` 为 `down` 且 `cause` 是作者自己命名的原因时说那一句；`binding` 为 `null` 时说"还没听见"，不说"丢了"；`turn` 的开合来自日志；`claim` 等于自己 → 根本没有"另一个窗口"这个词。

**删除顺序**：先让 fold 覆盖某一路（第 3 步投好、页面已经在画它），再从这张表里删对应那一行；反过来删会留下一段时间里"没人说"的空白，空白又会被剩下的观测者拿去猜。第 2 步改药丸的**判据**（不是删药丸）就是这条纪律的第一次应用：判据换成查表之后，"另一个窗口在跑"这句话只剩它唯一站得住的情形。

## 8. 第 5 步：验收

- 单元：`node tests/journal.test.js`、`node tests/journal-authors.test.js`、`node tests/claim-owner.test.js`、`node tests/host-core.test.js`、`node tests/host-built.test.js`，以及 `node tests/*.test.js` 全绿（本机 `bash tmp/runall.sh`：`passed=58 failed=0`，其中 1 条是本节的临时补丁测试）。
- Python：`python3 -m tests.project_lock_test`、`tests.supervisor_test`、`tests.lock_reconcile_test`、`tests.claim_watch_test`。
- 真机剧本（需要设备）：息屏 5 分钟 → 回前台，页面**不出现** `fetch failed` 重试条、`Connection lost` 弹窗、"another window is running" 药丸；loop 在息屏期间从 step1 继续到 step16，`.clc` 的 `final` 落盘。**本机没有设备也没有 ADB，这一条不在本机执行。**

### 8.1 临时补丁：把手机端的日志送到远端主机（下一个 release 出厂，验收后删除）

要读的现场全在手机沙箱里，而没有线就没有 logcat。手机在口袋里唯一还通的线是隧道，所以补丁让**手机自己把日志通过隧道追加到远端主机**。

手机侧有三份日志，正好是三段时间线：

| 文件 | 谁写 | 里面有什么 |
| --- | --- | --- |
| `~/.clutch/tunnel.log` | 引擎（`ui/tunnel-core.ts` 的 `tunnelLog`） | 每一步 hop、ladder 的每次尝试、run 的失败句 |
| `filesDir/boot-trace.log` | 引擎启动（`android-host.ts` 的 `trace`） | 这次进程活起来了吗、卡在哪一步 |
| `filesDir/diag.log` | **新增**，Kotlin 壳（`Diag.kt`） | 原本只有 logcat 能读的行：`[wake] CPU held/released`、`engine exited`、引擎退出码 |

- `android/app/src/main/java/io/clutch/mobile/Diag.kt`：`Log.x` + 一行落盘（512 KB 封顶，超了保留尾部 256 KB，写失败吞掉——诊断永远不能成为 app 死掉的理由）。`TunnelService.kt` 的 5 处与 `NodeEngine.kt` 的 1 处改走它，logcat 输出不变。
- `ui/src/host/log-ship.ts`：每 60 s，以及**每次 hop 重新起来时立刻**，把三份文件的**新增字节**追加到远端 `~/.clutch/phone-logs/<hostname>-<本次启动时刻>.log`。一个 app 生命周期一个远端文件（重启不覆盖、不接续）。
  - 只发**整行**：offset 是字节数，半行发过去在远端拼不回来（尾部不满一行就等下一次）。
  - 失败**不推进 offset**：缺网期间写的行在 hop 回来后的第一次 ship 补齐——这正是崩点所在的那段。
  - 首船是大文件的**尾部**（≤256 KB），且从行首开始（跳进去的半个行丢掉，不假装完整）。
  - 唯一前提是**有一条通着的 hop**：先是窗口自己的那条（`tunnelStatus().active`，与 ladder 同一判据），它为假时退到 `listTunnels()` 里仍活着的任何一个（标签页拨的那条也是线，而“窗口的 hop 死了、标签页的还活着”正是报告最需要的那段）。一条都不通就什么都不发，也不写空行。shell 连 exec 能力都没有（既无 `remoteExec` 也无 `listTunnels`）时答 `no remote exec`，与“现在没有 hop”分开——否则读报告的人会去找一条根本不在这个构建里的线。
  - 它不读页面、不做任何判断、不写任何 host 会读的东西：一条从三个文件到一个文件的管道。
- 接线：`android/host/src/android-host.ts`（`createLogShip`；`start()` 起定时器并立刻 ship 一次；ladder 的 `onUp` 里立刻 ship）。桌面不接——桌面本来就能直接读自己的日志。
- 出厂的路径：`scripts/sync-android-host.sh` 的 `UI_NODE` 已登记 `log-ship.js`；`tests/host-built.test.js` 的棘轮 48 → **49**（`android-assets.test.js` 会走 `useUI()` 检查这一行）；`tests/log-ship.test.js`（11 组）钉住 delta / 半行 / 轮转 / 失败不推进 / 尾部起点 / 定时器 / 无 hop / 非主 hop 的退路 / 无 exec 能力。**`.github/workflows/release.yml` 不需要改**：`verify` 关卡的 `node tests/host-built.test.js` + `node tests/android-built.test.js`（L119–120）已经覆盖它，`android-apk` job 用同一个 sync 脚本装配 APK。
- 远端怎么读：
  ```
  ssh <host> 'ls -t ~/.clutch/phone-logs | head -3'
  ssh <host> 'tail -f ~/.clutch/phone-logs/<那个文件>'
  ```
  验收剧本对照：`tunnel.log` 里 `[ladder] hop lost` → `[ladder] attempt N` → `[ladder] hop back`；`diag.log` 里 `[wake] CPU held` / `released` / `engine exited`；`boot-trace.log` 确认这次活起来没重来。
- **删除条件（写在这里，因为没人会记得）**：真机验收通过后的那一轮，删 `Diag.kt`（连同 `TunnelService.kt` / `NodeEngine.kt` 的 6 处调用恢复成 `Log.x`）、`ui/src/host/log-ship.ts` 与 `android-host.ts` 的接线、`UI_NODE` 的一行、`tests/log-ship.test.js`，棘轮 49 → 48。（已在 §28 执行完毕：含 `RuntimeDiag.kt` 一并删除，当前棘轮 52。）`MainActivity` 的引擎错误页不改：引擎根本没起来时 shipper 也不存在，那一页写的 `adb logcat` / `filesDir/tunnel.log` 仍是唯一的路。
- **本机无法验证的**：Kotlin 只由 release 的 `android-apk` job 编译（本机没有 gradle/SDK），所以 `Diag.kt` 的第一次编译检查发生在 CI 的 `assembleDebug`。


## 9. 边界

- 不引入新依赖、不新增构建步骤（journal 走既有的 `npm run build:host`）。
- 页面（`ui/src/renderer/`）永远不构造 journal：它渲染 host 给的 fold。
- 产物 `ui/journal.js` 是 GENERATED，改源不改编译物；`tests/host-built.test.js` 管新鲜度。
- Python 侧只加字段，不动锁的语义（flock/LockFileEx 谁持有、谁能撤销仍归 `lock_reconcile.py`）。

## 10. 冻结这条线上仍然欠的（0.2.14 之后）

写在这里因为下一次真机测试的人不会重新推一遍。那句 `run failed: GET …/api/log: no answer within 60000ms` 不再是"答案被丢掉"，因为 host 自己的 HTTP 预算问 `loop-watch`（`log-client.ts` 的 `call()`、`run-session.ts` 的 `fetchJson` / `leasePost`，判定统一在 `loop-watch.suspensionHeld`）。

**第三次真机测试（0.2.13）实测：预算修复一次都没触发。** 两段冻结 8m57s / 6m37s，两次恢复的瞬间顺序完全一样（`~/.clutch/phone-logs/phone-659a55-2026-12-09T04-48-57-108Z.log`）：

```
[hop] ok                          ← hop 活着
[forward] forwardOut failed: (SSH) Channel open failure: Connection refused   ×2
[run] slot …: run state not reported (fetch failed)
[run] run failed: fetch failed                      05:12:34.497 / 05:21:07.822
[backend] slot … session …: the supervisor no longer holds this session; re-establishing   (+331ms)
[forward] … 新本地端口                                                          (+534ms)
```

0.2.13 的两句 note（`the app was not running for …`）计数为 0：失败是**立即返回的 `ECONNREFUSED`**，没有静默可计费，`suspensionHeld()` 无从下手。而且判死早于救援——`run failed` 比 `re-establishing` 早 331ms，用户看到的就只有 `fetch failed`。

**算术（已定案的事实，别再推一遍）**：`agent/api/run_state.py:67 LEASE_MS_DEFAULT = 120_000`（MIN 100 / MAX 600_000），host 每次请求都续；冻结 >120s → lease 失效 → `drop_expired_claim` → child `/api/health` 的 `in_flight` 变 false → supervisor 回收。`agent/procmgr/supervise.py:52 STALE_S = 300.0` 是 supervisor 自己的窗口，但 `agent/supervisor.py:393 _stale()` 本来就会**先问 child**（"静默是提问不是判决"），所以瓶颈是 **120s 的 lease**，不是 300s。

0.2.14 修的两条（都不改远端协议）：

1. **传输失败不等于 turn 失败。** `ui/src/host/main.ts` 的 `redriveAfterOutage`：只对 `unreachableSession(err)`（有 status 就是 session 的裁决，不重试）→ 清 `inst.driving`（否则 `ensureRunInstance` 会复用死在旧 base 上的实例）→ `dropSlotForward` → `ensureSlotBackend` → `ensureRunInstance` → 读 `run.state()` 的 phase，由 `resumeMove` 决定 `drive()`（phase 非 idle，**turn 还开着，不能重复写 user_message**）还是 `run(task)`（idle），一次为限，失败回吐原错误。`run:drive` 与 `run:run` 两个入口都接。
2. **`joinSocket`（`ui/src/host/tunnel-net.ts`）。** 两条 forward 都是 `sock.pipe(stream).pipe(sock)`——管道不拥有两端：远端被回收后往死通道写，`EPIPE` 是**进程级事件**（`Channel.ondata`），请求自己的 socket 却还开着没人读。现在两端 wired，一头 error/close 两头 destroy：EPIPE 变成那个请求自己的失败。
3. 顺带把 note 措辞从 `the app was not running` 改成 `the engine was not running`：实测证明冻的是 JS 引擎拿不到 CPU（冻结窗里连 5s 一次的 `[hop]` 都没有，恢复时 socket 仍开、`CHANNEL_DATA` 一次性到达），不是 app 不存在。

仍未做：

1. **要不要把远端 liveness 的依据换成"连接还活着 / 可 re-attach / 日志在盘上"**——这是一个协议决定，未定案，别顺手改。它能让 120s 之后干脆不回收，比客户端每次重绑更省事，但也意味着一个真的死掉的会话会一直被当成活的。
2. **冻结机制仍未定性**：唤醒锁确实持着（`[wake] CPU held`，之后无 `released`），但 wakelock 挡不住 Cached Apps Freezer（`cgroup.freeze`），Doze 明确忽略 wakelock，OEM 冻结名单也不理前台服务；日志里没有 battery/ActivityManager/freezer 行。要定性只能靠用户侧 `adb logcat -s ActivityManager TunnelService`。
3. **真机复验只能由执行侧触发**（后台 + 亮屏 + 其他 app 前台 ≥6 分钟）：本机没有设备也没有 ADB，`~/.clutch/phone-logs/` 的日志是唯一的现场。0.2.14 的验收判据：恢复后出现 `[run] slot …: the engine was not running for <X>: the session it was using was reaped; re-binding and resuming the turn` 与 `the turn was resumed after the outage`，且 run 不再以 `fetch failed` 结束。

## 11. 0.2.15：手机那条 shell 第一次真的接上恢复

### 改了三条

1. **`ui/src/host/outage.ts` 是唯一实现**：`unreachableSession` / `resumeMove` / `classifyFailure` / `redriveAfterOutage` / `RECENT_SPAN_MS = 120_000` 从 `main.ts` 抽出来，桌面 shell（`ui/src/host/main.ts`）与手机 shell（`android/host/src/android-host.ts`）共用。恢复顺序不变：算 why → say → `inst.driving = false` → `dropForward` → `rebase` → `ensure` → `fresh.driving = true` → `resumeMove(await fresh.run.state())` → `drive` / `run` → `say("the turn was resumed after the outage")`；只试一次，只对传输失败。
2. **第四次真机测试失败的根因就是这个**：0.2.14 的 `redriveAfterOutage` 只写在桌面 shell 里，手机那条 `run:start/step/drive/run/state` 的 catch 全是自拼 `{ok:false, error, code}`。现在五处都走 `runFailure()`（与桌面同形，含 `owner`——`runFailure` 站点数 4 → 5），`step` / `drive` / `run` 三个入口接 `redriveAfterOutage`，`ensureRun` 的「会话不可达 → `dropSlotForward` + `ensureSlotBackend` → 重建实例」从一次性 claim 变成可重试的一次重建。
3. **门禁可观测性**：`[bootstrap]` 那行现在连 `installedVersion=<远端 VERSION 前 24 字符>` 与 `installedStrategy=` 一起打。上一轮对着 `installed=false` 只能靠推，就是因为这行只说了真/假。

### 这次真机日志定下来的三件事（不是猜的，别再推一遍）

**A. 前台断连没有一次是「后台冻结」。** 每次 `[run] run failed: fetch failed` 的同一秒，远端 `/tmp/clutch-server.log` 都有 `[supervisor] SIGTERM, shutting sessions down`，紧接着会话自己写下 `the host released this session while the run was in flight`——就是用户重进后看到的那句「未 released」。SIGTERM 来自 `tunnel-bootstrap.ts` 的 `stopServer()`：`pkill -f '[a]gent-supervisor' …; pkill -f '[a]gent-server' …`，整机范围，连正在跑 turn 的会话一起杀。手机自己发的 pkill 在 `tunnel.log` 里有时间戳（`03:59:04`、`04:10:58` …）；`04:04:50` 那次**没有**：同一秒 auth.log 有一次新登录，4 秒后 `~/.clutch-server/agent-server` 被换成 bundle 的二进制——是另一台设备（桌面版）在同一台主机上做它自己的 bootstrap。

**B. `installed=false` 是常态的原因：`VERSION` 一个文件被两个策略轮流覆盖。** `tunnel-bootstrap.ts` 的 `echo ${version} > ${dir}/VERSION` 对 pylibs 和 bundle 是同一句；两个客户端各写自己那份 release 的哈希，对方下次 probe 必然 mismatch → 再装 → 再 pkill。现场证据：`agent-server`/`agent-supervisor` mtime `12:04:54/56`（bundle）与 `agent/` + `VERSION` mtime `12:11:02`（手机）差 7 分钟；`ps` 里手机自己的会话（`--claim-host localhost --claim-pid 10491`）跑的却是 `~/.clutch-server/agent-server`（bundle 的二进制）。这**不是** 0.2.14 的代码造成的（`git diff v0.2.12 v0.2.14 -- agent/ ui/src/host/tunnel-bootstrap.ts` 为空）：0.2.12 时代的日志 7/7 `installed=true`、0 次 pkill，12/10 的日志 4/4 `installed=false`，差别是第二个客户端从 12/9 晚上起常驻同一台机。`auth.log` 里 `Accepted password` 每 ~68 秒一条而手机 ladder 一晚上只有 10 次拨号，是这条的旁证。

**C. 「重进后未 released」是锁回收留下的墓碑。** `12:46:06` 新会话 `cabb45b7e8d8` 起来 → `12:46:09` `[locks] user reclaimed /home/ubuntu/Clutch/keep-backend.clc: its own machine proved the claiming window gone` → 旧会话 `1993b83eb197` 被停，它在飞的 run 写下 `the host released this session while the run was in flight`。手机 `claim_host` 取的是 `os.hostname()`，Android 返回 `localhost`：远侧就把这条 claim 当**本机**的去查 pid，app 进程一换（用户重进）老 pid 自然不在 → 「证明已死」→ 回收。回收本身是对的，墓碑的措辞是用户看到的那句。

### 0.2.16 欠的（都指向 A/B/C）

1. `stopServer()` 不再整机 pkill：只停自己要替换的那一份；远端有 in-flight run 时不做无谓的重装（判据在 supervisor 的 session 列表 / child 的 `in_flight`）。
2. `VERSION` 按策略分文件（或由 supervisor 统一写「策略+版本」），让同一台机上的两个客户端不再互相覆盖。
3. 手机 `claim_host` 不能是 `localhost`：它让远侧把远端 claim 当本机 claim 去查 pid。要用一个在远端一定不可验证的名字。

**0.2.15 的验收判据**：手机前台跑长 turn，断一次 hop / 断一次网，日志里应出现 `[run] slot …: … re-binding and resuming the turn`（或 `the turn was resumed after the outage`），且 run 不再以 `fetch failed` 结束。

## 12. 0.2.16：恢复要等的是「线」，不是「修」

0.2.15 发布后同一晚又复现一次，日志把 0.2.15 自己的漏洞说清楚了：

```
[hop] ok                            04:44:48.054Z  最后一条健康行
……                                              22 秒没有任何 hop
[run] run state not reported …
[run] run failed: fetch failed      04:45:10.403Z  ← turn 死在这里
[connect] OK url=http://127.0.0.1:34041   04:45:12.711Z  线回来了
[ladder] slot tab-… re-bound (127.0.0.1:37149)  04:45:13.523Z
```

也就是说：**重试发生在线的红拨还没完成的时候**。`ensureSlotBackend` 在这种时刻必然被拒（`ui/host-core.js:740` 那句 `the tunnel is not up` / `…is up but not serving its supervisor yet`），于是 0.2.15 的 `redriveAfterOutage` 立刻返回 null，turn 照样以 `fetch failed` 结束——恢复只差 2.3 秒。这不是「修不动」，是**把线的状态当成了 turn 的判词**。

### 改了一条（`ui/src/host/outage.ts`）

- 新增 `untilServing(serving, say)`：壳子给出「这个 slot 的端点现在服务着吗」这道门（`hostCore.backendExecutor(winId, slotId)` → `executors.get(id).status().active`，就是选择器画的那一行），恢复在 `dropForward()` 之后先等这道门，**有界**（`HOP_PATIENCE_MS = 30_000`，每 `HOP_POLL_MS = 500` 问一次），等到才做那**一次** claim。三个时刻各写一行：`the tunnel is not serving this slot yet; waiting up to 30 s for it to come back` / `the tunnel is serving again` / `the tunnel did not serve this slot again within 30 s; the turn was not resumed`。
- 「一次尝试」的纪律没变：等的是线，不是重试修复。门不存在或门自己抛错都不是「outage 的证据」→ 立刻照旧 claim（老行为）。
- 两个 shell 都在自己的 `redriveAfterOutage` 包装里交出门：桌面 `wc.id`，手机 `window.id`。**按 slot 自己的端点问**，所以一个 tab 在别的机器上时不会被另一条 hop 的健康状况连坐。

### 验收判据（真机）

前台跑长 turn，断一次 hop：日志里应依次出现 `the tunnel is not serving this slot yet` →（线回来）`the tunnel is serving again` → `the turn was resumed after the outage`，且 run 不以 `fetch failed` 结束。若线 30 秒没回来，则应看到 `the tunnel did not serve this slot again within 30 s; the turn was not resumed` —— 那说明是更长的断网（另一类问题：`ui/tunnel-ladder.js` 的退避），不是恢复逻辑。

### 仍未动的（见 §11）

`stopServer()` 的整机 pkill（A）、`VERSION` 一个文件被两个策略互覆盖（B）、手机 `claim_host = localhost`（C）三项挪到 0.2.17 的欠账上——它们是**另外三个**机制，和这条传输型失败无关。

## 13. 0.2.17：手机拒绝的「移动」带上 code，密码框才再开

真机报告：**连着任何一台主机都失败**，页面只有

```
connection failed: authentication failed (wrong password or no matching SSH key)
```

而且**从不弹密码框**——用户连输入的机会都没有。这句散文本身是对的（目标 hop 的证明确实没过），错的是页面拿不到能读懂的那个字段。

### 根因：决定弹框的是 `code`，页面从不读句子

`ui/src/renderer/conn-flow.ts` 的 `handleSshConnect` 只在

```js
res.code === "auth" || res.code === "auth-passphrase"
```

时抬出密码框（第二处 dial 同理）。而手机已经连着某台主机时，选择器里的下一次连接**不是成立一条新 hop，是一次 move**（`clutchTunnel.switchTo`），它先去证明目标 hop。手机侧 `switchTo` 的拒绝回的是 `{ok:false, error, kept}` —— **没有 `code`**。于是 `res.code` 是 `undefined`，框不开，只剩那句散文。

桌面的同一处 handler 早在 `45fa034`（"a failed connect answers with a code, so nobody has to read the sentence"）就带上了 code；手机的副本是 `27dfe6a` 抄过去的，此后没跟上。所以这个 bug 只在手机上，且只在**已经连着一条 hop 的手机**上——一次也连不上的人反而看不到它，因为他走的是 `connect`，那条路一直带 code。

### 改了一条（`android/host/src/android-host.ts` 的 `switchTo`）

- 证明失败时回 `code: (proof && proof.code) || "unknown"`：目标 hop 自己说了 `auth` / `auth-passphrase`，就照原样把这句话交给页面；它没说（超时、通道断了）就是 `"unknown"`，页面照旧只显示散文——**不猜**。
- 拨号那一步自己抛错也归 `"unknown"`（与桌面同形）。
- `adopt` 失败**仍然不带 code**：那是「这台机器上已经有一条 hop 了」，不是凭证的裁决。桌面也是这么分的，两边保持同形。

### 钉住它的测试（`tests/android-switch-test.js` 1b / 5b）

- 一次被拒的证明带 `code:"auth"` → `switchTo` 必须回 `"auth"`；一个不带 code 的裁决 → 必须归 `"unknown"`（而不是漏字段）。
- 敏感性是验过的：把 `code` 去掉，`tests/android-switch-test.js` 报出的正是现场的字段对象 `{"ok":false,"error":"authentication failed …","kept":"ubuntu@124.220.181.109:22"}`——和用户看到的一模一样。
- `tests/bridge-server.test.js` 的端到端 move 现在断言 `code` 真的过了桥。

### 验收判据（真机）

手机已连着 A，从选择器连 B 且 B 的密码是错的：应弹出密码框（`code === "auth"`），输对后连上；若 B 的 SSH 密钥不匹配，也应是同一个框。若显示的是 `code:"unknown"` 的那句散文，那说明失败在证明之前的通道层（超时/断开），是另一类问题。

### 仍未动的（见 §11，与本次无关）

`stopServer()` 的整机 pkill（A）、`VERSION` 被两套策略互相覆盖（B）、手机 `claim_host = localhost`（C）三项仍是欠账：它们是**另外三个**机制，这次只修「页面读不到 code」。

## 14. 0.2.18：手机的 `run:` 把方向盘放下了，`driving` 才不是永久 true

真机报告：一个**早已结束**的会话，过一会儿自己变成 running；此时发消息发不出去；对话也不推进。手动 stop，再点 Run，消息仍然留在框里，页面又立刻 running，**一点输出都没有**。

三条症状是同一个人干的：手机 shell 的 `driving` 标志泄漏。

### 根因：`faa9e7e`（0.2.15）把一个 `finally` 换成了 `catch`

`android/host/src/android-host.ts` 的统一 `run:` 处理器里

```js
if (inst) inst.driving = true;
try { … } catch (err) { … outage redrive … }
```

`inst.driving = true` 之后那个 `try` 只有 `catch`（0.2.15 新加的 outage redrive，见 `git log -L 993,1030:android/host/src/android-host.ts`），**`finally { inst.driving = false }` 在那次改动里丢了**，之后再没加回来。旁边三个轮子（`start` / `step` / `drive`）都还有 `finally`，桌面 `ui/src/host/main.ts` 的 `ipcMain.handle("run:run")` 也一直有（:1305-1307）——所以这是泄漏，不是设计。

### 症状链，逐条对得上

1. 任何一个**成功**的 turn 之后，`inst.driving` 永久 true。
2. `run:state` 照实回答 `driven: true`。`ui/src/renderer/render-events.ts` 的 `resumeTurn` 见 `driven` 就画 running，然后**早退、不驱动**——于是「已结束的会话变 running，没人推进」。
3. 点 Run：`run:run` 先过 `refuseIfDriving`，得到 `run_active`。页面在那个分支里做两件事：消息留在输入框（「没发出去」）、`setStatus("running")`（「又立刻 running」）。因为处理器根本没进循环，也就「没有任何输出」。
4. 手动 stop 走 `stopAndFlush`，它驱动 idle fold、把状态说成 idle，页面看着像好了；但**下一次 press 撞的仍是同一个陈旧 flag**。只有重启 App 能清。

### 改了一条

在那个 `try` 的 `catch` 后面补回 `finally { if (inst) inst.driving = false; }`，注释里写明 0.2.15 的来龙去脉。`node android/build-host.js` 重建，`scripts/sync-android-host.sh` 把新 bundle 放进 APK 的 assets。

### 钉住它的测试：`tests/run-wheel-test.js`

结构棘轮，不跑 phone host（拿不到真 handler 的依赖）：对**两条 shell**逐 handler 数「`.driving = true` 出现次数 == `.driving = false` 出现次数」，并要求下降出现在 `} finally {` 之内、位置在 raise 之后。手机按 `clutchRun: {` 对象里的 `/^ {6}([a-z]+): async \(/gm` 切片，桌面按 `ipcMain.handle("run:x")` 切片，两侧各期望 4 个轮子；另断言手机 `run` 里确实有 `redriveAfterOutage(`，以及**编译产物** `android/host/android-host.js` 也带着这个 `finally`（APK 跑的是它，不是 `.ts`）。

敏感性验过：把修复从一个副本里剥掉（`tmp/wheelproof/strip.py`，用完即删）再跑同一测试，得到 4 条 FAIL，其中包括 `the phone's host run:run: raises the wheel 1x and lowers it 0x`——正是现场的 1/0。

### 验收判据（真机）

同一个 tab 里连续跑两轮：第二轮按下 Run 必须真的发出消息、有输出，而不是「立刻 running、框里留着字」。结束时切到别的会话再切回来，或关掉重开这个会话，**不应**显示 running。

### 发布事故：一个轻量 tag 让整条发布链空转了两次（0.2.18 当天）

0.2.18 的 tag 是手打的 `git tag v0.2.18` —— **轻量 tag**，refs 直接指向 commit；而 0.2.14 以来每个 tag 都是 `git tag -a`，refs 指向一个**带 note 的 tag 对象**。

`release.yml` 的「Read the tag's note」步（`deb` 的第 13 步）读的正是那个对象。于是现场是：

```
deb:  1..12 全绿（PyInstaller、npm ci、Build deb、Upload artifact 都成功）
deb:  13 Read the tag's note            failure
dmg / win / pylibs-matrix / pylibs-index / android-apk   skipped
```

也就是 **`.deb` 已经打出来、也传成 artifact 了，但 release 页没建、一个资产都没挂**；其余五个 job 全部 `needs: deb`，一起被跳过。用户重跑了一次（run 48533498946，attempt 2），因为重跑重建的是**同一个 tag**，结果一模一样——这就是「构建 deb 多次失败」的真相：deb 本身没失败过，失败的是「把 tag 当发布说明读」这一步，而它排在最后。

修法：`git tag -f -a v0.2.18 -F <release commit 的 message>`（note 就是 `chore(release):` 那条 commit 的正文，与 0.2.14 以来一致），`git push -f origin v0.2.18`，新 run 48537204714 从同一次提交重新跑。

两道防止复发的闸：

1. **快闸**：`verify` 的第一批步骤里新增「Verify the tag carries a note」——`git cat-file -t refs/tags/$GITHUB_REF_NAME` 必须是 `tag`，note 不能为空。同一个事实，从「15 分钟后在第 13 步」搬到「几秒内、所有 job 的上游」。tag 事件的 checkout 取的就是 tag ref 本身，所以它读的是远端真正存着的东西。
2. **手闸**：`scripts/release-tag.sh`——用 HEAD 的 message 做 note 建 annotate tag，建完把 `cat-file -t` 读回来验证，再（`--push` 时）推 master + tag。工作树脏、VERSION 与 tag 不一致、tag 已存在，三种情况直接拒。

## 15. 0.2.19：hop 死了没人收走页面手里那份 base，也没人还它一个入口

真机报告（同一句话，这是第二次）：手机端连接断开后**发不出任何消息**，也**没有重连入口**，只能退出 App 重进。上一次修的是 `driving` 泄漏（§14），症状看着像，根因不是同一个。

### 根因：三种「沉默」叠在一起

1. **没有任何 host 播报过 null base**。`ui/src/host/host-core.ts` 的 `notifyBase()` 只在 :414/:433/:698/:852 被调用，四处**都带 URL**；回落到 null 的那条路只有 `releaseTunnelBackends()`，而它只做 `wb.detach()`（sessionClaim 里 URL 走、sessionId 与 port 留着），**不发 `BASE_CHANGED`**。所以 hop 死亡时，host 自己的账本已经清了，页面却什么都没听到。
2. **手机那条广播在没人听的时候直接丢掉**。`android/host/src/bridge-server.ts` 的 `bus.broadcast` 开头是 `if (sseClients.size === 0) return`。而 Android 在 App 进后台时会冻结整个 renderer（引擎还活着，靠前台服务，重拨阶梯也还在跑）——断线往往就发生在这一段。帧发出去了，没有听众，落地即弃。
3. **页面把 base 当「自己记得的事」，而不是「问出来的事」**。这是前两条能变成死胡同的原因：`state.apiBase` 只由 push 改，没有一路是「我醒了，问问 host 现在还有没有这个 session」。

### 症状链，逐条对得上

1. 页面手里是陈旧 `state.apiBase`。`ui/src/renderer/conn-store.ts` 的 `on` 由 `browsedOn.base === state.apiBase` 算出 → `connOnValue` 被赋值 → `connTarget()` 返回 `""` → `#conn-connect` 是 **disabled**；列表里选中的又正是同一项（再点不触发 change）；`ui/src/renderer/conn-flow.ts` 的 `connConnect` 见 `v === connOnValue` 就静默 return。三步合起来就是「没有重连入口」。
2. 发送被 host 拒：`[backend] slot 1 has no endpoint to claim on: no hop is serving it and this build has no local mode`（host-core:718）。transcript 里只落一行 `run failed`，没有门。
3. 页面侧本来唯一能清 base 的路是 `dropStaleBackend()`（`backend-lifecycle.ts:242`），但它只由 `onBaseChanged(null)` 或一次失败的 move 触发（`conn-flow.ts:889`）——上面第 1 条已经把这两条路都堵死了，于是**不可达**。

现场日志（0.2.18 装机后，`~/.clutch/phone-logs/phone-659a55-2026-12-10T14-37-12-654Z.log`）：14:55:12 tunnel 结束 → 阶梯 attempt 1/2 两次 `SSH handshake timed out` → `the engine was not running for 32m 41s`（这就是 renderer 被冻结的那段）→ 15:33:56 回前台 → 15:33:58 上游那句 `no endpoint to claim on` → 15:34:01 手动 connect 到 `ubuntu@124.220.181.209:22` 成功。**能连通，只是页面没有那扇门。**

### 改了三处，各自堵一段

1. **host 按 slot 播报 null base**：`android/host/src/android-host.ts` 的 `tunnel.onTunnelEnd` 在 `bus.broadcast("tunnel:ended", …)` 之后，对每个受影响的 slot 播 `backend:base-changed`，`url: null`；桌面 `ui/src/host/main.ts` 在 `w.webContents.send("tunnel:ended", …)` 之后发同样的话。null 是 host 自己的说法——「我看过了，没有 session」——不是页面的猜测。
2. **页面醒来就问**：`ui/src/renderer/backend-lifecycle.ts` 新增 `reconcileOnWake()`：拿 `window.clutchApi.slotStatus(activeSlotId())` 问一句，`claimed` 但 url 为 null／url 与屏上不同／压根没 claim → `dropStaleBackend()`，再 `refreshBrowsedMachine().then(renderConnSelector)`（picker 是从 base 画的，store 得跟着走）。问不到就什么都不动（不发明事实），问的途中 base 变了就放弃这次答案（它说的是另一个 session）。挂在 `visibilitychange`、`pageshow`、`resume` 三个名字上——隐藏的 tab、被冻结的 WebView、从 bfcache 里恢复的页面，是同一个时刻的三个叫法。`dropStaleBackend` 现在也会 `dispatchEvent(new CustomEvent("clutch:backend-changed", { detail: null }))`，不再悄悄改内存。
3. **composer 上留一扇门**：`ui/index.html` 在 `#task-input` 之后、`.run-actions` 之前加 `<button id="link-pill" class="link-strip hidden">`（断链图标 + `connection lost — reconnect`），`conn-flow.ts` 的 `syncLinkPill()` 只在「曾有过 base（`linkHadBase`）且现在没有且 `!connBusy`」时显示——开机还没拿过 base 的页面**没有丢过**，报它就是在报一个假警报；attempt 进行中也不算丢，那段归 conn bar 管。按一下走 `openFsBrowser("open")`：没有 base 时没什么可浏览的，于是 bar 本身就是 picker——上次那台主机已选中、Connect 已 armed。这是 File → Open Project 里那扇门的同一个按键，只是搬到了人正盯着的地方。放成整条 `link-strip` 而不是 run row 里再挤一个按钮：手机的 run row 已经占满屏宽（`.run-actions button{min-width:90px}`）。

### 钉住它的测试：`tests/hop-death-base-test.js`

两层。结构层：两个 shell 的 `tunnel.onTunnelEnd` 里，release 之后必须按 slot 播报 null；**编译产物** `android/host/android-host.js`（APK 真跑的是它）也带着那行。行为层：`slicer(...).fnBody("reconcileOnWake")` 抽出来用 `runnableSnippet` 真跑，七个用例——活着的 claim 不动、`url:null` 丢、无 claim 丢、claim 在别的 url 上丢、抛异常不动且不 drop、页面本来就没 base 就不问 host、问的途中 base 变了不拿旧答案丢。再检查三个唤醒事件的注册、`dropStaleBackend` 的那个 event、`#link-pill` 的存在与 `syncLinkPill` 的条件、`syncConnConnect` 末尾确实调了它。

负向证明做过：削弱 `reconcileOnWake` 的判据、删掉 phone 那行播报，各得 FAIL；验完已还原（`tmp/neg/` 已删）。`tests/fs-picker-test.js` 里抽 `syncConnConnect` 跑的那段补了 `global.syncLinkPill = () => {}` 存根（新导入的名字在沙箱里没有）。全量 `bash tmp/jssweep2.sh`：`passed=148 failed=0`。

### 验收判据（真机）

让手机端断线（切后台够久，或让 hop 死）再回前台：composer 上应出现 `connection lost — reconnect`。按一下应回到**折叠的 conn bar**，上次那台主机已选中、Connect 可按；按 Connect 应能真的接上并继续发消息。**全程不需要退出 App。** 另外，刚从后台回来而连接其实还活着的时候，那条 strip **不应**闪出来，picker 里的 ✓ 也不应掉。

## 16. 0.2.20：门开对了地方，方向错了 —— 按下去该回到这个会话，不是去文件浏览器里重挑

第五次真机测试（0.2.19）。原话：更新到最新版后「跑了两步就 fetch failed」，再发消息是 `error run failed: no session — the backend is not running`，只能重启进会话；重启后那几步才跑完。**伴随报错出现的确实有按钮**，但「它是直接接到重连设备，进入文件浏览器的，这导致我需要在文件浏览器中重新选中当前会话文件」。

三件事分开看：hop 仍然会死（fetch failed 之后 base 没了，发送被 host 拒），这是老账；0.2.19 的两半都生效了 —— 页面丢了那份废弃 base，pill 也真的出现了；**第三半的方向错了**。

### 错在哪：picker 的动作是「换一个项目」，不是「回到这一个」

`#link-pill` 的点击是 `openFsBrowser("open")`。那个函数打开的是「Open project」对话框：它先把 body 折起来只留 conn bar（所以设计时以为「bar 就是 picker」），但紧接着 `loadDir(...)` 一拿到列表就把 body 展开成**文件列表**。于是用户看到的是文件浏览器，而不是一台已经选好的机器和一个 Connect。他要在里面重新找到自己的 `.clc` 再点开一次 —— 门是开了，可门后是另一条路。

会话并没有消失：tab 里有 `path`，有 `machine`，远端有 journal。缺的只有 **claim**。而「重新 claim 这个 tab」在应用里早就有名字：`retryTab` ——「this tab again, from the top」：`activateTab` → `claimTab` → `slots.prepareTabMachine` → `autoConnect`，它拨的正是 **tab 自己记着的那台机器**（不是窗口上一次连的那台），进度落在 pane 自己的加载条上，需要密码时由 `conn-flow` 的 `connectTabMachine` 弹框，接上之后 `adoptBase` + 重放 transcript。点一下 tab 本身走的就是这条路。

### 改了什么

1. `ui/src/renderer/project.ts`：pill 的点击接在 `retryTab` 旁边（`activeTab()` → `retryTab(tab)`），因为动作在那儿。注释里写了 0.2.19 那条现场原话，说明为什么文件浏览器是错的门。
2. `ui/src/renderer/conn-flow.ts`：只保留**何时显示**（`syncLinkPill`：曾有过 base、现在没有、且没有 attempt 在飞），删掉 `openFsBrowser` 的导入与那个点击。一个模块不再对「重连是什么意思」有意见。
3. `tests/hop-death-base-test.js`：把原来那条 `openFsBrowser("open")` 的检查反过来钉住 —— pill 的 press 必须在 `project.ts`、必须跑 `retryTab(activeTab())`、**不许**出现 `openFsBrowser`，而且 `conn-flow.ts` 里也不许再出现它。全量 `bash tmp/jssweep2.sh`：`passed=148 failed=0`；`tsc -p tsconfig.renderer.json --noEmit` rc=0；`ui/renderer.js` 已重建。

### 没改的，说清楚

hop 为什么会死（`fetch failed` 那一下）不在这一版里。这一版只保证：它死了之后，**一次按下**就能回到这个 tab 的这个会话 —— 不退出 App，不进文件浏览器，不重新挑文件。A（`tunnel-bootstrap.ts stopServer()` 整机 pkill）、B（`VERSION` 两套策略互相覆盖）、C（`lock_reconcile.py:407` + `claim_host=localhost` 墓碑）仍然欠着。

### 验收判据（真机）

断线后 composer 上出现 `connection lost — reconnect`；按一下应看到 pane 的加载条（若 hop 需要密码，出现密码框），然后**同一个 tab、同一个会话**的 transcript 回来 —— 中间不出现文件列表，不需要再选 `.clc`，不需要重启。

## 17. 0.2.21：这一版只加日志 —— 让链路自己说清楚它是怎么死的

第六次真机测试（0.2.20）。原话：**「跑了两步就 run failed: fetch failed，再发送提示 error run failed: no session — the backend is not running，点击出现的重连按钮也持续重连失败，只能退出重进」**，并且明确要求：**先别猜原因、先别修，把手机到服务器的日志粒度加上去，用日志找根因。**

照办。这一版**没有修任何东西**：没有改超时，没有改重试，没有改 claim 的判据，也没有动 hop 本身。它只做一件事——把这条链路上原本被吞掉的事实写下来。

### 为什么日志不够：三句抱怨说的可能是三台不同的机器

现场能拿到的全部证据只有三行：

```
[run]     run failed: fetch failed
[backend] session … could not be asked about (http://127.0.0.1:44991); keeping the claim
[heal]    backend unreachable through the live tunnel (closed)
```

`fetch failed` 是 node 自己的说法，它下面挂着 `cause`（`SocketError` → `read ECONNRESET` / `connect ECONNREFUSED 127.0.0.1:44991`），再下面是 `code` / `errno` / `syscall` / `address` / `port`。这些字段一层层被 `e.message` 吃掉，于是「hop 断了」「forward 还指着一个已经没人听的端口」「对端 supervisor 被回收了」这三种**完全不同**的故障，在日志里长得一模一样。三条重连也失败，日志里只有同一句话的重复——这正是上一次只能靠推断（「reaper 大概在失败前四分钟动过手」）的原因。

所以先补的是**这条线**，不是判断。

### 加了四层

1. **一个渲染器，`ui/src/host/wire.ts`（新文件，53 个 host 模块）**。`describe(e)` 把一条错误连同它**整条 `cause` 链**和 socket 字段压成一行（`MAX=400`，`MAX_CAUSE_DEPTH=4`）；`failed()` / `answered()` 产出「`POST /api/session/heartbeat` http://127.0.0.1:44991 in 2003 ms — fetch failed: connect ECONNREFUSED 127.0.0.1:44991 code=ECONNREFUSED syscall=connect port=44991」这样的句子；`where(base)` 只报地址；`isSlow(ms)` 让「慢」也留一行。它不判断任何事，只保证**一层失败就报整条失败**。

2. **跑循环那三个 fetch 与整条 claim 链都接上它**（`log-client.ts`、`tool-client.ts`、`run-session.ts`、`supervisor-client.ts`、`host-core.ts`）。`supervisorSessionAsk()` 现在把「问一句」的完整答案交出来：`{state: "alive" | "gone" | "doubt", why, ms}`——`404` 是唯一可以推翻 claim 的答案，其余都是 doubt，而**doubt 现在带着 `why`**。心跳的 doubt 行变成

   `[backend] session 96dba2d09456 could not be asked about (http://127.0.0.1:44991); last good answer 12 s earlier; keeping the claim and retrying: fetch failed: connect ECONNREFUSED …`

   即：问的是谁、问的是哪个地址、沉默多久、上一次好答案在几秒前、以及 node 到底报了什么。`host-core.ts` 里 `rebindSessionBackend` 的 forward 失败、`parkIfUnconfirmed` 的 `stopped.error`、`kept.verdict !== "gone"` 的保留理由、moving-off 与 `strandClaim`，全部改成带 `wire.describe(e)` 或 `verdict.why` 的整句。会话 start / stop 也各留一行（`say: log` 作为那唯一一个额外参数——claim 的作者仍然只有 supervisor-client 一个）。

3. **远端那一半也进日志文件：`log-ship.ts` 的第四源**。此前 `~/.clutch/phone-logs/` 里只有手机自己的 `tunnel.log`，对端 `/tmp/clutch-server.log`（`tunnel-bootstrap.ts` 的 `START_LOG`，`>>` 追加、跨连接存活）从来没被读过——`tail -n 40` 不是日志。现在 ship 先 `wc -c` 拿远端大小、再 `tail -c +N | head -c M` 取增量（首轮取尾部 96 KiB 且对齐到整行、跳读时丢掉首个残行、读不到就不推进 offset），与本地块**同一次 append**，块头是 `=== far /tmp/clutch-server.log — bytes X..Y of SIZE ===`。于是手机的一份 log 里，两边的时钟第一次在同一条时间线上。

4. **服务器侧的每一行都有 UTC 时间**。`agent/procmgr/stdio.py` 的 `_stamp()` 从本地墙钟 `%Y-%m-%d %H:%M:%S` 改成 UTC ISO 毫秒（`…T14:32:58.089Z`）——第六次那台设备比服务器慢 8 h，本地时间意味着两边要先心算时区才能比较，而手机侧本来就是 UTC ISO。`agent/api/base.py` 的 `log_message()` 从 `print` 改成 `log()`：每个 HTTP 请求行原先**没有时间**，服务器上唯一记录「客户端问过什么」的那份数据根本无法对齐到手机时间线。`agent/supervisor.py` 的 `_log_stale()` 从 `reaping stale session KEY` 变成一行说清**为什么**：

   `[supervisor] reaping stale session 1506e38f1c83: silent 61.4s (window 60s), port 44991, released=False, claim a remote window (no local pid to check), child pid 3957301`

   ——沉默多久、窗口多大、服务哪个端口、claim 是否已 release、claim 是本机 pid 还是远端窗口、child 是谁。这恰好是「对端是不是把会话从 claim 底下拿走了」这个问题的答案，从推断变成一个可读的句子。

### 钉住它的测试

- `tests/wire-log.test.js`（新）：`describe` 的 cause 链、深度上限、socket 字段、`failed`/`answered` 的单行形状、`where`、`isSlow` —— 8 组。
- `tests/log-ship.test.js`：fake tunnel 拆成 `calls`（append）与 `asks`（全部 exec），新增 13（far 块与 delta、安静时零 append）、14（far 读无应答不推进 offset）、15（首轮取尾部且在整行起始，`farMaxBytes: 200`）、16（`FAR_LOG` 与 `tunnel-bootstrap.ts` 的 `START_LOG` 是同一个路径、`>>${log} 2>&1` 棘轮）。
- 既有测试按新契约收紧而不是放宽：`host-core.test.js` 与 `bridge-server.test.js` 里「claim 只有一个作者」改成断言那唯一一个额外参数**就是** `say`；`log-client.test.js` 与 `host-deadline-suspension-test.js` 里「watcher 没看见冻结就不能说预算是平台的」改成断言**失败本身有一行、但没有 re-arm 的字样**；`supervisor_test.py` 的时间戳正则改成 UTC ISO；`host-built.test.js` 的模块数 52 → 53（`wire.ts`）。
- 全量 `bash tmp/jssweep2.sh`：`passed=149 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`node tests/about-version-test.js`、`python3 -m tests.release_graph_check` 全过。

### 没改的，还是没改

hop 为什么死**仍然不知道**，这一版不装作知道。A（`tunnel-bootstrap.ts stopServer()` 整机 `pkill`）、B（`VERSION` 的两套策略互相覆盖）、C（`lock_reconcile.py:407` 的 `claim_host=localhost` 墓碑）照旧欠着。等日志回来，再决定修哪一处——这也是用户这次明确要求的顺序。

### 验收判据（真机，第六次场景重放）

复现「跑两步 → `run failed: fetch failed` → 再发 `no session` → 重连持续失败」。然后把 `~/.clutch/phone-logs/` 里**新生成的那个文件**整份给出（app 每次启动都会写一份新的）。我要在里面读到：

1. `fetch failed` 那一行的**完整 cause 链**（是 `ECONNREFUSED` 还是 `ECONNRESET`，指向哪个端口）；
2. 心跳 doubt 行的 `where`＋`last good answer … earlier`（沉默是从哪一秒开始）；
3. `=== far /tmp/clutch-server.log — bytes X..Y of SIZE ===` 块里，对端在那一刻是 `reaping stale session …`（silent 多少秒、released 是什么、claim 是本机还是远端窗口）、还是 `[http]` 里根本没有那个请求；
4. 重连那几次失败各自问的是哪个 base——重连持续失败到底是在拨一个死端口，还是拨通了但拿不到 session。

有这四样，根因不用猜。

## 18. 404 是证明，投递不了的 stop 不能推翻它

第七次现场只有三行，而且是连着出现的：

```
heartbeat 127.0.0.1:35939 answered 404: the supervisor holds nothing of 8855f19b68c4
stop      127.0.0.1:37939 FAILED: connect ECONNREFUSED 127.0.0.1:37939
slot … session 8855f19b68c4 release was not confirmed; keeping the claim for the next hop
```

第一行是**唯一**能推翻一条 claim 的答案：正在服务的那一跳上的 supervisor 说「8855f19b68c4 我不持有」。第二行的 stop 打的是 `37939`——claim 当初**建立时**记下的那个 forward，它已经随上一跳死了，于是必然 `ECONNREFUSED`。第三行把这次投递失败读成了「不确定」，把这个**已经被证明不存在**的 session park 起来，然后每次重试都拒绝：

```
keep-backend lives on ubuntu@124.220.181.209:22 — no session there right now:
the previous session there could not be released, so it is kept for the next hop
```

用户点几次都是这三行的循环。退出重进就好了，原因只有一个：新进程里没有那行待确认的记录——所以「重进能连上」不是重进特殊，而是重进把唯一卡住的那个状态扔掉了。用户那句「既然重进能连上，不退出重试也应该能」正是这个 bug 的定义。

### 修在哪里

1. `parkIfUnconfirmed` 收 `opts.gone`：走到 `releaseSlot` 的唯一路径就是 verdict 为 `gone`（404），所以那次 release 的确认**必然**没有可问的东西。一个投递不到的 stop 不能推翻一个已经给出的答案——它直接返回，不 park。判断「不确定就保留 claim」那套原样保留：doubt（没有路由、forward 开不起来、supervisor 沉默）仍然 park，那是它存在的理由。
2. `releaseSlot` 收 `opts.stopBase`，`sessionClaim` 的 `stop` 收 `opts.base`：release 这句话要**说给正在服务的那一跳**，不是 claim 当年建它的那个死 forward。两处调用点各给一个来源——same-endpoint 分支给 `ex.base()`，moving 分支给 `from.base()`（就是刚回答 404 的那个 endpoint）。

写测试时抓到了第二个 bug：`releaseSlot` 的字段叫 `stopBase`，而 claim 的 `stop` 读的是 `opts.base`，中间那一层没有翻译，于是 `stopBase` 一路没生效——新用例第一次跑出来正是 `actual ['http://127.0.0.1:8891'] / expected ['http://127.0.0.1:9999']`。所以修的是两件事：不再 park 已证明 gone 的 claim，以及 release 真的发到活着的那一跳。只修前者也能让重试成功，但日志里会永远留一句假的 `stop FAILED`，把下一份现场报告又指错方向。

### 钉住它的测试

`tests/host-core.test.js` 用例 26e：claim 建立在 `FAR_BASE`，跳一换（`ts.url` 变 `9999`），supervisor 对旧 forward 的 stop 返回 `ECONNREFUSED`、对新 base 返回成功，心跳说 session 已经不在。断言三件事——重试**被回答**（不是被拒绝）、恰好起了一个新 session（等于退出的效果，但不用退出）、release 只发给新 base 且日志里没有 `release was not confirmed`。

### 这一版没改的

hop 为什么死还是不知道（A/B/C 三项欠账照旧）。这一版只保证：hop 死了以后，下一次重试能自己走完，不必退出。

## 19. 冻结超过 lease 之后，第一次写入不是 run 的失败

第八次现场：跑到第二步就报

```
run failed: POST http://127.0.0.1:41175/api/log answered 409: this session is not running the project; its lines belong to the run
```

然后重连一直失败，只能退出重进。

### 现场：三行就够了

两份 app 日志（12:49:45 启动的那份、12:54:47 退出重进的那份）加对端 `/tmp/clutch-server.log`：

```
[loop] the engine was not running for 3m 59s (2026-12-13T12:50:35.919Z → 2026-12-13T12:54:34.964Z)
12:54:35.264Z  POST /api/log       -> 409 not_running
12:54:35.266Z  POST /api/run/state -> 200 busy
```

Android 把进程冻结了 3 分 59 秒。run 的 claim 是**租约**：`agent/base.py` 的 `LEASE_DEFAULT_S = 120.0`、`HEARTBEAT_S = 20.0`，`agent/server.py` 的 `claim_watch_loop` 在 120 秒没有心跳之后自己 `drop_expired_claim`，连内核锁一起放掉。进程解冻时还以为自己持有；会话早就放掉了。解冻后发出的第一个请求正好是「这一步的写入」（`POST /api/log`），它比心跳早 **2 毫秒** 到达，于是 409；2 毫秒后心跳把 claim 拿了回来（`POST /api/run/state` 200）。

所以这个 409 说的不是「这个 run 不该写」，而是「两毫秒之前它还没拿回来」。退出重进之所以能好，不是重进特殊，而是新进程从零 claim，不带一个已经作废的持有感——和 §18 是同一个形状：卡住的不是会话，是宿主这边一个过时的信念。

同一份现场还有 `POST /api/permission/respond` → 400：冻结期间 run 已经以 409 失败，gate 早就没了。同因，不单独修。

### 修在哪里

1. `ui/src/host/run-session.ts`：给 `log.append`、`log.slideWindow` 和 `tools.run` 各包一层。捕获 `status === 409 && code === "not_running"` 时，先说一句（`append: the session no longer had this window's run claim (the lease lapsed while this device was not running); taking the claim again and going on`），再 `await hold()`，然后**重试一次**同样的调用。
2. 重试是安全的，这不靠假设：`agent/api/log.py` 的三个拒绝点与 `agent/api/exec.py` 的 `_write_refusal` 都在**写入/执行之前**返回，被拒的那一次什么都没做。所以重试既不会写两遍，也不会把工具跑两遍。
3. 用 `hold()` 而不是裸的 `leasePost(true)`：如果这期间真的换了窗口，答案是 `run_elsewhere`（"another window is running this project"）——这是诚实的话，必须一路到页面上，不能被吞成重试。**只重试一次**，第二次还是 `not_running` 就原样抛出。

### 钉住它的测试

`tests/run-session.test.js` 的 fake 会话加了 `lapseClaim()`：让 claim 像真实租约那样**自己**过期——这和 release 的唯一区别是宿主一个字都没说、仍然以为自己持有，而这正是现场的形状。

- 第 25 节：drive 卡在 `holdExec()` 的 tool call 上 → `lapseClaim()` → 放行 → tool result 的 append 先吃 409 → 取回 claim（过期之后恰好一次 `busy:true` 的 lease 调用）→ 同一行只写一次（`tool_result` 一条，不是两条）→ 这一轮照常写到 `final` 结束，run 没有失败。日志里如实有那句「taking the claim again」。
- 第 26 节：如果这期间别的窗口真的把 slot 拿走了（lease 答 409 `run_active`），页面拿到的是 `run_elsewhere`；被拒的那一行**一次都没有重复**，日志里也没有任何 `tool_result`。

全量 `bash tmp/jssweep2.sh`：`passed=149 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`node tests/about-version-test.js`、`python3 -m tests.release_graph_check` 全过。

### 这一版没改的

A（`tunnel-bootstrap.ts stopServer()` 整机 `pkill`）、B（`VERSION` 两套策略互相覆盖）、C（`lock_reconcile.py:407` 的 `claim_host=localhost` 墓碑）照旧欠着。

另外要说清楚：现场「重连尝试持续失败」的那 12 秒（12:54:35→12:54:47）在已 ship 的日志里**没有对端请求**、host 侧也几乎没有字，所以那一段无法证实。这一版只修已经证实的 409 路径：冻结超过 run lease 之后，解冻后的第一次写入不再被判成整个 run 的失败。

## 20. 冻结期间的等待不是耐心；被重新绑定到的新会话没有项目

第十次现场，两个失败，一个已经确认到毫秒。

### 第一个：30 秒的耐心，一秒都没等

手机上 `tunnel.log` 的几行（时间都是 UTC，中间是一段 4 分 28 秒的冻结）：

```
14:21:27.889Z  [run] the tunnel is not serving this slot yet; waiting up to 30 s for it to come back
14:21:29Z      （系统把进程冻住）
14:25:57.346Z  [run] the tunnel did not serve this slot again within 30 s; the turn was not resumed
14:25:57.888Z  [run] the session could not be reached: GET http://127.0.0.1:35431/api/log: fetch failed <- SocketError: other side closed (code=UND_ERR_SOCKET)
```

hop 在 `14:26:54Z` 就又开始服务了，`14:26:40` 新会话照常起来——链路自己会好，只是**这个等待在解冻后只看了一眼就放弃了**：`14:21:27` 说的「30 秒」在 `14:21:29` 冻结时就已经走完，解冻是 `14:25:57`，deadline 早就过去了，`while (Date.now() < startedAt + HOP_PATIENCE_MS)` 的第一句就是 false。那 30 秒里真正在等的时间是 **1.5 秒**。

这已经不是第一次了：`loop-watch.ts` 存在的全部理由就是「wall clock 走过了、但进程没在跑，那段时间不是任何人的」。`llm-client.ts` 的 chunk-gap 预算、executor 的 heartbeat 都已经改成问 `suspendedSince(t)`，只有这条恢复路径还在自己看表。

### 修在哪里（一）

`ui/src/host/outage.ts`：

1. `HOP_PATIENCE_MS` 30 s → **120 s**。取值有依据，不是「放大一点」：这里等的是**已经在飞的一次重拨**，而 `tunnel-ladder.ts` 一次 connect 尝试自己的预算就是 120 s（无应答即放弃）。等的时间不该比它等的东西更短。
2. deadline 改成**引擎时间**：`startedAt + HOP_PATIENCE_MS + held()`，`held()` 每次循环问 `loop.suspendedSince(startedAt)`（没有 watcher、watcher 答不出来、watcher 抛异常，一律 0——没有证据不是冻结的证据，此时退回原来的墙钟耐心）。
3. 拿回来的时间说一句，用的是 `loop-watch.describe`，和其他所有 span 同一种写法：`the engine was not running for X of the wait: the wire gets that time back`。放弃的话保持原样（`the tunnel did not serve this slot again within N s; the turn was not resumed`），因为它是真的：那一段确实是链路没回来。

### 第二个：新会话没有项目

冻结超过 lease 之后旧会话被 reap，页面被 `rebindSessionBackend` 重新绑到一个**新建的**会话（第十次那台：`208c83abea28`，port 36587，15:33:26；重连后的新会话同理）。`15:33:59` 页面直接打 `GET /api/session` + `GET /api/declarations` 建 run——一个刚从 new 里出来的会话 `memory.path` 是 `null`——`run-session` 的 project 校验于是抛：

```
run failed: run-session: the session has no project open, but this run names /home/ubuntu/Clutch/keep-backend.clc
```

这句话把两件不同的事实说成了一件。「**打开了别的项目**」是拒绝：一个会话只有一个开着的项目，append 不能带路径，落到别人的 `.clc` 里就是把陌生人的 transcript 画到这个页面上。「**什么都没打开**」不是拒绝，它只是还没被告知这个 turn 属于哪个 `.clc`——而这恰好是 run 只能落在没人打开过的项目上的那个时刻。

`agent/api/project.py` 的 `_project_open` 说得更清楚：「Opening a project is a read」——打开项目**不取锁**，锁是「跑一个项目」才取的（所以会话上没有 run 在跑时它也不会 409；有 run 在跑才答 409 `a run is active; wait for it to finish`，这个回答原样上抛）。

### 修在哪里（二）

`ui/src/host/run-session.ts`：`memory.path === null` 时，先说 `this session has no project open; opening <path> for this run`，然后 POST `/api/project/open` 把 run 命名的项目打开（NDJSON 读到 `{done:true}` 才算成；`{error}` 连同它的 `code` 一起抛），再**重新取** `/api/declarations` 和 `/api/session`——打开之前的这两份回答是另一个会话的事实（工具面、workspace 事实、`memory`），用它们建出来的 loop 不是这个 run 要写进去的那一个。重取之后 `memory.path` 还是 null 就照旧抛（真的开不了），是**别的**项目就照旧抛 `this session has <那个> open, not <这个>`。

### 钉住它的测试

- `tests/run-unreachable-test.js`：`servingRunner` 现在注入真的 `loopWatch.describe`（从 `ui/src/host/loop-watch.ts` 切出来）和一个可控的 watcher。新用例：30 s 耐心、每次轮询花掉 5 s 墙钟（6 次就没了）、watcher 说其中 12 s 是冻结的——run 在第 **10** 次询问上被恢复；同一个 run 不给 watcher 就只有 7 次然后放弃。另外钉住字面：「耐心 + 没在跑的时间」「没有 watcher 就退回墙钟」「那句 span 用的是 describe」。
- `tests/run-session.test.js`：fake 会话有了 `POST /api/project/open`。第 12e 节：没有项目打开 → 恰好一次 open → **之后**才再取 `/api/declarations` 与 `/api/session` → run 建起来。第 12f 节：open 答 409 → 抛错、`status` 保留、消息原样、没有一行 `/api/log` 或 `/api/exec`。

全量 `bash tmp/jssweep2.sh`：`passed=149 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`node tests/about-version-test.js`、`python3 -m tests.release_graph_check` 全过。

### 这一版没改的

supervisor 的 reap 照旧（`agent/supervisor.py` 的 `_stale`、`LEASE_DEFAULT_S = 120.0`）：它仍然是释放 `.clc` 锁的那个机制，而且要证的是一条**活着的**进程被误判——第十次现场没有这样的证据。客户端这两处修完，reap 变成了一件可以恢复的事；A/B/C 三项欠账照旧。

还有一点只能靠现场确认：120 s 是不是够。120 s 的依据是「一次重拨自己的预算是 120 s」，但真机上从解冻到 hop 开始服务要多久（第十次是 56 秒），只有下一次切后台超过 5 分钟的实验能回答。

## 21. 恢复途中被换掉的 forward，不是这一轮的判决

第十一次现场（0.2.24 装上后的第一次）：App 冻了 38 分 50 秒，回来后两条新东西都生效了——

```
07:13:49.576Z  [run] ... the engine was not running for 38m 50s of the last 38m 50s: the request's silence was not the session's, waiting again
07:13:49.625Z  [run] ... the tunnel is not serving this slot yet; waiting up to 120 s for it to come back
07:14:02.641Z  [run] ... the tunnel is serving again                  ← 13 秒，旧版 30 秒的耐心也够，这次是真在等
07:14:03.185Z  [run] ... this session has no project open; opening /home/ubuntu/Clutch/keep-backend.clc for this run
07:14:03.487Z  [run] ... the session opened /home/ubuntu/Clutch/keep-backend.clc for this run
```

然后运行三步之后，页面还是弹出了「重新连接」：

```
07:14:06.171Z  [phase] local forward listening 127.0.0.1:35055 -> remote 127.0.0.1:8890   ← 新的 hop
07:14:06.408Z  [connect] OK url=http://127.0.0.1:35055
07:14:06.571Z  [session] forward 127.0.0.1:32969 -> remote :37055                          ← ladder 自己把 slot 重绑到新 hop
07:14:08.477Z  [run] ... [wire] POST 127.0.0.1:44851/api/log FAILED after 6 ms: connect ECONNREFUSED 127.0.0.1:44851
07:14:08.481Z  [run] ... the turn could not be resumed (POST http://127.0.0.1:44851/api/log: ... ECONNREFUSED)
07:14:08.482Z  [run] the session could not be reached: GET http://127.0.0.1:40945/api/log: ... ETIMEDOUT   ← 原始错误，弹框
```

一小时前的旧 hop 是 `43691`，恢复在 `07:14:02.866` 通过它把 slot 绑到 `44851`→`:37055`；`07:14:06` 梯子自己的重拨完成，换了一条 SSH 连接、新的 hop forward `35055`，于是把 slot 重绑成 `32969`——旧 hop 连同 `44851` 一起没了。恢复手里那个 base 在被使用之前就已经属于上一段链路，写入在 6 毫秒内被 `ECONNREFUSED` 拒绝。

这个拒绝不是「这一轮失败了」，也不是「会话没有了」：**一个拒绝连接的端口从来没有承载过这一轮**。而 `redriveAfterOutage` 的纪律是「一次尝试，只对传输失败」，于是它把第一个传输失败吞进 `return null`，页面只好把原始错误画成断线。

### 修在哪里

`ui/src/host/outage.ts`：恢复的动作收进一个 `attempt()` 闭包（一次 claim、一次 rebuild、一次 drive，逐字不变），外面最多跑**两次**：

1. 第一次照旧；`drive()`/`state()` 里若又是传输失败（`unreachableSession`），**不**当作判决，说一句 `the slot's forward was replaced under the turn (a newer dial re-bound it): …`。
2. 第二次直接再跑一次 `attempt()`：两个 shell 的 `ensure` 第一步都是 `ensureSlotBackend`，所以它拿到的是 slot **当前**的 base（`32969`），不是刚才丢的那个；`inst.driving` 在第一次的 `finally` 里已经落回 false，所以 builder 会按新 base 重建实例。
3. 第二次**不** `dropForward()`：slot 现在手里那个 forward 是新拨号开的、活的，丢掉它等于关掉这一轮马上要用的入口。
4. 带状态码的失败（`run_elsewhere`、`project_mismatch`…）一次都不重试，原话上抛——那才是「这一轮该怎么办」的判决。两次都传输失败就报出来，预算到顶，绝不成环。

### 钉住它的测试

`tests/run-unreachable-test.js` 新增 `repairRunner()`：把 `unreachableSession`、`resumeMove`、`untilServing`、`redriveAfterOutage` 从真源码切出来拼在一起跑，五个 shell 侧依赖全是桩。三个用例：

- forward 在第一次 attempt 里被换掉 → 第二次成功，`ensures=2, rebases=1, drops=1`，日志有「newer dial re-bound it」也有「the turn was resumed after the outage」；
- 带 code 的拒绝 → 只跑一次、不重建、原话报出，且没有「newer dial」这句（不许编造一个移动过的 forward）；
- 两次都 `ECONNREFUSED` → 放弃，恰好两次，移动那句话只说一次，结束的那条拒绝被原文引用。

另加三条源码检查：`await attempt()` 恰好两次、`if (unreachableSession(e)) throw e;` 在（带状态的失败被重新抛出而不是重试）、第二次之后没有 `dropForward()`。

全量 `bash tmp/jssweep2.sh`：`passed=149 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`node tests/about-version-test.js`、`python3 -m tests.release_graph_check` 全过。

### 这一版没改的

这一轮真正的**竞赛**还在：恢复在旧 hop 上 claim，而梯子的重拨正在换 hop。现在的做法是承认这个竞赛存在（被换掉就再 claim 一次），不是消除它。要消除它，得让 `serving()` 的答案在 drive 之前再看一眼 slot 的 executor 是否已经被换掉——那需要一个新的钩子，而今天没有证据说这一次重试不够。supervisor 的 reap 照旧，A/B/C 三项欠账照旧。

## 22. 被拒的 claim 不是这一轮的判决

0.2.25 装上后同一台机跑了两场（同一次启动，`07:51:03Z`）。

**08:07 那场是干净的。** 15 分 26 秒冻结，旧会话被 reap，恢复自己把整条路走完：`the engine was not running for 15m 26s: the session it was using was reaped; re-binding and resuming the turn` → `the tunnel is not serving this slot yet; waiting up to 120 s` → 8 秒后 hop 回来 → 心跳 404 说明 supervisor 手里没有旧 session → 新会话 `812bcbdfc8c5` → slot 重绑 → `this session has no project open; opening /home/ubuntu/Clutch/keep-backend.clc for this run` → 续跑。**从报错到续跑 9 秒，没有弹框。**

**08:27 那场还是弹了框。** 18 分 53 秒冻结（`08:08:50` → `08:27:42`）：

```
08:27:42.839Z  [run] ... the engine was not running for 18m 53s: the session it was using was reaped; re-binding and resuming the turn
08:27:42.9xxZ  [run] ... the tunnel is serving again
08:27:45.xxxZ  [run] ... [backend] kept session 812bcbdfc8c5 (no-route); a second one was not started
08:27:45.xxxZ  [run] the session could not be reached: POST http://127.0.0.1:35409/api/log ... ECONNREFUSED     ← 弹框
08:27:55.161Z  [phase] local forward listening 127.0.0.1:37501 -> remote :...
08:27:55.9xxZ  [heal] ... slot 重绑，新会话 9a349e14fb33
08:28:12      exec 恢复
```

恢复在**解冻后 3 秒**就去 claim，那时 hop 活着、但 slot 正处在两次 forward 之间（bootstrap 的 forward `37501` 要到 `08:27:55` 才起来），于是 `ensureSlotBackend` → `rebindSessionBackend` 答 `{verdict:"doubt", why:"no-route"}`，`ensure` 返回 null。旧代码把第一个 `null` 当成判决，`return null`——**比这个 turn 真正可用早 10 秒放弃**。页面于是把原始错误画成断线；随后既有的 `[heal]` 路 11 秒把链路救回来，但框已经弹出去了。

### 修在哪里

`rebase()` 的 `null` 说的是一件**线的事情**：这个 slot 现在没有一条能承载 claim 的 forward。它不是「这一轮失败了」，和第十二场那个 `ECONNREFUSED` 是同一类事实——一个还没有承载过这一轮的入口。

`ui/src/host/outage.ts` 新增 `claimBase()`，两个 chance 都先经过它：

1. 反复 `await rebase()`，答出 base 就返回；抛异常一律当作「没答」。
2. 到点才放弃，deadline 和 `untilServing` 完全同一个算法：`startedAt + HOP_PATIENCE_MS + heldSince(watch, startedAt)`——**工程时间**，进程没在跑的那段还回来（第十场报告的教训，这一条不许在新等待里退回去）。
3. 到点说 `the tunnel did not hand this slot a session within 120 s; the turn was not resumed`，然后才是 `return null`。
4. 两次询问之间退避 `HOP_POLL_MS` 起、翻倍、封顶 `CLAIM_ASK_MAX_MS = 4000`：每一次 ask 都会写 claim 自己的一行日志，两分钟里每 500 ms 问一次会把整场 outage 埋掉。

`attempt()` 里 `ensure` 没给出实例时，原来 `return null`，现在抛一个 `refused.claim = true` 的错误，于是它走的是**第二次 chance**（而不是结束）。catch 里按这个标记分两种说法，两种都不是判决：

- `the slot's claim was still refused under the turn: …`（等过之后又被拒）
- `the slot's forward was replaced under the turn (a newer dial re-bound it): …`（被换掉的 base，第十二场）

### 纪律没有放宽

- 带 status/code 的失败一次都不重试，原话上抛。
- attempt 仍然恰好两次，第二次仍然不 `dropForward()`。
- 等 claim 的那两分钟里**不**重建、不驱动：日志里没有多出来的 build，`ensures=0`（测试钉住）。

### 钉住它的测试

`tests/run-unreachable-test.js` 的 `repairRunner()` 现在带假时钟和假 `sleep`（`HOP_PATIENCE_MS=1000`、`HOP_POLL_MS=1`、`CLAIM_ASK_MAX_MS=4`），并被注入了切自真源码的 `heldSince`；`servingRunner()` 同样注入它（原来那条「耐心 + 没在跑的时间」的源码检查改为对 `held()` 断言）。`repair()` 现在是六个用例：

1. forward 在第一次 attempt 里被换掉 → 第二次成功，`ensures=2, rebases=2, drops=1`（每个 chance 各一次 claim），有「newer dial」也有「the turn was resumed after the outage」；
2. 带 code 的拒绝 → 只跑一次（`ensures=1, rebases=1, attempts=1`），原话报出，不许编造移动过的 forward；
3. 两次都 `ECONNREFUSED` → 恰好两次，移动那句只说一次，结束的拒绝被原文引用；
4. **第十三场**：`rebase` 先拒两次、第三次答出 base → 只驱动一次就续跑（`rebases=3, ensures=1, attempts=1`），日志里既没有「newer dial」，也没有「could not be resumed」——等 claim 本身不是一个事件；
5. `rebase` 一直拒 → 在 1 s 耐心上结束，`ensures=0, attempts=0`，日志恰好一句 `the tunnel did not hand this slot a session within 1 s; the turn was not resumed`（不是每问一次说一句）；
6. watcher 从第 50 次询问起报 5 s 冻结 → 询问次数从 253 涨到 1503，仍然在 deadline 上结束——工程时间、而且仍然是有限的。

全量 `bash tmp/jssweep2.sh`：`passed=149 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`node tests/about-version-test.js`、`python3 -m tests.release_graph_check` 全过。

### 这一版没改的

- **supervisor 的 reap 照旧**（`_stale`、`LEASE_DEFAULT_S = 120.0`）。这一轮又出现两次 reap：`07:56:30` `ab2eb6068fb7` silent 300.7 s、`08:13:47` `812bcbdfc8c5` silent 300.4 s。两次都落在「窗口静默 **且** 子进程自己报没有在飞的东西」上，没有一条「活着的进程被误判」的证据，所以不改。
- **`35409` 的确切来源没有定位**：`08:27` 那次 `classifyFailure` 拿到的是原 drive 的旧 base（`07:51` 那一代的 forward），不是第二次 attempt 的。新修法不依赖这条溯源（两次 attempt 都重新 claim），留着。
- **竞赛仍在**：恢复在旧 hop 上 claim，梯子的重拨同时在换 hop。这一版是吸收（被拒就等、被换就再 claim），不是消除。要消除得让 `serving()` 在 drive 之前再看一眼 slot 的 executor 是否已被换掉——今天没有证据说这不够。

只能靠现场确认的还是一件事：下一次「运行中切后台超过 5 分钟再回来」是否还弹框。如果还弹，要的是 `the slot's claim was still refused under the turn` / `the turn could not be resumed` / `the tunnel did not hand this slot a session within` 这三句里的哪一句，加上时间戳。

## 23. 本地 forward 自己说自己的 route（第一刀：纯增量）

上一节末尾留的是现场确认（切后台 >5 分钟是否还弹框），但在那之前先动的是已经诊断清楚的东西：自愈/恢复链路上仍然有「互相猜」的模块，而事实源 `ui/src/host/journal.ts` 没有本地 forward 的声音。

第八场真机已经把这个缺口写成了一行日志：`hop` 宣布 `up` 之后 **13 秒**，`[phase] local forward listening` 才出现。这 13 秒里 `hop: up` 是真的、`binding: bound` 是真的，但 **没有任何模块能回答「本地 listener 在不在听」**——于是恢复只能从错误码猜、从轮询问、从 `{verdict:"doubt", why:"no-route"}` 推理。这一版把第六个 channel `route` 交给唯一知道答案的作者：**本地 forward 的主人**。

这是约定好的三刀里的第一刀，**纯增量、不改任何现有行为**：

### `route` 的定义（`journal.ts`）

- 作者：`forward`；唯一写入点是 `ui/src/host/tunnel-lifecycle.ts`（`tests/journal-authors.test.js` 的 `SITE` 表把 `forward` 钉在文件上，其它文件不能写）。
- 词表：`["listening", "closed"]`。原因：`["opened", "released", "replaced", "hop-down"]`——`opened`（自己开）、`released`（自己放）、`replaced`（同一端口被重绑换掉）、`hop-down`（hop 结束带走了它）。没有 `"dropped"`（它在 `tests/journal-view.test.js` 的结论词黑名单里）。
- 身份：`["target", "url", "via"]`——哪个 listener（`supervisor` | `session`）、它服务的本地 URL、它通往的机器（`tunnelId`，与 executor/binding 同一套键）。`listening` 必须带 `target` + `url`；`closed` 必须带 `target`。`target` 不是这两个之一会在存在性检查之后抛 `not-a-target`。
- **一个 channel、两个 listener**：fold 按 `route:<target>` 分别保留 epoch 与最新条目，`doc.route = { supervisor, session }`。`unheard` 对缺失的 listener 报 `route:supervisor` / `route:session`（排在最后），`stale` 返回 `{stale:true, channel:"route:<target>", epoch, current}`。
- 新导出纯函数 `routeGap(doc)`：`binding` 为 `bound` 且 `route.session` 不是 `listening` 时，给出「bound for session X 而 route:session 是 closed / 还没听说」这一句；否则 `null`。**这一版只加函数与测试，不做消费**——第二刀才让恢复订阅它，不再问 `rebindSessionBackend`。

### 谁在什么时候说（接线）

- `openSessionForward(remotePort, journal?)`：入口先分 epoch（在 `freePort/listen` 之前，晚到的旧 close 不能覆盖新 listener），listen 成功后向该 slot 的 journal 发 `listening/opened`（带真实 localPort、`via` 机器）；`close()` 发 `closed/released`；`stopTunnel` 对每个 session forward 发 `closed/hop-down`（只关 route 记录，server 照旧关）。
- `openSupervisorRoute(url)` / `closeSupervisorRoute(cause)`：`tunnel-connect.ts` 在 `local forward listening` 日志之后、health gate 之前发 `listening/opened`；`reopenForward` 换 listener 前发 `closed/replaced`；`tunnelGone` 和 `stopTunnel` 在清掉 `state.target/currentUrl` 之前发 `closed/hop-down`。`state.routeOpen = { url, via, epoch }` 记住这次开的 listener，close 时用它，不在 teardown 之后再读已清空的字段。`routeWhere()` 依次读 `state.target` → `state.id` → `"the window's own tunnel"`，不编造主机。
- 收件人：`host-core.routeJournals(info)` 按**机器**选 journal（`info.target === "supervisor" && info.via && wb.remote && wb.executor === info.via`），**不按 url**——redial 会换 url，旧的 url 指向的是已经被替换掉的死端口。`main.ts` 与 android host 通过 `setRouteJournalSource` 注入；`tunnel-lifecycle.ts` 不反向 require `host-core`（模块图不变）。
- 本地 slot：local executor 的 `forward` 经 `tunnel.openSessionRoute("http://127.0.0.1:" + port, LOCAL_ID, journal)` 也会说 `route:session`，`via` 为 `local`。「bound 却没有 route」必须意味着真的有问题，而不是「本机根本不需要 listener」。没有 `openSessionRoute` 的旧假件仍走原路（有 `typeof` 守卫）。
- `tunnel-connect.ts` 的 `tunnelGone` 不走 `stopTunnel`，所以它额外对 `state.sessionForwards` 逐个 `closeSessionRoute(..., "hop-down")`，保持「hop 没了，它带走的 listener 都说了」。
- `compatSurface("lifecycle", [...])` 与 attach 返回对象同步加入新名字；`ssh-tunnel.ts` facade 暴露 `setRouteJournalSource` / `openSessionRoute`。

### 页面只照抄（`ui/src/renderer/journal-view.ts`）

`ORDER` 变成六个 channel（`route` 在 `hop` 之后），`factsOf` 对 `route` 逐 target 出 `route:supervisor` / `route:session` 两行；`saidOf` 新增 `label` 参数并把 `ident.url` 画成 `at <url>`、`ident.via` 画成 `via <via>`。页面仍然没有计时器、没有第二个流、没有自己的结论词；两个 listener 都 unheard 时画 `route:supervisor: not heard · route:session: not heard`。

### 钉住它的测试

- `tests/journal.test.js`：新增整段 `5b`——缺身份、`not-a-target`、`not-this-channels`、双 target 共存、per-target epoch stale（`channel: "route:session"`）、`routeGap` 四态（bound+closed / bound+unheard 两句全文）。
- `tests/journal-route.test.js`（新）：真起 `tunnel-lifecycle.attach`（`stateFor` 的状态对象）+ 真 `net` listener——supervisor 的 open/close/replaced/hop-down 与 `via` 的三种来源（target id、`state.id`、无名 hop）；session forward 只告诉自己的 journal、`released` 只发一次、`stopTunnel` 对两个 listener 都发 `hop-down`；local executor 经 `openSessionRoute` 说 `via=local`；旧假件没有 `openSessionRoute` 仍然正常 forward。
- `tests/journal-view.test.js`：两行 `route:*` 的 `said`/`title`（含 `at <url>`、`via <via>`）、整串 `factsLine(null)`、结论词黑名单。
- `tests/journal-push.test.js`：unheard 七项、push 计数、`routeJournals` 按机器/无视 url 的 6 段。
- `tests/journal-authors.test.js`：`EXPECTED` 四张表加 `route`、`SITE.forward`、导出清单加 `routeGap`；`tests/host-core.test.js` 的 unheard 期望同步。
- 全量 `bash tmp/jssweep2.sh`：`passed=150 failed=0`（上一版 149，新增的正是 `journal-route.test.js`）；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；两个 `tsc --noEmit` 无输出；`python3 -m tests.release_graph_check` 全过。

### 这一版没改的

- **行为零变化**：`outage.ts` 的 `unreachableSession` / `classifyFailure` / `untilServing` / `claimBase` / `rebindSessionBackend` 一行没动，`routeGap` 还没有调用方。
- 第二刀（恢复从「问」改成「订阅 `route`」）与第三刀（恢复文案归作者）留给后续版本；真机确认清单照旧：下一次切后台 >5 分钟若还弹框，要三句原话之一与时间戳。

## 24. 恢复不再问，改为读（第二刀：事实源回答「wire 在不在」）

§23 把 `route` 交给本地 forward，但还没有任何调用方：恢复仍然在**问**——问 executor 的 `status().active`（`serving()`）、每隔 `HOP_POLL_MS` 再问一次 claim（`claimBase` 的 sleep 循环）、以及从错误码猜 wire 的状态。三个模块各自持有一份超时，各自猜对方知道什么，所以日志只能描述「猜了几次」，不能描述「wire 说了什么」。

这一版把恢复改成**订阅**。它只做两件事：读一次 fold 当作现在的事实，然后订阅，等事实变了再动。

### 事实怎么读（`ui/src/host/outage.ts`）

- `wireState(doc)` 只有三个答案：`true`（`binding: bound` 且 `route:session: listening`，或 `hop: up`，或 `route:supervisor: listening`）、`false`（`hop: down`/`dialing`，或 `route:supervisor: closed`）、`null`（**没有证据**：`!doc` 或三个 channel 全都没听说过）。`null` 不是 outage——沉默不是事实，这是整条链路上最容易搞反的一格。
- `wireSignature(doc)` 是 `hop | route:supervisor | binding` 的紧致签名，**故意不含 `route:session`**：那个 listener 由本次 claim 自己打开，把它算进签名，每次被拒都会像「有新事实」而空转——那就是旧的轮询换了个名字。
- `waitForFact(journal, wake, loop, startedAt, budgetMs, sayGap?)`：**一次** `journal.subscribe` + **一个** deadline timer（**不 unref**，否则进程空闲时定时器不会把事件循环叫醒）。订阅之后**立即再读一次 fold**，防止「读快照」与「挂订阅」之间落下的那条事实被漏掉。冻结的时间照旧退还：`the engine was not running for X of the wait: the wire gets that time back`。
- `untilServing(journal, say, loop)`：没有 journal → 一次尝试（`true`）；`wireState` 为 `null` 或 `true` → 立刻继续；为 `false` → 说 `the tunnel is not serving this slot yet; waiting up to N s for it to come back`，等事实或超时，成功说 `the tunnel is serving again`，失败说 `the tunnel did not serve this slot again within N s; the turn was not resumed`。
- `claimBase()`（`redriveAfterOutage` 内）：`startedAt` 在入口取一次；每轮先记签名 → `await rebase()`；成功就返回；**如果 ask 期间签名变了，这次拒绝已经是旧 wire 的判决，立刻再问一次，不等待**；否则 `waitForFact` 等签名变化再问；超时打印 `the tunnel did not hand this slot a session within N s; the turn was not resumed`，并在文档说得清时追加 ` (${routeGap(fold)})`——那句是 `binding is bound for session <id> and route:session is <value>`，把两个事实摆出来，而不是猜一个原因。没有 journal 时：**问一次就是答案**，同一句结束，不按时钟再问。
- `redriveAfterOutage` 的 `serving?: () => boolean` 换成 `journal?: any`，其余（`err/payload/inst/watch/say/dropForward/rebase/ensure`）不变。`ui/src/host/main.ts` 与 `android/host/src/android-host.ts` 都传 `hostCore.journalFor(<slot>)`，并删掉 `executors.get(id).status()` 的检查。

### 收件人按机器，不按 URL（`host-core.journalsOnHop`）

`hop` 事实必须送达「这台机器上的 slot」，而重拨会换 URL。`journalsOnHop(hop?)` 因此按**机器**选收件人：`hop.id`（tunnel id）或 `hop.target`（host/user/port，`sameTarget` 补齐缺省的 22 口），对着 `wb.executor` / `wb.target` 比；**不看 URL**；`hop` 为 `null` 表示所有 remote slot；裸字符串按机器 id 处理（传 URL 字符串匹配 0 个，这是被钉住的错误用法）。

### 测试按新机制重写，不是打补丁

- `tests/run-unreachable-test.js`：`sandbox({patience})` 提供假时钟、假 timer 队列、假 journal（`fold`/`subscribe`/`heard`/`listeners()`/`timers()`）与假 loop（`suspendedSince`/`onGap`/`freeze`），然后切片装入**真实的** `unreachableSession` / `heldSince` / `resumeMove` / `wireState` / `wireSignature` / `waitForFact` / `untilServing` / `redriveAfterOutage`，`routeGap` 与 `loopWatch.describe` 用真的。wire 的 7 组用例全部由事实驱动（`bound + closed`、`hop dialing`、全是 `null` 时不算 outage 等）；repair 用例重写到 1–6，新增两组：ask 期间落事实 → **立刻**重试（不等待、也不产生一次「放弃」的日志）；freeze 不消耗 claimBase 的 deadline。shape 断言改成：源码里不得再出现 `.status()` / `sleep` / `HOP_POLL_MS` / `CLAIM_ASK_MAX_MS`，timer 不得 unref，签名里不得含 `route.session`。
- `tests/journal-push.test.js` 第 6 段：改成 hop 对象投递，并新增「tunnel id 命名机器」「target 命名机器」「另一个 port 是另一台机器」「重拨换 URL 仍送达」「裸字符串是机器 id、URL 匹配 0」「null ＝ 所有机器」。

### 验证

`node tests/run-unreachable-test.js`、`journal`、`journal-authors`、`journal-push`、`journal-view`、`journal-route`、`host-core`、`ssh-tunnel`、`tunnel-reuse`、`host-built`、`run-session`、`android-assets` 全部 `all checks passed`；两个 `tsc --noEmit`（host / renderer）无输出；全量 `bash tmp/jssweep2.sh`：`passed=150 failed=0`；`python3 -m tests.release_graph_check` 全过；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`。

### 这一版没改的

- **第三刀没动**：恢复文案仍然由恢复自己写。`routeGap` 现在只是被**引用**进日志，作者（forward）还没有直接把「我在不在听」说成一句给用户看的话。
- **竞赛仍未消除，只是被吸收**：恢复可能在一条正在被重拨换掉的 hop 上 claim。区别是现在**事实一到就立刻重试**，不再靠 sleep 撞时机；要真正消除，得让 claim 的目标 hop 本身成为一个事实。
- `strandClaim` 之后 binding 仍然说 `bound`（那条「不完整事实」没改）；这一版只是让恢复在日志里用 `routeGap` 把两个事实并排说出来。
- supervisor 的 reap（`_stale`、`LEASE_DEFAULT_S = 120.0`）、`VERSION` 的两套策略互覆盖、`agent/core/lock_reconcile.py:407` 的墓碑、`35409` 的归属，照旧留着。

还是只能靠现场确认：下一次「运行中切后台超过 5 分钟再回来」是否还弹框。若还弹，要的是 `the tunnel did not serve this slot again within` / `the tunnel did not hand this slot a session within` / `the turn could not be resumed` 这三句里的哪一句，加上时间戳。

## 25. 恢复只说自己做的事，wire 的事引用作者原话（第三刀：文案归作者）

前两刀把「wire 在不在」变成了唯一的 fold 事实。但恢复链路的日志里还剩一批**没有作者的话**：`the session it was using was reaped`、`(a newer dial re-bound it)`。这两句都不是任何模块说过的，是恢复自己替 session / 梯子下的结论。这一版把这条规则做成机械的：**恢复只陈述自己做的动作（等、没等下来、续跑、没续跑），凡是关于 hop / forward / binding 的内容，一律引用事实源里作者自己的话。**

### 作者的词与引用（`ui/src/host/journal.ts`）

新增两个纯函数并导出：

- `wordsOf(entry)`：把一个 fact 拼成作者原话 `value` + 可选 `" (cause)"` + 可选 `" [ident...]"`，ident 按 `status, session, where, url, via, project, slot, detail` 的固定顺序列出；**跳过 `target`**（route 的 target 已经由 `route:supervisor` / `route:session` 这行承担，重复写等于说两遍）。非字符串 value 或空 entry 返回 `null`。
- `wireWords(doc)`：只取与 wire 有关的四条线——`hop`、`route:supervisor`、`route:session`、`binding`——输出 `"<channel> <words>"`，用 ` · ` 连接；**只有被说过的 channel 才出现**（没人说过就是缺席，不是 `unknown`）；四条全无返回 `null`，让调用方直接省掉括号而不是打印空括号。

### 恢复里只有两种句子（`ui/src/host/outage.ts`）

- `wireQuote(journal)`：`try journal.fold() → wireWords(doc)`，任何异常返回 `null`（不能回答的文档不是关于 wire 的事实）。
- `withWire(sentence, journal)`：有引用就 `sentence (引用)`，没有就是 `sentence`。

恢复自己的行为句保持原样并由恢复说：`waiting up to N s`、`the tunnel is serving again`、`the tunnel did not serve this slot again within N s; the turn was not resumed`、`the tunnel did not hand this slot a session within N s; the turn was not resumed`、`the turn was resumed after the outage`、`the turn could not be resumed`。所有陈述 wire 事实的句子末尾都过 `withWire`：

- `untilServing` 的三句（开始等、回来、放弃）各带一份 `(<wire words>)`，引用的就是让它醒来/让它超时的那份文档；`waitForFact` 给的冻结退还句 `the engine was not running for X of the wait: the wire gets that time back` 不变。
- `classifyFailure` 的 `where` 增加可选 `journal`，不可达那句变成 `the session could not be reached: <err> (<wire>)`；`fold` 抛错时退回裸句（测试钉住）。
- `claimBase` 超时优先 `routeGap(journal.fold())`（bound + session route 没在听，这两条事实并排说出），没有 gap 形状时退回 `wireWords(journal.fold())`；代码里保留 `routeGap(journal.fold())` 字面量，shape 测试直接断言它。
- `redriveAfterOutage` 的开场白不再推断 session 的下场：有近期冻结 span 说 `the engine was not running for <X>`，没有说 `the session answered nothing (<err>)`，整句拼接为 `<why>; re-binding and resuming the turn (<wire>)`。**删掉 `the session it was using was reaped`**（是否被 reap 只有 supervisor/session 自己知道，而且要由 fold 里的事实说）。
- 两次 attempt 之间的那条也不再点名作者：`the session could not be reached under the turn: <msg>`（或 claim 没下来时 `the slot's claim was still refused under the turn: <msg>`），附带 `wireWords` 引用。**删掉 `(a newer dial re-bound it)`**——是谁换了 forward 不是恢复该猜的。

### 两个 shell 把 slot 的文档交给分类器

`ui/src/host/main.ts` 的 `runFailure` 现在把 `where.journal` 传给 `outage.classifyFailure`，且 `dropForward` 只在真的有 `winId` 时给；五处 `e.sender` 的 `runFailure` 调用、base lookup 的 catch、`ensureRunInstance` 的失败路径都传 `hostCore.journalFor(<wc/e.sender>, slotId)`（不能传假 `{id}`：`journalRow` 会用传入对象覆盖 `row.wc`）。`android/host/src/android-host.ts` 的 `runFailure` 同样在 `slotId` 是字符串时传 `hostCore.journalFor(window, slotId)`。两边都构建产物已重新生成（host 53 模块、renderer 39 模块、android 4 模块）。

### 钉住它的测试

- `tests/journal.test.js` 5b：`wordsOf({value:"closed", cause:"hop-down", ident:{target:"session"}}) === "closed (hop-down)"`（跳过 target）、`binding bound (claimed) [session s-9, where local]`、`wireWords(j.fold())` 拼出 `route:supervisor … · route:session … · binding …`、空文档/`null` 返回 `null`。
- `tests/journal-authors.test.js`：导出清单加入 `wireWords` / `wordsOf`；作者的作者表与结论词黑名单照旧。
- `tests/run-unreachable-test.js`：`sandbox()` 注入从真源码切出的 `wordsOf` / `wireWords` / `wireQuote` / `withWire`；classifier 用例断言不可达日志确实带 `(route:supervisor …)` 且 `fold` 抛错退回裸句；wire 用例断言三句等待/回来/放弃都引用作者原话（`route:supervisor closed (hop-down)`、`hop up (opened) [where …, detail …]` 等）；repair 用例新增「无 routeGap 时超时句退回 wireWords」与「有近期 span 时 why 句为 `the engine was not running for 6m 12s; re-binding and resuming the turn (<wire>)` 且全日志不含 `reaped` / `newer dial`」；shape 断言断言 `withWire(` 存在、旧结论短语不在源码里。`tests/resume-turn-test.js` 的 `run:state` 断言同步到带 journal 的 `runFailure` 形状（5 处计数不变）。

### 验证

`bash tmp/jssweep2.sh`：`passed=150 failed=0`；`python3 -m tests.release_graph_check` 全过；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；ui host 与 android host（用 ui 的 tsc）`--noEmit` 均退出 0；`node build-host.js` / `build-renderer.js` / `android/build-host.js` 重建后 `tests/host-built.test.js` 的 `--check` 通过。

### 这一版没改的

- **竞赛仍然只是被吸收，没有消除**：恢复仍可能在一条正在被重拨换掉的 hop 上 claim；事实一到就立刻重试已经做到，但要真正消除，得让 claim 的目标 hop 本身成为一个事实。
- `strandClaim` 之后 binding 仍然说 `bound`（「不完整事实」仍在）；这一版只是让恢复把 `routeGap` 与 `wireWords` 并排引用出来。
- 页面 `ui/src/renderer/journal-view.ts` 的 `saidOf` 仍是自己的一套 value+cause+ident 模板（它显示的仍是同一份 fold，但还没改用 `journal.wordsOf`）；刀 3 只收口了恢复链路的日志。
- supervisor 的 reap（`_stale`、`LEASE_DEFAULT_S = 120.0`）、`VERSION` 两套策略互覆盖、`agent/core/lock_reconcile.py:407` 的墓碑、`35409` 的归属、`stopServer()` 整机 pkill，照旧留着。

现场验证仍然只能等下一次「运行中切后台超过 5 分钟再回来」：日志里应当看到自己的动作句后跟 `(<作者原话>)`，而不是 `the session it was using was reaped` 或 `a newer dial re-bound it`。

## 26. supervisor 不再回答时，先恢复回答者，再问同一个问题（0.2.30）

现场故障（`phone-659a55-2026-12-16T17-57-34-864Z.log` + `/tmp/clutch-server.log`）：手机冻结 6m27s，期间 supervisor 以 silent 301.4s reap 了会话 `f6f2dd921843`，43 秒后 `idle, exiting`。恢复后 heartbeat 经 forward 打到 supervisor 端口只得到 `other side closed`（没人可答），`rebindSessionBackend` 把 null 当作 doubt 保留 `bound` claim；之后每次重连都被旧 claim 的 `kept session (unreachable)` 挡住，恢复订阅的 `wireSignature` 只含 `hop|route:supervisor|binding`、不含 `route:session`，等满 120s 超时，用户只能退出重进。

根因是把「supervisor 没回答」当成了关于会话的判决。supervisor 是唯一能回答会话的人；它 reap 掉会话再自己退出，就没人可问。而恢复链路只会等事实，从不去恢复这个回答者；heal 要 15s 一轮，重启又会被下一次冻结或 teardown 打断。

### 先恢复回答者，再问同一个问题（`ui/src/host/host-core.ts`）

- `startSessionOn`：`supBase` 改为 `let`，restart 成功后 `supBase = ex.base() || supBase` 再重试 start（原先 `ex.base() || supBase` 会把重启后可能已变化的地址换回旧值）。
- `rebindSessionBackend`：heartbeat 返回 null（unreachable）且 `ex.restart` 可用时，先记 `session <id> could not be asked about (<why>); asking <ex.id> to recover its supervisor`，调一次 `ex.restart()`（异常包成 `{ok:false,code:"unknown",error}`）；成功则 `supBase = ex.base() || supBase` 并用**同一个问题**再问一次 `supervisorSessionHeartbeat`——第二次的 false（404）走既有 `gone` 路径，释放旧 claim、`binding unbound`、起新会话；仍为 null 则更新 doubt 的 why。restart 被拒（例如远端有 run）或仍无回答时保留 doubt，不起第二个会话，日志 `session <id> not asked again: <ex.id> was not recovered: <error>`。

### 恢复 supervisor 是一个动作，不是一次重启（`tunnel-lifecycle.ts` / `executors.ts` / `ssh-tunnel.ts`）

- `restartRemoteServer` 按 hop 单飞：原逻辑改名 `restartOnce()`，`restartInFlight` 让并发调用共享同一个 promise 并在结束后清理。heal 与一个等不到回答的 claim 可能同时发问，两个 stop/start 竞速会把第一个刚拉起来的 server 再杀掉。
- 新增单飞 `recoverSupervisor()`（`recoverInFlight`）：先用 `remoteServingState(state.lastProbe || {}, HEAL_EXEC_MS)` 经 exec 问远端**自己**（一条 forward 不经过的路径）是 SERVING / WEDGED / DOWN，日志 `far side reports <verdict> (a claim could not ask its supervisor)`：
  - `SERVING` / `UNMEASURABLE`：绝不 pkill，只 `reopenForward({kind:"closed"|"unknown"})`，成功 `{ok:true}`，失败 `{ok:false, code:"forward", error}`；
  - `DOWN` / `WEDGED`：交 `restartRemoteServer()`（它自己的 `remoteRunsInFlight` 检查仍会在远端有 run 或问不到时返回 `{ok:false, code:"busy"}`）；
  - 抛异常：`{ok:false, code:"wire", error}`。
- `executors.ts` 的 tunnel executor `restart()` 优先调 `hop().lifecycle.recoverSupervisor()`，没有则回退 `restartRemoteServer()`（fake lifecycle 测试仍走旧路）。`ssh-tunnel.ts` facade 与 `tunnel-lifecycle.ts` 顶部导出/compatSurface 名称表加入 `recoverSupervisor`。

### 钉住它的测试

- `tests/host-core.test.js`：18 的 heartbeat base 断言更新为 `[FAR_BASE, FAR_BASE, "http://127.0.0.1:9999"]`（恢复后多问一次才换 hop），19 的 sid 断言更新为 `["s1","s1","s1"]`；新增 18b 模拟 reap 后 idle-exit（heartbeat 返回 null、`dropSlotForward`、`ensureSlotBackend`）：restart 恰好一次、`sessions.calls.started.length === 2`、binding session 变成 `s2`、日志含 `asking me@far.example:22 to recover its supervisor`。
- `tests/tunnel-reconnect.test.js` 新增 6e-bis 覆盖 `recoverSupervisor`：(a) 远端 SERVING → `ok:true`、`started===0`、`stopped===0`（只修 forward，不杀 server）；(b) 远端 DOWN 且 idle → `ok:true`、`started===1`、`stopped>=1`；(c) 远端 `runs=1` → `{ok:false, code:"busy"}` 且 `stopped===0`、`started===0`（运行中的远端不碰）。

### 验证

`bash tmp/jssweep2.sh`：`passed=150 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；`python3 -m tests.release_graph_check` 全过；ui host 与 android host（用 ui 的 tsc）`--noEmit` 退出 0；`node build-host.js` / `build-renderer.js` / `android/build-host.js` 重建为 host 53 模块、renderer 39 模块、android 4 模块。

### 这一版没改的

- `wireSignature` 仍不含 `route:session`，`wireState` 在 `hop.value === "up"` 时直接返回 true：若 restart 被拒（远端有 run）或恢复后仍无回答，claim 会保留 `bound`，`claimBase` 仍可能白等满 120s 才报 `routeGap`。下一刀应让「binding 处于 doubt/unreachable」本身成为恢复会醒来的事实，或把 `route:session` 纳入签名。
- 历史欠账照旧：`stopServer()` 整机 pkill、`VERSION` 两套策略互覆盖、`agent/core/lock_reconcile.py:407` 的墓碑、`35409` 归属、supervisor 的 reap/`silent 300s`、`tests/tunnel-reuse.test.js` fakeLifecycle 缺方法、页面 `ui/src/renderer/journal-view.ts` 的 `saidOf` 未改用 `journal.wordsOf`。

现场验证等下一次「运行中切后台超过 5 分钟再回来」：日志应先出现 `session <id> could not be asked about (<why>); asking <ex> to recover its supervisor` 与 `far side reports …`，随后第二次 heartbeat 拿到 404 就释放旧 claim、起新会话；若远端已死且空闲则一次重启后同样拿到 404。不该再出现一直 `kept session (unreachable)` 直到 120s 超时。

## 27. 只换 supervisor，不碰会话子进程（0.2.31）

现场故障（`phone-659a55-2026-12-17T04-36-13-657Z.log` + `/tmp/clutch-server.log`）：04:44:58Z supervisor 建会话 `ee37079e6350`（port 46677），手机冻结 18m48s（04:45:40→05:04:30）；期间 supervisor 以 silent 301.6s reap 会话，04:51:06 `idle, exiting`。05:04:30 恢复，`[heal] far side reports DOWN (a claim could not ask its supervisor)`，随后重启被 `busy` 永久拒绝：`the far host has 12 sessions that could not be asked whether a run is live, so its server was not restarted`。远端有 12 个历史遗留/卡死的会话子进程（约 6 对 Dec 4–10 的 `.clutch-server/agent-server` PyInstaller 父+子，加上 Dec 14 的 2 个 `python3 -m agent.server`），健康询问永远答不上来；旧探针串行对每个卡死进程等 2s，整轮耗时约 12.3s，已贴近 `HEAL_EXEC_MS=12000`，进程再多就会超时变成 `measured:false`，并可能漏掉真正 in-flight 的进程。

根因有二：重启路径的 `stopServer` 是一条 `pkill` 覆盖 supervisor **和**会话子进程（`[a]gent-server` / `[a]gent\.server`），所以「有无法询问的子进程」必须拒绝重启；而旧版本崩溃留下的孤儿子进程永远不会消失，于是同一条拒绝条件把重启永久锁死。05:13:34 用户重新连接时 bootstrap 在 DOWN 状态下直接 start（只启 supervisor、不碰旧子进程），heartbeat 拿到 404 释放旧 claim、新建会话 `94c2d04421e5`（port 42435）——证明「只换 supervisor」可行。

### 只停 supervisor（`ui/src/host/tunnel-bootstrap.ts`）

- 新增 `SUPERVISOR_PATTERNS = ["[a]gent-supervisor", "[a]gent\\.supervisor"]`、`stopSupervisorCmd(strategy, signal)` 与 `stopSupervisor(probe, strategy)`。停机流程抽成 `stopAndProve(probe, cmd)`：SIGTERM → 等端口 → SIGKILL → 等端口 → 仍被占用时给出 `ps`/`ss` 诊断；`stopServer` 与 `stopSupervisor` 共用它，返回结构和错误句不变。
- 原 `SERVER_PATTERNS` / `stopServer` 保留给 reinstall：替换正在执行的二进制/整棵代码树前必须停掉所有拼写（含会话子进程），否则旧子进程继续服务旧代码、部分文件系统还不允许覆盖执行中的二进制。
- connect 的 `WEDGED` 分支从 `stopServer` 改为 `stopSupervisor`，日志 `replacing its supervisor`；reinstall 分支保持 `stopServer`。两个新名字加入模块返回对象与 `compatSurface` 名称表。

### 探针并发询问 + 只有实测 run 才拒绝（`tunnel-bootstrap.ts` / `tunnel-lifecycle.ts`）

- `RUNS_PROBE_PY` 不再逐个端口串行 `urlopen`（2s 超时）：先把所有可询问的端口收集进 `asks`，再用 `ThreadPoolExecutor(max_workers=min(32, len(asks)))` 并发 `map(live, asks)` 后汇总 `runs`/`doubt`。一堆卡死子进程不再吃掉整轮 `HEAL_EXEC_MS`，真正 in-flight 的会话也能在预算内被问到。
- `tunnel-lifecycle.ts` 的 `restartOnce()` 改用 `stopSupervisor(state.lastProbe || {}, state.lastStrategy)`；拒绝条件收窄为 `live.measured && live.runs > 0`——只有子进程**实测证明**有 run in flight 才返回 `{ok:false, code:"busy"}`（换 supervisor 会丢失它内存里的会话记录，重连会拿到 404；子进程本身不受影响）。
- `live.doubt > 0` 或 `!live.measured` 不再拒绝：日志明确说明无法询问的子进程被保留、只重启 supervisor（`restarting only its supervisor and leaving every session child untouched`），然后继续 stop/start。`healRound` 的 `busy` 语义不变。

### 钉住它的测试

- `tests/tunnel-reconnect.test.js` 第 1 节新增 `stopSupervisorCmd` 覆盖：提取真实命令里的 pattern，断言匹配 bundle/pylibs 两种 supervisor（含 nohup 前缀 shell）且不匹配两种 session child、不匹配 pkill 自身 shell/进程、不匹配无关进程，并验证 `-9` 升级。
- 6d 拆开：`runs=1` 仍以 `busy` 拒绝且零 pkill/零 start；新增 `doubt=12` 与 `no /proc` 两种 flavour 走成功重启，断言 `started===1`、hop 存活、所有 pkill 命令只含 supervisor pattern、不含任何 session-child pattern。
- 6e 追加断言：普通 crash-and-restart 的 pkill 也只杀 supervisor；6e-bis 新增 (d) `DOWN + doubt=12` 时 `recoverSupervisor()` 成功启动一次，且只停 supervisor。
- 第 7 节源码断言更新为 `stopSupervisor(...)`、只停 supervisor、`restartSrc` 内不出现 `stopServer(`、拒绝条件含 `live.measured && live.runs > 0`。
- `tests/journal-route.test.js` fake bootstrap 补 `stopSupervisor`。

### 验证

`bash tmp/jssweep2.sh`：`passed=150 failed=0`；`python3 -m tests.supervisor_test`：`SUPERVISOR TESTS PASSED`；`python3 -m tests.release_graph_check` 全过；ui host 与 android host（用 ui 的 tsc）`--noEmit` 退出 0；`node build-host.js` / `build-renderer.js` / `android/build-host.js` 重建为 host 53 模块、renderer 39 模块、android 4 模块。

### 这一版没改的

- 远端 12 个历史卡死子进程刻意未手工清理，留作本版真机验证夹具：恢复时日志应出现只含 `[a]gent-supervisor` / `[a]gent\.supervisor` 的 pkill，且 `far side reports DOWN` 后不再 `busy`。
- `agent/supervisor.py` 的 idle-exit 仅在 `n==0` 时发生、reap 会停子进程，当前代码不会再造出这类孤儿；历史孤儿仍在远端跑着，也不会被这一版清理。
- `wireSignature` 仍不含 `route:session`；`claimBase` 仍可能白等满 120s。历史欠账照旧：`VERSION` 两套策略互覆盖、`agent/core/lock_reconcile.py:407` 的墓碑、`35409` 归属、supervisor 的 reap/`silent 300s`、`tests/tunnel-reuse.test.js` fakeLifecycle 缺方法、页面 `ui/src/renderer/journal-view.ts` 的 `saidOf` 未改用 `journal.wordsOf`。

## 28. 熄屏后台冻结：走系统电池设置，不做 OEM 特化（0.2.32）

现场之一：测试机 Xiaomi 25113PN0EC（Android 17 / SDK37，HyperOS `OS4.0.6.0.XPCCNXM`，user build 无 root）。熄屏后 `io.clutch.mobile` 整个 uid 被系统冻结，FGS（`specialUse`）、PARTIAL_WAKE_LOCK、AOSP deviceidle 白名单都拦不住；`dumpsys deviceidle whitelist` 里本来就有 `user,io.clutch.mobile,10380`，所以旧版 `MainActivity.offerBatteryExemption()` 直接 return，用户连提示都看不到。把系统电池页里的省电策略设为「无限制」后，同一指标熄屏为 `cgroup.freeze=0`、logcat 无该 uid 的冻结记录；标准 `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` + `package:` 在这台设备上正好落到该电池详情页。

**这不是 HyperOS 独有的已证结论**：我们只在一台设备上做了完整取证；其它 Android 版本/OEM 也可能在 Doze 白名单之外用各自的省电策略冻结或限制后台进程。因此实现不按品牌分支，不读厂商私有设置项，也不声称某一套私有 key 是"真正的门"：

### 通用处理（`MainActivity.kt` / `strings.xml`）

- 删除 `PowerPolicy.kt`、所有 `Build.MANUFACTURER`/品牌判断、`Settings.System` 私有 key 读取和 OEM 专属文案；`strings.xml` 只保留通用两套（隧道 / 在飞的一轮）文案，文案同时覆盖 AOSP 与厂商省电设置的常见说法。
- 不再用 `isIgnoringBatteryOptimizations()` 短路提示：它只回答 AOSP Doze 那一半，不能证明熄屏后不会被别的电源管理策略冻结。
- 提示改为"每安装一次、有隧道意图或在飞 turn 时问一次"：点「去设置」、点「以后再说」或取消都算已回答（`markBatteryExemptionAsked()`），不会返回后反复弹窗；之后以系统自己的电池设置页为准。
- 跳转只用平台标准 `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` + `package:`，设备不响应时回退到 `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`；由系统决定把它落到 Doze 对话框、厂商电池详情页还是应用列表。`[battery] asking` / `[battery] settings opened` 仍写 logcat（`Log.i`）。

### adb 逐项验证结果与删减（0.2.32 真机）

真机（25113PN0EC / HyperOS OS4.0.6.0，user build）逐项验证后只保留有实证的部分：

- **保留**：标准电池设置深链与通用提示；FGS `specialUse`（`dumpsys activity services` 实测 `types=0x40000000`）；marker 驱动的 `PARTIAL_WAKE_LOCK`（`run-as` 写 `wanted` 后 `dumpsys power` 立刻出现 `clutch:tunnel (partial)`，写 `busy` 保持，两者 `idle` 后立即释放）；`FileObserver` 即时边沿（同一次写入即触发，不等轮询）；`NodeEngine.onExit` 与 service 启动时即时读取 marker；60 秒 `reconcile` 仅作 observer 失效兜底（不再写任何诊断）。
- **删除**：`WifiLock`（及仅它使用的 `ACCESS_WIFI_STATE`）——设备没有 Wi-Fi 连接，只能证明 acquire/release，无法证明对熄屏 SSH redial 的实际收益，属于过度设计；`RuntimeDiag.kt` 与每分钟 `[diag]` 日志——验收后只剩噪音；`Diag.kt` 及临时 log-ship 验收补丁（`ui/src/host/log-ship.ts`、`ui/log-ship.js`、`tests/log-ship.test.js`、`sync-android-host.sh` 的 `UI_NODE` 一行、`android-host.ts` 接线）——按 §8.1 的删除条件整块移除，Kotlin 6 处日志恢复 `Log.x`，host 模块棘轮 53→52。
- **真机观察（只作现象证据）**：无 AOSP whitelist、系统省电策略设为「无限制」时空闲熄屏（`mWakefulness=Dozing`）实测 `cgroup.freeze=0`、logcat 无该 uid 冻结记录。通用实现不依赖这个具体开关名，换到别的 ROM 时由系统标准 intent 打开对应页面。

### 钉住它的测试

- `tests/android-wake.test.js` 第 5、5b 节：断言不再存在 `PowerPolicy`、品牌判断、私有设置 key、Xiaomi/HyperOS 文案；`offerBatteryExemption()` 不靠 `isIgnoringBatteryOptimizations` 短路；「去设置」、以后再说、取消都会记下 asked；通用两套文案存在且说明系统省电/后台限制；`[battery]` 日志仍在；同时钉住已删机制的缺席（无 `WifiLock`/`ACCESS_WIFI_STATE`、无 `RuntimeDiag.kt`/`Diag.kt`、无 `log-ship` 接线）。

### 验证

`tests/android-wake.test.js`、`tests/android-fgs.test.js`、`tests/kotlin-syntax-test.js`、`tests/host-built.test.js`、`tests/android-built.test.js`、`tests/android-assets.test.js`、`tests/about-version-test.js`、`tests/tunnel-ladder.test.js` 全部通过；`bash scripts/sync-android-host.sh` 后 JDK17 `./gradlew :app:assembleDebug -PAPP_VERSION=0.2.32 --offline` 构建成功并安装到真机。

### 这一版没改的

- 历史欠账照旧：`VERSION` 两套策略互覆盖、`agent/core/lock_reconcile.py:407` 的墓碑、`35409` 归属、supervisor 的 reap/`silent 300s`、`tests/tunnel-reuse.test.js` fakeLifecycle 缺方法、页面 `ui/src/renderer/journal-view.ts` 的 `saidOf` 未改用 `journal.wordsOf`。
- `Diag.kt` / `RuntimeDiag.kt` / 临时 log-ship 补丁已在本轮真机验证后删除；设备上旧版本留下的 `files/diag.log` 未清（新构建不再写入）。
