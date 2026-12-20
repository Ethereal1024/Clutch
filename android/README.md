# Clutch Android（M1–M3：引擎打通 + SSH 供给线 + CI 打包/前台服务/窄屏）

WebView 渲染层（`ui/` 原样）+ nodejs-mobile 宿主（`ui/` 纯 Node 子集原样）+
一个最小 Kotlin 壳。手机没有 pip/bash、没有 Chromium 网络栈，所以它与桌面端共用
宿主 JS，另换三样东西：引擎（nodejs-mobile 的 `libnode.so`）、后端供给（CI 预构建的
pylibs tar）、以及一层只负责起引擎与端 WebView 的 Kotlin 壳。

谁跑什么，一句话：**这个 libnode 宿主就是主循环所在的那一半**。模型流、上下文、压缩、
提示词、工具编排都在 `ui/run.js` 一带，与桌面 Electron 主进程是同一份代码；Kotlin 壳只做
三件事——起引擎、端 WebView、把进程留在前台；`agent/` 里只剩执行层（跑命令、读写文件、
判权限、追加 `.clc`）。所以锁屏时被冻住的只有 WebView（page），循环本身在 host 里照旧跑。

> 下面的复盘按时间顺序记录，会提到 `agent/loop.py`、`agent/core/compaction.py`、
> `tests/loop_test.py` 这些路径——那段代码已随 P4 搬到客户端（`ui/run.js` / `ui/context.js`），
> 复盘本身不改写。

```
android/host/                  宿主 JS（仓库源码，随包分发）
  index.js                     nodejs-mobile 入口：main() → 装配 + 桥
  android-host.js              装配：provider 注册 + host-core + 桥 handlers
  bridge-server.js             loopback HTTP 桥：POST /api/<ns>/<m> + GET /events (SSE)
  artifact-provider-android.js N3：CI 预构建 pylibs tar 下载器（M2 已接线，经 server-bundle 的 artifact provider seam 注册）
app/src/main/
  AndroidManifest.xml          壳的声明：activity/service/权限 + 启动器图标
  res/                         启动器图标与字符串（图标由 scripts/make-icon.py 生成，勿手改）
  java/io/clutch/mobile/       Kotlin 壳（仅壳：引擎启动 + WebView + 返回键/外链）
  cpp/native-lib.cpp           唯一 C++：setenv(HOME/TMPDIR) → node::Start（pthread）
  jniLibs/<abi>/libnode.so     nodejs-mobile v18.20.4（脚本下载，不入库）
```

## 构建（M3 起一个入口：`scripts/build-android-apk.sh`）

```bash
# 本机（需 JDK 17 + Android SDK 34/NDK 26.3.11579264；libnode zip 已缓存秒过）
scripts/build-android-apk.sh <pylibs-index-url> <版本> clutch-android.apk
# 脚本内部 = 检查盖章不老于 app（第 0 步，早于 JDK 检查）→ 盖章(pylibs-index-url.txt)
# → fetch-android-libnode → sync → 版本戳(assets/ui/version.js 与
# nodejs-project/ui/version.js ← <版本>) → ./gradlew --no-daemon :app:assembleDebug
# -PAPP_VERSION=<版本> → 拷出 APK
```

**盖章不能比 app 旧**：`<pylibs-index-url>` 里 `releases/download/v<X>/` 的 X 若比正在构建
的版本旧，脚本**在第 0 步退出 2**（规则本身是 `scripts/check-pylibs-stamp.sh`，所以不需要
构建机就能复现）。这不是洁癖：远端机器只在 payload 的哈希与索引对不上时才重传，一份
v0.1.55 的索引会把老 agent 永久钉在那台机器上，而新窗口对着它就会报出这个版本早已不存在的
错——空闲的 `.clc` 被答 "project is open in another window"（0.2.1 已删除该句）。debug 构
建的 `<版本>` 是 run id，此时对照树里的 `VERSION`；`latest` 与局域网索引放行；确实要拿一
份旧 payload 做测试，用 `SKIP_PYLIBS_STAMP_CHECK=1` 明说。

索引缓存（`~/.clutch/bundles/pylibs-index-<urlhash>-<apphash>.json`）按 **URL + 本 app 自己
的 build** 双键：`latest` 是会移动的，升级后的 app 不该沿用上一版缓存下来的"最新"，否则那
台机器会一直停在旧 payload 上。

设置里的 **About** 页读的就是那份 `assets/ui/version.js`：构建脚本用**传给 gradle 的同一个
`<版本>`** 重写它（所以手机上看到的号 = `dumpsys package` 里的 `versionName`，包括 tag 构建
与 debug 构建 id）。源码树里该文件与 `VERSION`、`ui/package.json`/`package-lock.json`
是同一个号，由 `tests/about-version-test.js` 钉住——页面没有别的途径知道自己的版本（WebView
没有连到 Kotlin 壳的通道），所以这个戳是唯一的真相。

产物是 **debug 签名 APK**，但签名密钥是**项目自己的**（`android/keystore/clutch.jks`，
`android/app/build.gradle` 的 `signingConfigs.clutch` 同时用在 debug 与 release 上）：
debug 口味保住 WebView 可 `chrome://inspect` 调试，固定证书则保证**新版本能覆盖安装
旧版本**。构建脚本在拷出 APK 后用 `apksigner` 把签名者证书指纹与
`android/keystore/cert-sha256.txt` 对一遍，键不对就直接失败——不让"装不上"留到手机上才发现。

> 历史包袱：v0.1.23 及更早的 Release APK 是 runner 的自动 debug keystore 签的，**每次
> 构建的证书都不同**（实测 v0.1.21 = `6985f0fe…`、v0.1.22 = `7f924a79…`）。如果手机上
> 现装的是这类包，它那把私钥已经随 runner 消失，**只能卸载重装一次**（应用数据会丢）；
> 之后所有版本都同键，覆盖安装即可。若手机上装的是本机构建的包（本机 keystore 指纹
> `07e0784c…7a1a`，本项目的 `clutch.jks` 就是同一把密钥材料），则**无需卸载**，直接覆盖。

密钥口令写在 `android/gradle.properties`（`SIGNING_STORE_*`/`SIGNING_KEY_*`，可用
`-P` 覆盖）：这是个不发布到应用商店的侧载项目，这把钥匙的职责是"升级连续性"，不是
防住一个已经拿到源码的人。

仓库已提交 gradle wrapper 四件套（`android/gradlew*`、`android/gradle/wrapper/*`，
Gradle 8.7，AGP 8.5.2 的最低版本），所以 `cd android && ./gradlew :app:assembleDebug`
不再需要自备 Gradle；Android Studio 路线照旧。

## M3：CI 出 APK + 前台服务 + 窄屏（代码+CI+脚本完成，真机验收待设备）

1. **打包脚本**：`scripts/build-android-apk.sh <index-url> <version> <out.apk>`——
   检查盖章不比 app 旧 → 盖章（N3 的 `pylibs-index-url.txt`，sync 时打进 nodejs-project）
   → libnode → assets → `assembleDebug -PAPP_VERSION=…`。CI 只做薄壳。
2. **双 workflow**：`release.yml` 的 `android-apk` job（打 `v*` tag 触发，
   `needs: pylibs-index`——needs 到的是整个 job，含"tar+索引附到 Release"那步，
   所以盖章 URL 在 APK 开构时已可用；产物 `clutch-android-<tag>.apk` 附到同一
   Release）+ `.github/workflows/android-debug.yml`（手动触发，可选输入
   `pylibs_index_url`，默认最新 Release 的索引；产物只进 workflow artifact，
   不碰 Release——快迭代用，不污染供给线）。
3. **N5 前台服务**：新增 `TunnelService`（`foregroundServiceType="dataSync|specialUse|mediaPlayback"`；
   API 34+ 按 D6 用 `specialUse`——前台服务保的是“一轮在飞的 turn”，
   `dataSync` 的 6h/24h 预算表达不了它；34 以下才用 `dataSync`，那是平台分支不是降级。
   `mediaPlayback` 与 `specialUse`/`dataSync` 同时申报，供 M4c 的音频保活使用。
   manifest 同时声明 `FOREGROUND_SERVICE`/`FOREGROUND_SERVICE_DATA_SYNC`/
   `FOREGROUND_SERVICE_SPECIAL_USE`/`FOREGROUND_SERVICE_MEDIA_PLAYBACK`/
   `POST_NOTIFICATIONS`，并给
   `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` 写明用途）——targetSdk 34 会冻结后台进程，
   隧道/引擎必须有前台才能活过 Activity 销毁。通知渠道 `tunnel`、`IMPORTANCE_MIN`
   （静默常驻）、`START_STICKY`（被杀拉起 → `NodeEngine.ensureStarted` 幂等重启引擎）。
   MainActivity `onCreate` 即 `startForegroundService`，API 33+ 请求通知权限
   （拒绝只影响通知可见性，不影响服务）。这条策略由 `tests/android-fgs.test.js` 守。
4. **N7 窄屏**：`ui/mobile.css`（≤640px 生效；桌面因 media 属性天然 no-op）——
   顶栏换行、`#right` 工作区面板从 320px 侧栏改为 40vh 底部堆叠、弹窗限宽、
   欢迎卡自适应。只动宽度/内边距/排布，不动配色字体。
5. **冷启动竞态修复（顺带修）**：`android-host.js` 的 `start()` 绑定前先
   unlink 陈旧 `bridge.port`（壳以 150ms 轮询该文件；资产重拷的数秒窗口里，
   上一世进程留下的标记会把 WebView 指到死端口，且 EADDRINUSE 漂移可能换端口）。
   回归：`tests/bridge-server.test.js` 种假标记 + 占满 21 端口重试带 → 期望
   启动失败且**不留任何标记**。
6. `build.gradle` 钉 `ndkVersion '26.3.11579264'`（与 CI sdkmanager 安装项逐字
   对齐），`versionName` 走 `-PAPP_VERSION`。

**验证**：全 20 JS 套件 + `tests.selfcheck` 全绿（含新竞态回归）；manifest/
strings/drawable 过 XML 良构检查；两个 workflow 过 YAML 解析；脚本过 `bash -n`；
sync 复跑验证盖章文件与 mobile.css 两条新拷贝路径（有则拷、无则跳）。
Kotlin 与 Gradle 本机无 SDK 编译不了，正确性靠 CI 首跑验证（见下）。

**待验**（CI/真机）：release tag 流水线首跑出 APK；真机上前台服务在回桌面/
锁屏后保活、通知出现、重进 App 自动重连。

## M4：熄屏后的重连（引擎侧补线 + 唤醒锁 + 电池白名单）

**报告**："自动重连要等我把 App 切回前台才发生"——熄屏时也一样。

**根因**：重连的**策略**活在渲染层（`ui/js/conn-lost.js`：`connLostArm` 对
`document.hidden` 直接不布防，隐藏页的定时器本来也已经停了），重连的**能力**活在
引擎（前台服务保活的那半个进程）。隧道一断，唯一会拨号的那半边正被系统冻结。

**修法（JS 侧）**：把同一套拨号阶梯搬进引擎，做成两端共享模块
`ui/tunnel-ladder.js`（**不加任何新桥动词**）：

- 布防只认"用户自己发起且**成功**的 connect"；`disconnect` 与"没有窗口了"的
  `releaseSession` 撤防——没有开机自动拨号（保住 `backend-lifecycle.js` 的
  "nothing here dials it behind their back"）。
- 阶梯就是页面自己的退避表（`CONN_LOST_BACKOFF_MS`：1s 逐级加倍到 128s 封顶，一次
  一个尝试，永不放弃）；断线通知（`tunnel.onTunnelEnd`）到达后先释放已死的转发、
  再布防、最后才广播 `tunnel:ended`。
- 凭据用引擎**已经持有**的那份（`ssh_secrets`），**永不弹窗**：密码主机凭据没了就
  撤防、交回页面的对话框（否则等于把认证失败按退避表循环打，会被 fail2ban 拉黑）；
  用密钥/agent 连上的主机（那次 connect 本来就不需要凭据）照原样重拨。
- 重连成功回调宿主自己的 `ensureWindowBackend`（心跳优先的重认领），远端会话跨跳存活。
- 跳已经活着 ⇒ 撤防，绝不重置一条正在工作的隧道。
- **两条阶梯会撞车，败者不许拆胜者**：页面可见时页面自己也拨号（`conn-lost.js`），首拨
  与引擎阶梯同在 ~1s 落地。后到的那次 `connect` 按 `connectTunnel` 既有规则重置先到的
  那条（`state.sshClient` 在握手前就已装上，所以在飞的那次看起来和死掉的一样），先到者
  于是失败——它的失败路径只允许"仍然持有这条线"的那次拨号执行拆线（客户端身份判定，
  与 `tunnelGone` 同一条规则），否则败者会把刚刚赢下、正在握手的隧道一起拆掉、白丢
  一级退避。（`ui/tunnel-connect.js` 的 catch。）

**修法（Kotlin 侧）**：前台服务只保**进程**，不保**处理器**。熄屏后 CPU 挂起，引擎里
那个本该拨号的 `setTimeout` 要等手机因别的事醒来才会跑——这正是用户看到的症状。

1. 引擎把"用户此刻想不想要隧道"写成 `$HOME/tunnel.state`（`wanted`/`idle`），由阶梯
   **自己的状态变化**驱动（`onState`：阶梯内部的两次主动放弃不经过任何调用点，所以观察
   者必须挂在阶梯上而不是调用点上）。启动时先删掉上一世进程留下的标记。
2. `TunnelService` 用 `FileObserver` 监听 `$HOME` 里的 `tunnel.state` / `run.state`
   （`CLOSE_WRITE` / `MOVED_TO` / `DELETE`），引擎写入即触发 `applyWakeState()`；另有
   60 秒一次的 `reconcile` 作为观察者没收到的兜底。需要时持一把 `PARTIAL_WAKE_LOCK`
   （`clutch:tunnel`），不需要或 `NodeEngine.onExit` 报告引擎线程退出时立即释放，
   `onDestroy` 一律释放。
3. **第二个理由（P5-2）**：隧道关着时，一轮 turn 开局的模型调用照样需要 CPU——只看
   "隧道意图"的话锁会被放掉，屏一黑这一轮就停在半路。引擎另写一个 `$HOME/run.state`
   （`busy`/`idle`），`TunnelService` 的判据变成 `wantsTunnel() || runBusy()`，并且
   `wakeReason()` 把**原因**（隧道 / 在飞的一轮 / 两者）带进日志，电池报告里才分得清
   该修哪一样。这个标记跟着 `ui/run-session.js` 的 busy **边沿**走（`onBusy` →
   `android-host.js` 的 `writeRunMarker`），**不跟租约**：P2-3 的租约在 turn 只"开着"
   （等用户下一句，可能几小时）时仍然持有，照它上锁就是拿电量换安心。开机同样先删
   `run.state`——被 `kill -9` 的上一世留下的 `busy` 会让这一世的 CPU 永远醒着。
4. `MainActivity.onResume` 在"有隧道意图**或**有一轮在飞，且尚未豁免"时**每安装一次**
   问一次电池后台限制提示（P5-3，两个理由各有自己的文案）。平台标准的
   `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` + `package:` 在 AOSP 上是 Doze
   白名单对话框，在其它厂商 ROM 上则可能落到各自的电池/省电详情页；本应用不检查
   `Build.MANUFACTURER`、不读任何厂商私有设置项，也不把
   `isIgnoringBatteryOptimizations()` 当作"熄屏一定安全"的证明——很可能是系统省电
   策略在 Doze 白名单之外单独冻结进程（设备实测中确实发生过）。提示每安装只问一次、
   点「去设置」也算已回答，此后以系统电池页为准。权限：`WAKE_LOCK`、
   `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`；后台启动 Activity 从 API 29 起被禁，所以
   这个问题只能由 Activity 问。

**验证**：`tests/tunnel-ladder-test.js` 新增"观察者"一节（布防/撤防各通知一次、重挂
同一主机不重复通知、凭据消失与"跳已活"两次内部放弃也要通知、观察者抛异常不破坏阶梯）
以及两端 wiring 的源码断言（含标记文件写法与开机清理）；`tests/tunnel-concurrent-dial-test.js`
用假 ssh2 钉住上面那条"败者不拆胜者"的规则（含两组对照：单拨失败仍然自己收尾、
旧行为下该套件会红）；`tests/android-wake.test.js` 把 P5-2/P5-3 的三方 seam 钉成事实
（host / `TunnelService` / `MainActivity` 说的是同一个文件名、同一个词，只有 host 写，
开机清理在 `createBridgeServer` 之前，P5-3 的两个理由缺一即不问）；全 JS 套件 + 离线
`./gradlew --offline :app:assembleDebug` 编译通过，`scripts/sync-android-host.sh` 重新
同步后 APK 的 `assets/nodejs-project/ui/` 里确实带上了 `tunnel-ladder.js`（此前 assets
是旧拷贝，装的 APK 不含这半条命）。

**真机已验证（25113PN0EC / HyperOS OS4.0.6.0，adb）**：
- `dumpsys activity services io.clutch.mobile`：`TunnelService` `isForeground=true
  types=0x40000000`（`specialUse`）。
- 用 `run-as` 写 `tunnel.state=wanted` 后 `dumpsys power` 立刻出现
  `PARTIAL_WAKE_LOCK 'clutch:tunnel'`；切到 `run.state=busy` 仍持有；两者写 `idle` 后
  立刻释放（`FileObserver` + marker 驱动）。
- 在测试机（25113PN0EC / HyperOS OS4.0.6.0）把系统电池页里的省电策略设为“无限制”
  后，熄屏 `mWakefulness=Dozing` 时 `cgroup.freeze=0`、logcat 无该 uid 的冻结记录；
  这是"系统电池页才是权威"的一条现场证据，不是代码里按品牌分支的依据（其它 ROM
  可能没有同名开关或另有冻结策略，通用流程同样把用户送到系统自己的电池页）。
- 已删除证伪或仅用于验收的机制：`WifiLock`（及 `ACCESS_WIFI_STATE`；无 Wi-Fi 连接，
  无法证明相对 CPU 锁的收益）、`RuntimeDiag.kt`（每分钟 `[diag]` 噪音）、`Diag.kt` 与
  临时 `log-ship` 补丁（`ui/src/host/log-ship.ts`、`ui/log-ship.js`、
  `tests/log-ship.test.js`、`UI_NODE` 一行、`android-host.ts` 接线）。`reconcile` 仅作
  `FileObserver` 的兜底保留。
- 仍待人工验证的端到端项：连接成功后锁屏 5–10 分钟、远端断线后不碰手机自动重连
  （`adb logcat -s clutch` 看 `[ladder] attempt`）；以及只发起一轮带工具调用的 turn 后
  锁屏，`.clc` 时间戳保持连续。

## M4b：信任倒计时也会被冻住（permission 的同类问题）

**报告**："permission 也存在相同的问题，它在后台是会被冻结的，这导致自动通过的倒计时
会暂停"——开 Trust 后把 App 切到后台，Allow 按钮上那个 10 秒的自动通过不再倒数，
run 停在提示上。

**根因**：与 M4 是同一个平台行为（N5 的 `TunnelService` 一节：targetSdk 34 冻结后台
WebView 及其定时器）。信任模式的倒计时（"Allow 按钮自己按下去"）此前只活在渲染层
（`ui/js/permissions.js` 的 `setTimeout` 链），页面一冻秒数就停在原处；而
`PermissionGate.require` 按设计**没有超时**——一个冻结但连接还在的页面仍算 attached
（`ui/js/sse-stream.js` 的 `sseSuspend` 就是这条先例），于是 run 永远在等一个屏幕上
早已到点的答复，会话因此不被回收、`.clc` 的写锁也不释放。

**修法**：倒计时的**权威**搬到远端闸门（`agent/core/permission.py`）。`PermissionGate`
新增 `trust` 探针与 `TRUST_COUNTDOWN_S`：等待循环每次轮询都重读探针——开着就从进入
等待（或布防）那一刻起算，到点执行 `resolve(request_id, True)`，也就是**与 Allow 按钮
同一条判决**（因此它同样放行 escape，不像 `auto_allow`/非交互模式那样在 escape 上失败
闭合，并把路径记进工作区）；探针读到关闭就清空 deadline，于是**中途布防从布防起算、
中途撤防立即取消**，和点按钮一模一样。页面只剩**显示**用的倒计时：`trustDeadline` 改成
墙钟、`trustTick` 每次重算 `Date.now()`，解冻时 `trustResumeTick`（`visibilitychange`/
`pageshow`/`focus`）立即补算——过期的提示随手关掉，而不是重放它最后几秒。布防状态由
`POST /api/permission/trust` 镜像到 `RunState.trust_armed`（`agent/api/events.py`
`_permission_trust`），闸门以 `trust=lambda: self.state.trust_armed` 读到它；每次 SSE
`onopen` 重推一次，因为被替换/重认领的会话默认是撤防的。

**验证**：`tests/trust_countdown_test.py`（远端权威：布防即自行放行且确实等了倒计时、
撤防照常等用户、中途撤防取消、中途布防从布防起算、信任放行 escape 并把路径记进工作区、
没有探针时仍是原来的死等、两侧 10s 常量对齐、端点真的点亮**正在跑的那个** run 的闸门，
坏 body 是 400 而不是静默布防）+ `tests/trust-countdown-test.js`（页面侧：墙钟分母、
隐藏页不误答、解冻立即补答、布防/撤防各推一次、重连重推、`/api/permission/trust` 路径）。
全 JS 套件与 Python 套件（`trust_countdown_test`/`gate_detach_test`/`ask_replay_test`/
`server_test`/`selfcheck`）全绿。

**作用域**：布防是**这个窗口的会话**上的模式，不是单次 run 的开关——开着时本窗口发起的
每个 run 的提示都会自动通过（含它之后换开的别的项目），撤防立即恢复成等用户。**没有第二个
窗口能共享这个会话**，所以不存在"别的窗口的提示被顺手放行"这件事：

- `ui/host-core.js` 按 `webContents.id` 各自 claim 一个 session（`windowBackends`；
  `releaseAllBackends` 的注释：*"the machine may still serve other windows — their sessions
  keep running on it"*），`claimWindowBackend` 对没有 claim 的窗口一律 `session/start`；
- `agent/supervisor.py` 的回收契约逐字是"与窗口"（`_stale`：*"The heartbeat contract is
  with the WINDOW"*，每个会话 `spawn(uuid4()[:12], beat_required=True)`），会话按**它的**
  窗口的心跳被回收；
- `ui/js/sse-stream.js` 开头就是 *"One EventSource per window"*；
- 同一个 `.clc` 还有写锁挡着：`agent/project/__init__.py` `_acquire_lock` 撞锁即
  `ProjectOpenConflict`，`ui/js/project.js` 只给"只读打开"这一条出路（*"Read-only mode
  cannot run tasks"*），而只读项目起不了 run（`agent/api/run.py`）——第二个窗口连提示都
  生不出来。

服务端的 `broadcaster.count(project)` 之所以按**流**计数而不是"恰好一个窗口"，是因为窗口
自己的重连/boot 会短暂并存两条流（未带 `?project=` 的 unfiltered 流），而服务端本来就不知道
有几方在看它（`agent/api/events.py` 的 `_sse` 不设订阅上限，那里的 "another window" 指的是
"另一条客户端流"）。唯一能让一个会话被两个客户端共享的路径，是绕过 host 直接拿会话 URL 再
开一个客户端（隧道把会话端口转发到 127.0.0.1 上），或以后真做一个"共享/旁观同一会话"的
功能——都不是当前产品提供的流程；真到那时，`trust_armed` 才会需要改成按客户端持有。

## M4c：用"活跃音频"机制给后台连接加一道锚（`AudioKeepAlive`）

**问题**：前台服务 + 唤醒锁保住了进程与 CPU，但部分系统（实测机为 HyperOS
`OS4.0.6.0`）在熄屏后还有独立的省电链路：

- `AudioDisguiseController` 会在后台约 60 秒后暂停"零数据/被静音"的音频轨；
- `PhoneSleepModeController.isAudioActiveWhenScreenOff()` 以
  `AudioManager.isMusicActive()` 为判据，有活跃音频时置
  `REASON_AUDIO_ACTIVE_BG`，不进入会断网的深睡策略。

所以不能靠静音轨/track volume 0（会被识破成假音频并暂停），也不能只把系统媒体音量
调低到 1（实测仍被当活跃音频，但会影响用户听歌）。可行的办法是：**只有在隧道或一轮
turn 需要后台存活时**，由 `TunnelService` 播放一条持续、非零 PCM、但增益极低
（听不见）的媒体流，并同时申报 `mediaPlayback` 前台服务类型。

**实现**：

1. `TunnelService.AudioKeepAlive` 与 CPU 唤醒锁共用同一个 `applyWakeState(reason)`：
   有 marker 理由时一起启动，两个 marker 都无效/服务销毁时一起停止——不是常驻守护
   进程，也不改变"谁写 marker"的三方 seam。
2. 音频参数：`USAGE_MEDIA` + `CONTENT_TYPE_MUSIC`，16 kHz 单声道 PCM16、流模式
   `MODE_STREAM`、`WRITE_BLOCKING`，440 Hz 正弦波 × `AUDIO_AMPLITUDE=0.02`，
   `setVolume(0.001f)`（约 -60 dB 增益，叠加低幅 PCM 后实际不可闻）。采样值**非零**、
   增益也**非零**，因此不会被"零数据/静音"判据归为 paused；且不请求音频焦点
   （`requestAudioFocus`），不会打断用户正在播放的音乐。
3. Manifest 增补 `FOREGROUND_SERVICE_MEDIA_PLAYBACK` 权限与
   `mediaPlayback` 类型；`startForegroundCompat()` 在 API 34+ 传
   `SPECIAL_USE | MEDIA_PLAYBACK`，API 29–33 传 `DATA_SYNC | MEDIA_PLAYBACK`。
4. 日志仍在 `[wake]` 下：`audio keepalive on/off/unavailable`，与 `CPU held/released`
   一一对应；失败只降级，不影响唤醒锁与前台服务。

**边界与代价**：这是一条"让系统把它当活跃音频"的通用平台信号，不是对所有 ROM 的
保证——别的系统可能另有冻结策略，所以电池白名单提示（M4 第 4 点）与通知权限仍然
需要。它只在 marker 有效期间持有音频输出，会有少量音频 DSP/功耗开销；不读厂商私有
设置、不按 `Build.MANUFACTURER` 分支。设备实测也确认，单纯把系统媒体音量降到最低
非零档位不能触发暂停，只有零 PCM / `track.setVolume(0f)` 才会触发——因此这里必须
保持 PCM 与增益双非零。

**验证**：

- 单元 seam：`tests/android-fgs.test.js` 钉住 `mediaPlayback` 权限/类型与两个平台
  分支的参数；`tests/android-wake.test.js` 钉住音频轨由同一对 marker 启停、
  `onDestroy` 停止、PCM 振幅与轨增益双非零、`setVolume(0f)` 不得回归、不请求焦点。
- 真机（25113PN0EC / HyperOS OS4.0.6.0）：安装 debug APK 后，`tunnel.state=wanted`
  时 `dumpsys activity services` 显示 `TunnelService` `types=0x40000002`
  （`specialUse|mediaPlayback`），`dumpsys audio` 出现 `io.clutch.mobile` 的
  `AudioTrack`（`sampleRate=16000`，`state:started`，`mutedState:none`）。
  熄屏 80 秒（`mWakefulness=Asleep`）期间该轨保持 `state:started`，唤醒锁仍持有，
  logcat 没有该 uid 的 `PowerKeeper.Audio` 暂停/零数据/AudioDisguise 记录；
  将两个 marker 写回 `idle` 后 4 ms 内释放唤醒锁并停止音频（`[wake] audio keepalive off`），
  再写回 `wanted`/`busy` 立即重新创建新 `AudioTrack` 并恢复。
- 尚未直接验证的一环：该系统更深夜的"整机睡眠网络切断"链路需要厂商私有开关且有时段
  窗口，shell 无法在实验室复现；因此 M4c 的结论是"消除已知的音频伪装/活跃音频冻结
  触发条件"，而不是对任意机型"绝对不断网"的承诺。

## 隧道连上后卡在 "Starting tunnel…"（报告：0.1.47 连远端永远转，不落地也不报错）

> **后续（甲-P1 清理，此节之后）：这里讲的"模型通路"已经删除。** 会话的模型调用改在客户端
> 自己的进程里走 `ui/llm-client.js`，没有任何模型请求经过隧道，于是 `startModelPath` /
> `awaitModelPath` / `state.modelPath` / `releaseModelPath` 与远端 `127.0.0.1:8892` 一并
> 消失（`--base-url`/`--model` 也不再传给会话子进程）。反向转发这套机制**保留**，现在只服务
> 插件通道（`tests/tunnel-reverse-channel-test.js`，取代了删掉的
> `tests/tunnel-reverse-port-test.js`）。下文按当时的发布记录原样保留，不再描述现状。

**报告**：连远端时进度停在 "Starting tunnel…"，界面不报错也不超时——既没有失败提示，
也永远等不到连上那一刻。0.1.47 已经给这一步加了 4 秒的钟（上一版这一节写的就是那个钟），
报告照旧，所以**钟不是答案**。

**根因（一个"承重"的结构变化，不是时序）**：把注释剥掉只比这一个文件，
`git diff v0.1.33 HEAD -- ui/tunnel-connect.js` 里唯一承重的一处是 `b04b124`（v0.1.35）：
反向端口转发（`-R`）从"在同一个位置发出、发出即忘"变成"**被 await，而且它失败就等于这次
connect 失败**"。v0.1.33 里这条 `-R` 也在同一位置发出（本地转发之后、健康检查之前），但
结果没人等——它既拖不慢 connect，也压不垮 connect。v0.1.35 之后，**对端对一句 global
request 的态度成了这条连接的判决条件之一**。

**为什么表现是"永远转"**：`ssh2` 的 `client.forwardIn()` 只在**对端答复
`SSH_MSG_GLOBAL_REQUEST`** 时才回调（`ui/node_modules/ssh2/lib/client.js:1333`，回调由
reply handler 触发，别处不触发）。中间盒、非 OpenSSH 的 sshd、被卡住的 request 通道都足以
让答复永远不来；keepalive（15s×3）最后会把 client 拆掉，却**不会 reject 一个已经在飞的
promise**。而失败是有出口的：`ui/js/conn-flow.js` 的 `handleSshConnect` 把失败词写进同一个
状态/why 元素（`setFsConnectError`），**失败的连接会显示错误**。所以"停在 Starting tunnel…
且没有错误、也没有超时"只有一种解释：那个 await 从未 settle（`ui/tunnel-connect.js` 的
`progress("forward")` 打的正是这句标签）。同一阶段里其它每个 await 都是有界的（健康探测
`CONNECT_TIMEOUT_MS = 15000`、supervisor 探测 3s、exec 预算），于是结构很干净——连接
的判决依赖于远端"回不回话"，而远端可以合法地永远不回。

**修法（拆掉依赖，不是又一个超时）**：模型通路不再参与 connect 的判决。

1. **沉默 ≠ 说"不"**。`bindReverseForward` 的失败结果带上 `silent`：4 秒的钟到点、或 client
   自己死掉，都记 `silent: true`（"答复本来就不会来了"）；对端的拒绝（`Address already in
   use`）不带这个标记。阶梯在 `silent` 上**立刻停**——同一个问题问同一个不会说话的对端，
   只是再花一个钟；`installReverseForward` 也不再跟着问 port 0（那还是同一个问题，只是换个
   数字）。一次沉默的全部代价从"6 次 + port 0"变成一个 4 秒的钟。
2. **反向转发装在 connect 旁边，不装在它前面**。新增 `startModelPath(client)` /
   `awaitModelPath()` 与 `state.modelPath`（`null` / `"installing"` / `"listening"` /
   `"unavailable"`）：`establishForwardAndHealth` 用 `startModelPath(client)` 取代了原来那句
   `await installReverseForward(client)` 和它后面的 `failConnect`。这一层的门回到 v0.1.33 的
   那几道——本地转发、`waitForServer`（15s）、`probeSupervisorShape`（3s）。装不上就按
   15s→60s 退避重试（unref，且只对它自己那一代 client 有效；换 hop 时 `stopTunnel` 连钟一起
   清掉），所有提问者 join**同一个** in-flight promise，不产生第二个钟。
3. **真正需要"通路已就绪"的那一刻是会话被 spawn 的时候**。`ui/host-core.js` 在
   `supervisorSessionStart` 之前 `await deps.awaitModelPath()`（新依赖，默认 no-op，所以
   假依赖的测试不受影响），不是 `listening` 就照常起会话、但在日志里写明。这样
   `remoteLlmBase()`（远端会话的 `--base-url`）**永远不会指着一个没人服务的端口**——这正是
   那条测试一直钉的性质——而 connect 再也不被对端的一句话吊住。

**验证**：`tests/tunnel-reverse-port-test.js` 新增第 4 步，用同一根假线路搭一台**永远不回答**
反向转发请求的远端（`FakeClient.silent`）：connect 必须照常 `ok:true`（实测 **3ms**）、只问一次
`8892`、`tunnelStatus().modelPath` **不是** `listening`（实测 `installing`），而
`awaitModelPath()` 在 4 秒的钟上落成 `"unavailable"`（实测 4000ms）且不记住任何端口。
`tests/tunnel-reconnect.test.js` 6c 里那个"永远不回答"的用例改成钉"**只问一次**、不再问
port 0"，第 7 节新增源码断言：connect 里不再有 `await installReverseForward(client)`、host-core
的 claim 在 `supervisorSessionStart` 之前 `await modelPathState()`、repair 钟有 `unref` 且随
`stopTunnel` 归零。（该 runner 现在也把 `HOME` 指到 scratch 目录，不再往开发者真的
`~/.clutch/tunnel.log` 里写测试噪声——那份日志是现场证据。）

**回归证明**（探针 + 一次临时改动量出来的，两条都记实测）：同一个探针
`/tmp/park-probe.js`（`NODE_PATH=/tmp/stub/node_modules` 里的 ssh2 桩，对端永不回调）对着
**v0.1.46 的 `ui/tunnel-connect.js`**（`TUNNEL_MODULE=/tmp/old46-tunnel-connect.js`）跑到 8 秒，
`installReverseForward` **还在飞**——`after 8006ms -> STILL PENDING`，`forwards` 里只有一次
`8892`。那份文件里**根本没有钟**：`forwardIn` 不回调就没人推进阶梯，第一次尝试永远挂着，
这就是报告里那个"一直转"。同一个探针对着**现在这个文件**跑，4008ms 落成 `settled: false`，
而且只问了 `[8892]` 一次（不再跟着问 port 0）。那道门本身也量过：把 `startModelPath(client)`
临时换回 `await installReverseForward(client)`（失败即 connect 失败），第 4 步那台"永远不回答"
的远端就不再 `ok:true`，而是 `ok:false`、connect 在 4002ms 上失败——判决重新挂回"对端回不回话"，
这正是要拆掉的那条依赖（改动已还原，`grep -rn "TEMP REGRESSION PROBE" ui/` 无残留）。
真线上还有一次 A/B（真 sshd 跑在 127.0.0.1:2222，本地 8892 被占，于是走完整个"拒绝"阶梯）：
不装门时 connect **255ms** 落地，而模型通路 7459ms 才到 `listening`；把
`await installReverseForward(client)` 和它的 `failConnect` 装回同一份文件，同一根线上的 connect
变成 **7747ms**——同一个 7.5 秒的阶梯，一次是背景里的重试，一次是在屏幕上。

## 远端 pylibs 树被"合并安装"写坏：手机端报 "no backend"（报告："移动端连不上，报错 no backend"；"清后台好几次也连不上"）

**报告**：手机（Android）连 `124.220.181.209` 反复失败，界面停在 "Not connected — no backend"；
手机上清后台、重连多次无效。同一台远端上，桌面端 0.1.37 连它是卡在 "Starting tunnel…"（上一节）。

**根因（三层，都在远端）**：

**（2026-11-25 补注）** 第 2 层现在已作废：tar 不再带任何 wheel（`agent/` 只 import 标准库），所以
"pydantic 版本随构建日漂移"这个源头不存在了。第 1 层（覆盖式安装）与第 3 层（会话起不来只剩 "no backend"）
是与 wheel 无关的真问题，仍按下面的修法保持。本段所有 `SystemError` 现场保留为当时的记录。

1. **pylibs 安装是"覆盖"，不是"替换"**。`ui/tunnel-bootstrap.js:303-311` 的 pylibs 分支把 tar 上传后直接
   `python3 -c "import tarfile;tarfile.open('${dir}/pylibs.tar.gz').extractall('${dir}')"` —— 解压到**正在使用的**
   `site-packages` 上，不删旧树、不落 `.new` 再原子换名（对照同一文件 `:280-302` 的 bundle 分支：
   `.new` + `chmod +x` + `mv -f`，以及 `:267-270` 那句"the NAS refuses to truncate an executing binary in
   place: stop first"）。**tar 里没有的文件不会被删**：每装一次，上一代留下的 dist-info、旧 `.so`、旧子包
   全部留在原地。
   现场证据（`ls ~/.clutch-server/site-packages`）：pydantic `2.13.5 / 2.14.0 / 2.14.1` 与
   pydantic_core `2.46.5 / 2.50.0 / 2.50.1` **三代元数据同时在**（20 个 dist-info），
   而 `pydantic_core/` 下只有一个扩展模块文件名 `_pydantic_core.cpython-310-x86_64-linux-gnu.so`
   —— 三代里只有一个能占住它，其余全是残骸。
2. **"合并"会致命，是因为 tar 里 pydantic 的版本没有锁**。`scripts/build-pylibs-tar.sh` 只用
   `pip download openai==<客户端 venv 的版本> httpx2==<客户端 venv 的版本>`，传递依赖（pydantic 系）
   由**构建那天**的索引决定，所以不同发布带的 tar 装着不同的 pydantic 对。各 tag 的
   `pylibs-index.json` 里 `linux-x86_64-glibc-py3.10` 的工件版本就是这个漂移的指纹：
   v0.1.33 `5ecaf238f273085b`、v0.1.35-37 `11c0310476572913`、v0.1.38-39 `b68fe68323d96a63`、
   v0.1.40 `b3d9088ef19deb63`、v0.1.41 `e9c082e617d8b647`、v0.1.42-45 `edebdaf6c1133c52`、
   v0.1.46-48 `02af0e74dfd222d7`。两代 tar 叠在同一棵树上，叠出的就可能是一对**互不兼容**的
   pydantic / pydantic_core。现场 `PYTHONPATH=site-packages python3 -c "import pydantic"` 直接：
   `SystemError: The installed pydantic-core version (2.50.1) is incompatible with the current pydantic version, which requires 2.46.5.`
   （该机 `VERSION` 里的 `5ecaf238f273085b` 正是 v0.1.33 那代的工件哈希，即最后一次**完整**安装是
   0.1.33 一代的 tar；三代元数据说明此后还有别的 tar 解压过，只是没走到写 `VERSION` 那一步。）
3. **会话因此起不来，客户端只能看到 "no backend"**。会话子进程是 `python3 -m agent.server`，
   `agent/server.py:43` → `openai` → `pydantic` 导入即崩（`/tmp/clutch-server.log` 有完整栈）；
   监督进程的 `/api/session/start` 于是回 `500 {"error":"session start failed"}`。手机端
   `startLocalSession: null` + `supervisorBase: () => null`（`android/host/android-host.js`，N4：手机上
   不跑本地后端），claim 失败就是"窗口没有后端" → "Not connected — no backend"。**远端本身的 sshd、
   隧道、反向转发都是好的**：本次修好后现场实测 `/api/session/start` → **200**
   `{"session_id":"15dc3eb4681b","port":41137}`，该会话 `/api/health` → `{"ok":true,"in_flight":false}`。

**为什么重连修不好它：安装门槛是"标记相等"**。`ui/tunnel-bootstrap.js:240` 的
`installed = probe.installedVersion === version` 比的是 `~/.clutch-server/VERSION` 里的**工件内容哈希**，
而"树是坏的"并不改变这个哈希——坏树永远算"已安装"，重连既不重装也不检查。用户"清后台好几次也没用"
就是这一条：客户端侧能做的都做了，服务端那棵树没有任何人去看，也没有任何一条路径会去看。

**现场始末（0.1.48 那次会话留下的痕迹，供下一次修复时对照）**：`~/Clutch/ui-upgrade.clc` 的最后一轮
（10-15 10:12–10:26 UTC）里，卡在同一句 SystemError 上的会话先被读出"2.50.1 的 `.so` + 2.13.5 的
`pydantic/`"，随后 10:26:37 的最后一条命令**故意**把 2.50.1 的 `.so` 覆盖回 `site-packages`
（把 2.46.5 的备份到 `/tmp`），做"远端坏掉时客户端怎么报"的实验；会话在 10:26:38 就断了，
于是实验现场一直留在机器上。也就是说：**最后的坏对是那次实验留下的，而它复现的混合物本身来自第 1、2 条**。

**顺带记录：8892 被占时，0.1.43 及更早的客户端是硬失败**。现场 `127.0.0.1:8892` 被手机那条 ssh
会话自己的反向转发占着（`sshd: ubuntu@notty`，16 分钟没人用），同一时刻桌面 0.1.37 的四次重连每次都在
6 次 `Unable to bind to 127.0.0.1:8892`（`REQUEST_FAILURE`）后判死，并写下
`[health] FAIL: the far side could not be given a listener on 8892 (the model path is dead)`
（`~/.clutch/tunnel.log`）。0.1.44 的 `e6340ea` 已经会向对端要一个自选端口（port 0）——本次实测
`forwardIn('127.0.0.1', 8892)` 被授予、`forwardIn('127.0.0.1', 0)` 被授予 `32909`（两者随后都
`unforwardIn` 释放）——但**装着的那个 0.1.37 没有这条回退**，所以它在"8892 被占"这个形状上仍然必失败。

**修法（已实施，0.1.49；前三条是缺陷本身，第四条是让第 1、2 条不再复发的锁）**：

1. **pylibs 安装改成"替换"语义**（`ui/tunnel-bootstrap.js` 的 `pylibsInstallCmd(dir)`）。tar 先解到**同一文件
   系统**上的 `${dir}/pylibs.stage`，然后 `test -d ${stage}/site-packages -a -d ${stage}/agent` ——
   **两棵树都到场才动手**，只带了一棵的 tar 一颗都不装。换名沿用"旧的先让位"：`site-packages`、`agent`
   逐个 `rm -rf X.old && (mv X X.old 2>/dev/null || true) && mv ${stage}/X X && rm -rf X.old`；两个 `mv`
   之间断掉，留下的是可恢复的 `X.old`，不是一个空洞。最后 `rm -f` 掉上传的 tar。整条链的尾巴是
   `` ; rc=$?; rm -rf ${stage}; test $rc -eq 0 ``：失败时也清掉半解压的 stage（手机上那是几十 MB，本来要
   躺到下一次尝试自己的 `rm -rf`），同时**保留非零退出码**。`installServer` 就读这个退出码：非零即
   `{ok:false, error:"the remote could not unpack the wheels (exit N…). Nothing was replaced — the far
   side's tree is the one it had."}` 直接返回——**不写 `VERSION`/`STRATEGY`、不起 supervisor**。写 `VERSION`
   的那行只在真的换完之后才走到，所以"这个标记说装好了"第一次成为事实，而不只是意图。
2. **门槛补一条"树能自证"的检查**（同文件的 `TREE_PROBE_CMD`，插在 `PROBE_CMD` 的 `__ART__` 与 `__NET__`
   之间；`parseProbe` 收成 `probe.pylibsTree`）。探针是一次 `PYTHONPATH=site-packages python3 -c`，只回答一个
   词：`NONE`（`VERSION` 描述的树不在）、`DUP:<name,…>`（同名 dist-info 有多代——第 1 条的现场形状）、
   `IMPORT:SystemError|ImportError|Other`（轮子都在、一起 import 就崩）、`OK`、`NOPY`（没有 python3 可问）。
   判决函数 `pylibsTreeSound(verdict)`：只有 `OK` 算健全；`""`/`NOPY`/`UNKNOWN` **不是对树不利的判断**
   （没有 python3 的远端本来就被拒绝装 pylibs，所以这个默认不会放过任何健康树），其余一律重装。门槛因此是
   `installed = (probe.installedVersion === version) && (strategy !== "pylibs" || pylibsTreeSound(probe.pylibsTree))`
   ——"坏树永远已安装"到此为止；命中时 `[bootstrap]` 日志自带
   `; the VERSION file matches but its tree does not (<verdict>) — installing over it`。
   探针程序里唯一的 `__` 就是分隔符本身，所以 `except` 按**名字**分别捕获，不反射 `type(exc).__name__`
   （那会把分隔符打进程序；测试断言程序与输出都不含 `__`）。
3. **反向转发在 teardown 时显式归还**（`ui/tunnel-lifecycle.js` 的 `releaseModelPath(client)`，在 `stopTunnel`
   里、清 `modelPath` 那几项**之前**调用）。守卫是"这条 hop 确实拿到过 listener"：
   `state.modelPathClient === client && state.modelPath === "listening" && state.llmProxyRemotePort`，然后
   `client.unforwardIn("127.0.0.1", port)`。**只归还自己被授予的那个编号**（`tunnel-core` 的 `remoteLlmPort()`
   故意跨 hop 记住端口，所以 teardown 不清 `llmProxyRemotePort`；去 cancel 一个自己从没被授予的端口，是在对
   别人的 listener 发话）。尽力而为：不 await、不影响 teardown 的结论；socket 已经不在了时 ssh2 抛
   `Not connected` → 日志 `[disconnect] reverse forward release skipped`。
4. **wheel 集按客户端 venv 钉死**（`scripts/build-pylibs-tar.sh` 的 `PINS`）。除既有的 `openai`/`httpx2`，
   新增从同一个 venv 读出的 `pydantic`/`pydantic_core`：`pip download` 与 `pip install --no-index` 两边都吃
   `"${PINS[@]}"`。这样 tar 的内容是**锁的函数**，而不是"哪天构建"的函数——每代 tar 各自自洽，于是第 1 条那类
   "两代叠出互不兼容的一对"在源头不再产生。可用性不是猜的：`pydantic_core` 在发布矩阵的每一条腿
   （`manylinux2014`/`musllinux_1_1` × `x86_64`/`aarch64` × `cp310`–`cp313`）都有 wheel，`pydantic` 则是
   pure-python wheel。
   **（2026-11-25 补注：这一整条已作废——不是被修好，而是不需要了）** `agent/` 的 Python 侧只 import
   标准库（模型调用在宿主 `ui/src/host/llm.js`），`pyproject.toml` 现在 `dependencies = []`，
   `scripts/build-pylibs-tar.sh` 只打 `agent/` + 一个**空**的 `site-packages/`：没有 `PINS`、没有 venv
   pip、没有 `pip download`。于是 tar 与 target 无关——矩阵 16 格的产物逐字节相同，`linux-aarch64-glibc-py3.8`
   与 `linux-x86_64-glibc-py3.12` 的 sha256 一样（`tests/android-pylibs-path-test.js` 断言的就是这条），
   3.9/3.10 那个由这 5 个 wheel 带来的解释器地板也随之消失。下面这段是当时的现场与修法，留作历史。

**验证与回归（全绿）**：

- `tests/pylibs-install-merge-test.js`（新增）：真 bash + 真 tar + 真 python3。钉住"命令不含
  `extractall('<dir>')`、解包目标必须是 `pylibs.stage`、`test -d … -a -d …` 夹在两个 `mv` 之间、`rm -f` 在最后、
  尾部确有 `rc=$?; rm -rf …pylibs.stage; test $rc -eq 0`"；连续装 A→B 之后 `pkg_a-1.1.0.dist-info` /
  `pkg_core-1.0.0.dist-info` 各只剩一代，A 独有文件（`pkg_a/only_in_a.py`、`agent/old_only.py`）消失，agent 树
  被整体替换，不留 `.old`/stage；缺 `agent/` 的 tar 与坏 tar 都**非零退出**、live 树 sha256 **逐字节不变**、
  stage 被清掉。同文件用真 `TREE_PROBE_CMD`（HOME 指向 scratch）产出 `NONE`/`OK`/`DUP:pydantic_core`/
  `IMPORT:ImportError`/`IMPORT:SyntaxError`（补注：`IMPORT:SystemError` 这个词已随 wheel 集一起消失），
  PATH 置空 → `NOPY`，并断言 `PROBE_CMD` 内含它、与其余段落解析互不干扰。
- `tests/tunnel-reconnect.test.js` 新增三节：5b（`pylibsTree` 缺失/`""`/`NOPY`/`OK` → 不装；`DUP:`/
  `IMPORT:`（`ImportError` 与 `SyntaxError`）/`NONE` → 装，且日志含
  `the VERSION file matches but its tree does not (<verdict>)`）、
  5c（上传成功但解包失败 → `ok:false`、`VERSION` 未变、supervisor 未起）、6d（假 client 记顺序：`unforward:`
  在 `end` **之前**、端口仍被记住；`modelPath` 不属于本条 hop 时**不** cancel；`unforwardIn` 抛
  `Not connected` 时 teardown 仍走完）。
- `tests/tunnel-quiet-forward-test.js`（真协议；`tests/fake-sshd.js` 现记录 `cancel-tcpip-forward:<port>`）：
  被授予 8892 的那条 teardown 时**恰发一条** `cancel-tcpip-forward:8892`；对端自选端口的那条 cancel 的**是
  它自己的**编号、**没有**碰 8892；安静退出的那条**一条都不发**。
- `node tests/android-pylibs-path-test.js`（两次真构建）：新增断言 tar 里 `openai`/`httpx2`/`pydantic`/
  `pydantic_core` 各只有一代，且版本分别等于客户端 venv 自己的版本；两次构建 sha256 仍然相同（`VERSION` 门槛与
  `~/.clutch/bundles` 缓存的前提不变）。（补注：这条断言已换成"tar 里 `.dist-info` **为零**、`site-packages/`
  为空"，并新增"py3.8/aarch64 与 py3.12/x86_64 同 hash"——同一件事，反过来的方向。）

**仍未做（不在本次范围）**：真机端到端（桌面与手机两端都要人工操作）；对端 sshd 的 `ClientAliveInterval 60` /
`ClientAliveCountMax 3`（系统级改动，待确认）——没有它，对端 sshd 默认 `ClientAliveInterval 0`，半死会话仍能占到
TCP keepalive（默认 2 小时）；以及"替别人收回 8892"在协议上做不到：一条连接只能 cancel 自己被授予的 forward，
所以第 3 条归还的只是**自己**那一条。

## 启动器图标（报告："移动端目前还没有图标"）

**报告**：APK 装到手机上，桌面/应用抽屉里是系统默认的 Android 小人，不是那枚红 ▣。

**根因**：`AndroidManifest.xml` 的 `<application>` 从头到尾没有 `android:icon`，`res/` 下也
只有通知小图标 `drawable/ic_stat_clutch.xml`、`values/strings.xml` 和网络配置——没有任何
`mipmap/`。平台于是画它自己的占位图。**没有任何东西会因此报错**：构建、`apksigner` 指纹
校验、安装、CI 全绿，`aapt2 dump badging` 只把这件事印成一行
`application: label='Clutch' icon=''`（0.1.44 实测）。

**修法**：图标从桌面端同一枚品牌标记生成，来源只有一个——`scripts/make-icon.py`（纯标准
库）现在同时喂 `ui/build/icon.{png,svg,ico}` 与 `app/src/main/res/`，两边不可能漂移。标记
本身没变：红 `#EF4444`（`RED`）的 ▣ 画在 `#0F0F10`（`BG`）的方块上，视口 512，几何常量
`RING_OUTER=168`/`RING_INNER=104`/`CENTER_HALF=72`。`render()` 这次改成形状/透明度感知
（`inside_tile()` 是个圆角矩形 SDF，`radius<=0` 就是不透明整块），桌面三件套在这个重构后
仍逐字节不变（`git diff --stat -- ui/build/` 为空）。

1. **API 26+：自适应图标**（`res/mipmap-anydpi-v26/ic_launcher.xml`）。108dp 画布，前景
   `res/drawable/ic_launcher_foreground.xml` 是 512 视口里的一条 `<group>`：缩放
   `adaptive_mark_scale()` = `72/108 × ANDROID_MARK_SCALE(0.84)` = **0.56**，平移
   `512*(1-0.56)/2 = 112.64`——先把标记按"遮罩保留的 72dp"而不是"108dp 画布"来摆
   （`adaptive_scale()`），再按报告的遮罩留白收进去（`ANDROID_MARK_SCALE`）。标记现在宽
   39.7dp = 72dp 可见框的 **55.1%**（收进去之前是 65.6%），外接圆半径 28.1dp（原 33.4dp），
   离遮罩自己的 36dp 圆**还有 7.9dp 空隙**（原 2.6dp，也就是报告的"红块四角顶着圆角边"）。
   背景是 `res/values/colors.xml` 的 `@color/ic_launcher_background` = `BG`（启动器把它画在前景
   后面，再套自己的遮罩）。路径由 `mark_path_data()` 生成：外框顺时针、挖孔逆时针、内核
   再顺时针——nonzero 填充下这才算"一个洞"，而不是三块叠上去的色。桌面三件套仍按
   `mark_scale = 1.0` 渲染，几何不变。
2. **API 24–25：位图**（`res/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher.png`，
   48/72/96/144/192，即 `LAUNCHER_DENSITIES`）。这两个版本没有自适应图标，形状得自己画：
   圆角方块（圆角半径 `TILE_CORNER=0.22` 边长），方块之外透明。缩像素时 RGB 只对真正被
   覆盖的样本取平均（预乘），所以圆角弧上不会晕出一圈黑边。这里**不缩标记**（缩它没有
   意义：不遮罩就没有边缘可顶），只缩自适应前景那一份。
3. **不加 `roundIcon`，也不出 `mipmap-*-round`**：API 26+ 的启动器会给自适应图标套它
   自己的遮罩，一套圆图只服务 API 25，纯粹是多一份要同步的东西。检查里断言
   `android:roundIcon` 必须缺席。

**验证**：`tests/android_icon_check.py`（`python3 -m tests.android_icon_check`）。**纯标准
库**，不 import `tests.testsupport`——两个 Android CI job 都不装 Python 包。它管：manifest
的声明（`android:icon == @mipmap/ic_launcher`、无 `roundIcon`）；`res/**/*.xml` 每个都良构
且 `@color`/`@drawable`/`@mipmap` 引用都能解析；自适应图标确实是 `<adaptive-icon>`、背景是
`BG`、前景是 108dp 的 `<vector>`、`<group>` 的缩放/平移等于生成器算出的那两个数、唯一那条
`<path>` 等于 `mark_path_data()` 且填 `RED`；**标记的留白**：它用 `gen.adaptive_mark_scale()`
现场重算，断言外接圆 ≤ 33dp keyline 且离 36dp 遮罩 ≥ 6dp（失败信息直接写"was 33.4dp"/
"was 2.6dp"，也就是报告的旧几何）；五张位图是正确尺寸的 8 位 RGBA（圆角透明、中心 `RED`、
边上 `BG`、过半不透明、且没有比 `BG` 更暗的像素——晕边闸），并且**红带宽度**等于
`2*RING_OUTER*ANDROID_MARK_SCALE/512*边长`（±2px），既有 `red_extent()` 逐行量；最后把
桌面三件套 + 5 张位图 + 3 个 XML 与"当场重渲染"的结果逐字节比对，并单独断言**桌面**图标
仍是满幅 336px 的红（缩标记只发生在 Android 那一份）。

先本地后 CI：本机构建的 APK 过 `aapt2 dump badging`，那一行从 `icon=''` 变成
`icon='res/mipmap-anydpi-v26/ic_launcher.xml'`，五张位图登记为
`application-icon-160/240/320/480/640`；`res/` 整目录过 `aapt2 compile`。两个 workflow
（`release.yml` 的 `android-apk`、`android-debug.yml`）都在 checkout 之后跑这条检查。

**回归**：六种改法全被拒——manifest 丢掉 `android:icon`；`colors.xml` 被手工改成
`#FF000000`；位图翻一个字节；删掉 `mipmap-hdpi`；XML 注释里出现 `--`（这个真撞上过一次：
第一版 `colors.xml` 的注释里写了 `--bg`，`aapt2 compile` 报
`values/colors.xml:0: error: xml parser error: not well-formed (invalid token)`）；加回
`android:roundIcon`。**留白这条也单测过**：在进程内把 `gen.ANDROID_MARK_SCALE` 改成 1.0
（旧几何）后重跑，keyline/空隙/红带宽度三处检查当场变红。

**待验（真机）**：装到手机上，抽屉里出现红方图标；圆形与方形两种遮罩下标记本体都不被裁，
四角与圆角遮罩边之间看得见那圈留白（55.1% 这条留白就是为它准备的）。

## 源镜像在手机上够不着（报告："下载/上传服务器还得走 VPN——国内镜像没生效"）

**报告**：APK 里"国内镜像"这个开关看不出有任何作用：组件市场下载、给远端装 pylibs 仍然要
翻出去。

**根因**：镜像**在手机上根本没有入口**。它读的是 `CLUTCH_SOURCE_MIRROR` env 或
`~/.clutch/settings.json` 的 `source_mirror`（`ui/net-fetch.js` 的 `mirrorPrefix()`）——
而手机上的 HOME 是 App 自己的 filesDir（N2 在 Node 起来之前设好）：没有 shell 可 export，
也没有文件管理器能写进去。`writeSettingsMirror()` 之前更是**没有** `source_mirror` 这一支，
UI 里也没有这个字段。也就是说"写进 ~/.clutch/settings.json"这句话在手机上是一句谁也做不到
的事。最初的定案是**不默认镜像、不自动回退**，这里只能拒绝塞一个第三方加速器进去；那条
定案后来被翻转——随包带一份**可回退镜像表**（契约在 `ui/components.js` 的安装路径）
（`ui/components.mirrors.json`，三条前缀，用户自己的条目排在前面），但它**只**在"看起来
是网络原因"的失败上重试（超时、`ECONNRESET`、网关/超时状态码），404、digest 不符、
schema 错**一次都不重试**，manifest 读取也不自动回退。手机侧因此多出三条 IPC
（`android/host/android-host.js` 的 `components:mirrors` / `components:mirror-add` /
`components:mirror-remove`，与桌面 `ui/main.js` 同名同形），插件页多出 Mirrors 一节。
字段仍然是那条"整条线都走镜像"的开关，两者互不替代：设了 `source_mirror` 就走它、
镜像表不再被读（页面上那句 `every source is read through …` 说的就是这个）。这一节讲的
仍是**把开关修成真的能用**。手机侧唯一的 github 取数就是 pylibs 的索引与 tar
（`android/host/artifact-provider-android.js`），所以这条线上"没生效"最刺眼。

**修法**：三处，一个开关。

1. **入口**：插件页顶端一个 `Source mirror` 字段（`ui/index.html` 的 `.plug-mirror`，放在
   `#settings-pane-plugins` 里、在"目标机器"那一大块**上面**——它是**客户端**设置：决定
   这台机器到哪里去读字节，与远端装了什么无关）。它明确是"**保存**"这个动作
   （`#mirror-save`，不是敲一个键就落盘），并有一条 `role="status"` 的判词行：非 http(s)
   的值当场被拒（`"…" is not http(s): a mirror is the prefix a source URL is read under,
   so it has to be a URL too — nothing was written`），成功则印出当前取值并重申"每个
   digest 仍然对 release 自己的 pin 校验"。保存顺序是**先宿主、后本窗口**（`localStorage`
   的 `clutch_source_mirror` 只负责让下次打开时字段是满的）：宿主写失败、抛错、或根本没有
   这个通道时，本窗口绝不留下一个"并不生效的镜像"；保存成功后清掉上一轮 verdict 并
   `plugRead({ force: true })` 重读市场——字节从哪来刚变了，刚才失败的源可能就活了。
   尾斜杠归一化（`https://m/` 与 `https://m` 是同一个镜像）在字段侧完成。
2. **落盘**：`ui/settings-mirror.js` 的 `writeSettingsMirror()` 补上 `source_mirror` 这一支，
   规则与旁边几个旋钮一字不差——有值就写、`""` 清空、`undefined` 保留，并且与文件里既有的
   键**合并**（`ssh_secrets` 和别的未知键都活着）。这是手机上唯一的落点，也是
   `mirrorPrefix()` 唯一能读到镜像的地方。
3. **看得见**：`android/host/artifact-provider-android.js` 的 `fetchUrl()` 每次前缀变化就往
   隧道日志写一行（`[artifact] source mirror <prefix> — fetching <mirrored url>` /
   `[artifact] no source mirror set: fetching <url> (github.com) directly`，一次前缀只写一行，
   不给 30MB 的 tar 的每一块都写一行）——手机上唯一能亲眼看到的判据就是这行日志；tar 取数
   失败也把**实际请求的 URL** 写进去（`[artifact] tar fetch failed: <url> :: <原因>`），
   "它到底在问哪个域名"一句话就有答案。插件列表里原来那句"请手写
   `~/.clutch/settings.json`"也改成指向上面这个框。

**验证**：`tests/components-panel.test.js` 第 37 节（真页面 + 迷你 DOM）：字段从本窗口那
份副本回填、没有就是"no mirror"、非 http(s) 的值**一个字节都没写**且判词是红的、正常保存
按"宿主 → 本窗口 → 重读市场"的顺序发生（`settingsSaves` 恰好一次、`source_mirror` 是归一化
后的前缀、`marketCalls` 与 `listCalls` 各 +1）、空值 = 回到 github.com、宿主拒绝/通道抛错/
通道缺席三种失败都不在本窗口留副本，最后还钉住样式表：`.plug-mirror` 是 `flex: none`
（会滚走的字段不是判词行指向的那个门）、输入框把宽度让给 Save、`.plug-mirror-note.error`
才是失败色。镜像表自己另有单测（`tests/mirrors.test.js`：用户条目在前、去重、只有看起来
像网络问题的失败才回退、`forced()` 压过全表）；`tests/components-panel.test.js` 第 38 节
钉住这一节在桌面与手机上的读取和两个写入（`mirrors()` / `addMirror()` / `removeMirror()`
三条通道，随包条目没有 Remove，设了 `source_mirror` 时字段与按钮一起变灰）。
`tests/settings-mirror.test.js` 第 6 节：`{source_mirror}` 这种"只带一个键"的保存写在
`~/.clutch/settings.json` 里、与 `ssh_secrets`/`custom` 合并、不再提它时保留、`""` 清空。
`tests/android-provider-test.js` 第 10b 节：**env 完全不设**，只把 `source_mirror` 写进沙箱
的 settings 文件，索引与 tar 仍然整条走镜像（origin 一次都没被访问）——这正是报告描述
的那条路径；`source_mirror: ""` 则是关掉它的那把开关。`tests/net-fetch.test.js` 既有几问
继续钉住 env 优先、非 http(s) 被丢弃、`{profiles, active}` 折叠。
**回归证明**：把 `writeSettingsMirror` 里 `source_mirror` 那一支删掉重跑，
`tests/settings-mirror.test.js` 第 6 节当场变红（`actual: undefined`）。

**待验（真机）**：手机上填一个镜像并保存 → `adb logcat -s clutch | grep '\[artifact\]'`
出现 `source mirror https://… — fetching https://…/https://github.com/…`；清空后再连一次，
同一行变成 `no source mirror set: fetching … (github.com) directly`。此时在**不能**直连
github.com 的网络里，组件市场与远端 pylibs 安装都应能走通。

## 系统栏不是 App 的底色，两指还会放大整个界面（同一次真机反馈里的两条）

**报告**：

1. 状态栏和导航栏是浅色/发白的，和 App 的 `#0F0F10` 底色对不上——看着像"屏幕底下还有一层别的东西"，不是 App 的一部分。
2. 界面上很容易误触两指，一放大整屏就糊住，而且**不会自己回去**：布局没有重排，顶栏和输入框被推到屏幕外。

**根因**：两条都是壳的默认值，代码里一行都没写过。

- 主题：manifest 指向平台的 `@android:style/Theme.Material.Light.NoActionBar`。Light Material 继承 `Theme.Light`，其 `windowBackground` 是 `@color/background_material_light`（`material_grey_50`，约 `#FAFAFA`），`statusBarColor` 是 `?attr/colorPrimaryDark`（浅色 Material 下就是灰），而 `navigationBarColor` 是 `@color/navigation_bar_default` = `#00808080`——**alpha 是 0x00，即完全透明**：那条近白的窗口底色从导航栏里透出来，正是用户看到的白。`res/values/` 此前**没有 themes.xml**，三个值一个都没被改过。
- 缩放：`WebSettings.supportZoom` **默认 true**，`MainActivity` 只设了 `javaScriptEnabled` / `domStorageEnabled`，`ui/index.html` 的 viewport 也没写上上限。WebView 于是内建了双指与双击放大，放大的是**视觉视口**（不触发重排），所以表现是"糊上去且卡住"，而不是"响应式变大"。

**修法**：一层管一条，四处在代码里。

1. 新增 `app/src/main/res/values/themes.xml`：`Theme.Clutch`，父主题是**深色**的 `@android:style/Theme.Material.NoActionBar`（深色父主题的 `windowLightStatusBar` / `windowLightNavigationBar` 本来就是 false，栏上图标识天然是浅色，不必赌），`windowBackground` / `colorBackground` / `statusBarColor` / `navigationBarColor` / `navigationBarDividerColor` 全部指向同一个 `#FF0F0F10`（`clutch_bg`），`windowDrawsSystemBarBackgrounds` = true。**没有**建 `values-v27` / `values-v28`：配置目录里的 style 是**整袋替换**而不是合并，建了就得分身重写全部 item；两个新属性（API 27/28）在旧平台上不认识的属性 ID 会在 inflate 时被忽略。
2. `AndroidManifest.xml` 的 `<application android:theme>` 换成 `@style/Theme.Clutch`。顺带的正效应：`offerBatteryExemption()` 那个 `AlertDialog` 继承 Activity 主题，现在是深底浅字，和 App 同一张皮（此前是浅灰底的系统对话框，看着像另一个应用）。
3. `MainActivity`：`webView.setBackgroundColor(getColor(R.color.clutch_bg))`——`setContentView` 到页面首帧之间那块平台白底就没了；`showEngineError()` 的内联页补上 `background:#0F0F10;color:#F2F2F4`（此前是一张白底网页，看着像"崩到浏览器里了"）。
4. 缩放：`webView.settings.apply { setSupportZoom(false); builtInZoomControls = false; displayZoomControls = false }`；`ui/mobile.css` 的 ≤640px 块给 `html, body` 加 `touch-action: pan-x pan-y`（第二道；**`manipulation` 不能用来干这个**，按规范它恰恰是"允许 pinch"的那个值）；`ui/index.html` 的 viewport 补 `maximum-scale=1.0, user-scalable=no`——这条只当意图记录：Chrome/WebView 出于无障碍会忽略它，真正的闸门是 `setSupportZoom(false)`。

**为什么不会弄坏 App 自己的双指**：图表查看器不靠原生缩放。`ui/js/diagram-viewer.js` 用 pointer events 自己做 pinch（`pointerdown` 里 `setPointerCapture`，两个 pointer 时算 `dvZoom`，`dvApply()` 只改 `transform`），`.dv-stage` 本来就有 `touch-action: none`。`setSupportZoom` 只关视觉视口的原生缩放，pointer 事件一条不少。

**回归**：`tests/ui_css_check`（含 `android/.../assets/ui` 的逐字节副本）、`tests/ui_fonts_check`、`tests/android_icon_check` 全绿。`clutch_bg` **没有**写进 `values/colors.xml`——那个文件由 `scripts/make-icon.py` 生成、被逐字节钉死，往里加一条图标闸门就会红。产物侧证据：`aapt2 dump resources` 里 `style/Theme.Clutch` 是 8 条 item、父主题 `0x0103022e`，清单的 `android:theme` 指到 `0x7f0a0005`；`dexdump -d classes3.dex` 里在 `const/4 v2, #int 0` 之后连着 `setSupportZoom` / `setBuiltInZoomControls` / `setDisplayZoomControls`，即三个都传 false。**覆盖不了的一条**：系统的无障碍"强制启用缩放"/放大手势是用户设置，App 无法覆盖，开着它时仍会放大。

**待验（真机）**：状态栏、导航栏、App 底色三处同色，栏上图标识是浅色（不出现深图标压在近黑栏上）；旋转屏幕、弹出软键盘时系统栏区域不闪白；聊天区/顶栏两指乱蹭不再放大，双击也不放大；图表查看器里捏合、双击 1:1、拖动照旧。

## process 块在手机上是"蹦"出来的，"load earlier records"点下去像没反应（同一次真机反馈里的两条）

**报告**：

1. 一轮回答结束后那块 `process · N steps` 折叠区，在手机上是**瞬间展开/收起**的，一点过渡都没有（桌面上看着是滑开的）。
2. 点 "load earlier records"，**点完当下像什么都没发生**：要等好一会儿才看到内容插进来，中间没有任何进度或加载提示。

**根因**：两条都出在 `ui/` 里，一条是动画属性选错了引擎，一条是把"等待"放进了没有反馈的地方。

- 折叠：`ui/js/stream-text.js` 的 `foldAnim()` 把 `grid-template-rows` 从 `Npx` 动画到 `Mpx`。**grid 轨道可插值是从 Chromium 107 才开始的**（`mdn/browser-compat-data` 的 `css/properties/grid-template-rows.json`，`animation.support.chrome.version_added = "107"`，`chrome_android` 镜像桌面）。桌面端 Electron/Chromium 够新，所以本机怎么试都是滑开的；而**手机上这个页面跑在系统 WebView 里**，WebView 的版本属于设备、不属于 App——短于 107 的引擎里这个属性**不是可动画属性**，Web Animations 不会报错，只是整段时长都停在起始值（`0px`）上，然后一帧落到全高。报告里的"瞬间展开"就是这个。
- 翻页：一页是**一个** `/api/history` 请求，预算是一兆字节**且**整轮（服务端从磁盘读，并把起点回退到开这一轮的那条 task 行，`agent/core/lazy.py aligned_start`），回复之后那次 prepend 又是**一趟同步**跑完的。也就是说"从点到看见"中间没有任何可显示的状态，原来的 `paging = true` 只是不给第二次点，读者看不见它。

**修法**：两条都改在"看得见的那个东西"上。

1. 折叠的位移改成盒子的 `height`（px），那一格 grid 轨道在移动期间用内联 `1fr` **保持撑开**（`ui/style.css` 的 `.fold` / `.fold.open` 仍是 0fr/1fr 的**静止态**，夹住内容的仍是 `.fold-inner { overflow: hidden }`）。`height` 在所有这个页面会跑的引擎里都可插值，而且是同一个数：同一批像素、同一个节奏（`foldMoveMs()` 量的还是内容高度）、同一条曲线。轨道必须保持 `1fr`——留 0fr 会在收起时把内层夹成 0，盒子就是在**空转**里缩小。收尾（`onfinish`）和 `prefers-reduced-motion` 分支都把 `style.height` 与 `style.gridTemplateRows` 一起清掉，让样式表接管。
2. 等待放进**刚被按下的那个控件**：`#older-pill` 里多了一个 `.older-spinner`（10px 环，`--border` 底 + `--accent` 缺口，静止时不占位、不跑钟），`.older-pill.busy` 把边框与文字换成 accent、`cursor: progress`，标签在三个状态间走同一句话（`paintOlderLabel()`，读数来自 `olderBusy`）：`load earlier records (3.0 MB)` → `loading 3.0 MB…` → `rendering earlier records…`。`aria-busy="true"` 给读屏。`setOlderBusy("fetch")` 是**同步**写在第一个 `await` 之前的，所以按下的那一帧就有环；回复到了之后先 `setOlderBusy("render")` 再 `await nextPaint()`（两次 rAF）——否则标签变完就立刻被那趟同步 prepend 冻住，等于没变。`finally` 里清空，失败也回到 offer。附带两点：`olderSizeLabel()` 一律向上取整到整 KB、大于等于 1 KB 才写成一位小数的 MB，**永不写 0**；重连流中途来的 `history` 帧（`js/stream-events.js` 的 `setOlderPill`）只会重写同一句话，不会把环顶掉。

**为什么不是进度条**：这条等待里没有可量的进度——请求是一次性的，服务端一次把整页读出来，没有分片也没有逐条回调。画一条按时间猜的条会说谎；环是"正在进行、不知道还要多久"的诚实物，也和 App 里其它在等的地方（`.open-progress` 的条只用于**有**分片数量的启动阶段）分工一致。大页的那种几十毫秒的**渲染**停顿另有第二句话（`rendering earlier records…`），因为那一趟跑在主线程上，条也会一起停住，能动的只有已经画出去的字。

**回归**：`node tests/older-pill-test.js`（新，18 条）拿**真的** `loadOlder` 对着 stub 的 pill/pane 和一个手动 resolve 的 promise 跑，钉的都是**顺序**：按下的那一帧就 busy（请求还没发出去）、第二次点不发第二个请求、中途 `history` 帧不夺走等待、回复后先出"rendering"再 prepend、prepend 只发生一次且插进去就是渲染出来的那一行、`older = 0` 时 pill 隐藏、失败回到 offer 且只报一行。`node tests/fold-motion-test.js` 同步改了：keyframes 只带 `height`/`opacity`（**没有** `gridTemplateRows`）、移动中 `fold.style.height === "0px"` 而 `gridTemplateRows === "1fr"`、`onfinish` 与 reduced-motion 两条路都清掉内联样式；像素节奏那条断言改成读 `height`。`tests/ui_css_check` 里 `foldMoveMs` → `duration: ms` 的形状与样式表 token 的钉子都还在。改动后跑了全量：`tests/*.js` 55 个套件（只有需要 `CLUTCH_E2E_*` 的 `remote-bootstrap-e2e.js` 按设计跳过）＋ `tests/*.py` 25 个全绿，`scripts/sync-android-host.sh` 重铺了 `assets/{ui,nodejs-project}`，逐字节副本检查跟着绿。

**待验（真机）**：展开/收起 `process` 块有过渡（约 200–420ms，随内容高度走），中途反点点能从中途接上而不是重放；系统开了"移除动画"时直接落位。点 "load earlier records"：**同一帧**看到环与 `loading N…`；大页时先出现 `rendering earlier records…` 再插进来；一直点不会发出第二个请求；到历史尽头 pill 消失；网络失败时回到 offer 且下面有一行 `Failed to load earlier records: …`（这两种视觉在本机**没法**验：这台机器上 Electron 缺 `libatk-1.0.so.0`、没有 chromium 也没有 xvfb，只能靠上面的顺序测试与代码推理，真机是验收口）。

## 模型页的下拉列表被窗口裁掉（报告："下拉列表展开后被放在窗口里面，只能在很窄的一条里拖滚动条"）

**报告**：设置 → **Model**，点开 "Saved profiles" 的下拉列表，展开的列表不是浮在弹窗上面，而是被装进窗口里——只剩很窄的一条能拖滚动条，选项既看不清也点不准。

**根因**：这个自绘下拉（`ui/js/settings.js` 的 `customSelect()`，`.cselect-btn` + `.cselect-pop`）把列表画在**自己的行里**：`.cselect { position: relative }`、`.cselect-pop { position: absolute }`。Model 页的 picker 在 `.modal-pane` 里（`overflow-y: auto`），而 pane 又在 `#settings-modal .modal-box` 里（`overflow: hidden`、高度 `min(78vh, 720px)`、手机上是 `calc(100vh - 96px)`）。绝对定位的后代**是会被祖先的 overflow 裁掉的**，于是列表被裁在 pane 的底边：露出来的那一条自己带 `max-height: 240px` 的滚动条，剩下的（尤其是按钮靠下的时候）整个在视野外。桌面窗口高、pane 长，所以只有在手机上（以及把窗口缩矮时）看得见。

**修法**：列表不再住在 picker 里，而是**挂到 `<body>` 上、按按钮自己的 rect 用 `position: fixed` 摆位**（`customSelect()` 的 `place()` / `open()` / `close()`）：

1. **不受任何祖先裁切**：`document.body.appendChild(pop)` 一次完成；`.cselect-pop` 改成 `position: fixed`，`z-index: 130`（在 `.modal` 的 100 之上——列表是从**弹窗内部**打开的），并加 `overscroll-behavior: contain`，在列表里甩动不会带着页面滚。
2. **尺寸来自视口，不来自弹窗**：宽度 `min-width` 取按钮宽度（列表"长到最宽的那条选项"这一条没变，只是 `min-width: 100%` 会因为 fixed 相对视口而变成"整个视口宽"，所以改由 js 给）；高度先量整份内容，再按按钮**下方**的空余封顶；下方放不下、上方更宽裕时**向上浮**（`top: auto` + `bottom` 显式写出来，否则样式表里的 `top: 0` 会把它从上边拉满）；水平方向夹在视口内。
3. **跟着按钮走**：`document` 的捕获阶段 `scroll` 与 `window` 的 `resize` 重新摆位；按钮自己被滚出可见区时**收起**而不是留在原地；列表**自己**的滚动条被排除在外（那是手指在列表里拖，不是页面在动，重摆会把高度在拖动中途重新封顶）。能不能打开用的是**同一个判据**（`onScreen(r)`：`r.bottom > 0 && r.top < innerHeight`）——按钮整个在屏外时 `open()` 直接不打开，不留一个"标记为展开、画在视口外、下一次点击才被当成点在外面"的幽灵列表。
4. **关得掉**：点外面（现在是 `!root.contains() && !pop.contains()`——行已经不在 `root` 里了）、Escape、再点一次按钮、选中一行，四条路都走同一个 `close()`。
5. **样式跟着走**：`.cselect-pop.open` 取代 `.cselect.open .cselect-pop`（后者已经匹配不到）；原来靠 `.modal-box > .cselect .cselect-opt` 继承的等宽/展示字体，改成 picker 构造时按"自己的父节点是不是 `.modal-box`"给列表打 `cselect-pop-field` 类——它已经离开了那个盒子，祖先选择器够不着它。

**回归**：`node tests/cselect-test.js` 加了第 7 节：列表的父节点是 `<body>` 而不是 picker；按钮在 390×800 的屏上靠上时列表挂在下方 4px、宽至少等于按钮、高度封在 240；同样 390 宽、按钮贴底（`top: 300`）时改从上方浮出、`bottom` 由视口算出；按钮贴右边时列表被拉回视口内、高度取按钮下方那条带；按钮被滚出屏幕时列表收起、且本来就在屏外的按钮连打开都不打开（同一个 `onScreen()` 判据）；点列表自己的一行不算"点在外面"；列表内滚动不重摆、页面滚动会重摆。样式表那几条钉子也换了：`position: fixed`（且不再有 absolute）、`z-index` 高于 `.modal`、`overscroll-behavior: contain`、`.cselect-pop.open` 而**没有**遗留的 `.cselect.open .cselect-pop`、`.cselect-pop-field` 存在。`node tests/fs-picker-test.js` 里"disabled 不许打开"那条钉子跟着挪到 `open()` 的守卫上（现在守卫在打开之前，而不是在按钮的监听里）。

**本机已验（真 Chromium，不是推理）**：补上 `libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcairo2 libgbm1 libgtk-3-0 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2` 与 `xvfb` 之后，用仓库自带的 Electron（`xvfb-run -a ui/node_modules/.bin/electron --no-sandbox <harness>`）把真实的 `customSelect()` 注进一个带 `.modal / .modal-box / .modal-pane` 的页面，按手机尺寸跑过（390×700，视口 390×673）：列表父节点 `BODY`、`position: fixed`、`z-index: 130`；按钮 y≈323–355、弹窗底边 486、pane 底边 411，而列表 rect 是 `top 355 / bottom 595`——**弹窗底边以下 109px 仍能命中**（`elementFromPoint` 落在一个 `.cselect-opt` 上），旧实现那里只剩 56px 的一条；pane 再滚 60px，列表跟着走 60px（`top 352 → 292`）；窗口压到 900×330（视口 303）而按钮仍在屏上时，列表从上方浮出、高度 138px（= 上方那条带的空余，既不是 240 也不是 pane 的 59px）；把窗口压到按钮跑出视口，列表在 `resize` 里自己收起。真机上还剩触摸手感与转屏——见「真机待验清单」第 18 条。

## 会话中途掉线（且没自动恢复）的那一截不折叠，续发消息又另起一块（报告："断开的那部分并不能折叠"）

**报告**：一轮对话跑到一半，会话**意外断掉**（不是用户点 Stop），而且没有自动恢复。这一整段
（任务行以下、断点以上的所有 process 行）就一直摊在流里，**永远不折叠**；等用户再发一条消息让这
一轮继续下去，那条新消息被当成**新任务**，长出一块新的 `process` 折叠区——于是原本一轮的
工作被切成"摊着的一段 + 挂在续发消息上的一个块"，而它本该是一块。

**根因**：折叠是**由结尾触发的**（`ui/js/auto-fold.js` 的 `autoFoldTurn()`，从 `ui/js/stream-events.js`
的 `final` 分支调用）。断开这件事根本没有"结尾"落在这个窗口里：会话被释放时写的那条
`error` 结尾（`agent/server.py` 的 `record_release`，`RELEASED_SUMMARY = "the host released this session
while the run was in flight"`）是**离开的那个会话**写进日志的，本窗口只有等某个会话重新服务这份日志
才会读到它；而没有自动恢复时，这个窗口再也读不到任何结尾——于是没有任何东西去触发折叠，那一截就
一直摊着。第二个现象是同一个原因的延长线：折叠把"最后一条 `completed` 之后的部分"当成一轮，
断开后用户再发的消息因此落进**新的**一轮，块挂在续发消息上而不是原始指令上。

**修法**：把"这一轮结束了"和"这一轮被打断了"分开，并让**打断**也能立即折起来、且折叠块**保持未完成**。

1. **只有两种状态算"这一轮完了"**：`turnEnded(status)` 只认 `completed`（模型正常答完）与
   `aborted`（用户自己点的 Stop）——被停掉的就是停了，下一条消息是新任务。**其余所有状态都是打断**：
   `error`（`SSE_RUN_LOST`、`run failed: …`，以及上面那条 `record_release` 的结尾）。
2. **掉线的那一刻就折，且不编结尾**：`ui/js/backend-lifecycle.js` 的 `dropStaleBackend()`（会话死了、
   `sseRunAtRisk` 就是在这里立起来的，`js/conn-lost.js` 的 `connectionLost` 与 `js/conn-flow.js` 的连接
   失败两条路都走它）在有 run 在飞时，往流区上派一个 `clutch:turn-interrupted`；`js/auto-fold.js`
   听见就跑 `foldOpenTurn()`，把窗口已经收到的那些行折起来、`wrap.dataset.turnOpen = "1"`。
   **不在这里补一条结尾**：结尾是离开的那个会话的（`record_release`），本窗口编一条就是两条，
   而且是在猜自己唯一看不见的那个事实。事件按名字派发，是因为 `backend-lifecycle.js` 比 `auto-fold.js`
   先加载、不许点它的名（`tests/ui-load-order-test.js` 钉着这条加载顺序约定，`clutch:page-prepended` 同理）。
   落点选在这里而不是"重连彻底失败之后"，是因为那一刻在这一侧已经不存在了；代价是：掉线后**又**连上、
   而远端的 run 其实还活着时，也已经折过一次——之后到的行落在块下方继续流式显示（读者照样看得见），
   这一轮结束时再由 `mergeOpenFold` 收进同一块。折了再并，和"没折过"的最终形态一样。
3. **续发的消息并入那个未完成的块**：`turnSpan()` 把"这一轮的范围"从最后一个**真正结束**它的分隔线
   往前扩，越过每一条打断的分隔线；`openFoldAt()` 在这个范围里找 `turnOpen` 的块，找到就走
   `mergeOpenFold()`——把块以下、这一轮真正的结尾（答案散文或那条结尾分隔线）以上的行全部追加进
   `wrap._body`，把块重放到尾部之前，`_label` 按新步数重算，只在 `turnEnded()` 成立时才删掉 `turnOpen`。
   读者最后看到的是一块：**开头挨着用户的原始指令、结尾挨着模型正常 `complete` 的那条消息**，
   中间那些"打断 + 续发 + 双方的产物"全是块里的内容——和一轮从未被打断的对话长得一样。
4. **该保留的仍留在明处**：块的尾巴（这一轮最后一段散文）不进块；没有散文时整段都是 process，
   而**本次**触发的结尾分隔线与它的原因本身就在范围之外，所以"跑挂在哪一步、为什么"始终可见。

**取舍（明确接受）**：一条 `error` 之后用户**真的**另起新任务，也会并进那个未完成的块。要在这一侧
区分"续上"与"新任务"只有两个办法，都很糟：把一段静默当新任务的开头（打断之后歇一会儿再发就被判
成新任务，报告的形态原样复现），或者猜（错一次就把两轮揉成一块）。既然这一侧的解释力不够，
就按时间顺序合并——这正是报告要求的那种形态；`aborted`（用户自己开始新一段）是明确的终点。

**回归**：`node tests/auto-fold-test.js` 新增第 9 节（9a–9h）：打断后立刻折起、块带 `turnOpen`
而结尾仍可见；续发消息与它的产物并入**同一块**（块体 `[tool, errdiv, note, user2, tool2]`、标签
`process · 5 steps`、`turnOpen` 清掉、续发那一行在块内）；同一条记录在 loading 里重放落回同一块；
`aborted` **不**合并（两块，第二块挂在新的任务行上）；`foldOpenTurn()` 在没有结尾时也能折、重复派发
幂等、后来的续发把同一块收口；连续两次打断仍是一块；打断那一段里什么都没有时块仍挂在指令上；翻页进来的
一段与随后的掉线**共用一块**（不出现两个未完成的块，因为每个结尾都会往前越过打断、把找到的那个块收口）。
第 8 节补了两条接线钉子：`dropStaleBackend()` 确实派发 `clutch:turn-interrupted`、`auto-fold.js` 确实监听它
（派发点是按 `sseRunAtRisk` 同一个位置钉的，所以两条断开路径都被覆盖）。`node tests/silent-idle-test.js`
也补了两条：有 run 在飞时那次 drop **恰好**派发一次，空闲的窗口一次都不派发。

**待验（真机）**：跑到一半把远端 sshd 杀掉（或断网）并让重连失败——流里那一截立刻折成
`process · N steps`，展开还能逐行读，块下方没有编出来的结尾；随后再发一条消息、等模型答完，
**只有一块**，它的开头仍贴着最初那条指令、结尾贴着模型的回答，步数把中间那截算进去了。
点 Stop 之后的再发消息则是**两块**（那是新任务）。

## 跑着的时候那一截折不起来（报告："让内容在流式输出的过程中也可以被随意折叠和展开"）

**报告**：折叠只在**一轮结束**时发生（`final` 落地的那一刻），所以最需要把过程收起来的时刻——任务
正在跑、行还在往下掉、屏幕只有一条能读的答案——恰好是唯一折不起来的时候。希望在流式输出过程中
就能随意折叠/展开；而且**如果会话还在跑的时候被折叠了**，那一行要能自己说明"里面还在长"，
用类似加载中的状态**图标**，不要文字。

**修法**：折叠块不再等结尾，**由这一轮的第一条 process 行建起来**，之后的行在落进流区的那一刻
就搬进块里；块折起来时头行转一个环。

1. **建块**：`ui/js/auto-fold.js` 新增 `foldLiveRow()`——一行 `.event`（不是 `.user` / `.text` /
   `.live`）落进流区时，`openRunBlock()` 在**它所在的位置**建块（复用 `foldRegion` 用的同一个
   `buildFold()`，所以结尾合并时形状一致），行搬进 `wrap._body`，`markLive()` 打上
   `data-turn-live="1"` + `data-turn-open="1"`、`aria-busy="true"`，块**落在折叠态**（`closeBlock()`，
   一次不带动画的落位：从未画成展开过，就没有给读者看的移动；读者自己开过的块保持读者给的状态）。
   `turnOpen` 是关键：结尾的 `mergeOpenFold()` 就是靠它把后面的行并进**这一块**而不是另起一块。
2. **谁来触发**：不是各个 append 点，而是一个 `MutationObserver`（`watchLiveRows()`，只看
   `eventsEl` 的 `childList`，不 `subtree`）。流区有十几处在追加行（`js/stream-events.js` 的
   `addEvent`、合并式文本/thinking、tool 分组，`js/render-events.js`），而 `auto-fold.js` **加载在
   它们之后**，按这条代码库的经典脚本加载顺序约定，它不许被那些文件点名（`tests/ui-load-order-test.js`
   钉着）。观察者在**绘制前的微任务**里跑，所以行不会被先画在流里再跳进块。
3. **闸门**：`runInFlight()` = `busy && !catchUp && !paging && !pageSink && 流区不在 loading`。
   跟着重连重放的历史、打开项目时的那次重建、翻页（本来就是离屏 sink）都不折——那些行是历史，
   一行一行现折会把读者正在看它到达的一轮折成碎片。另外一条：行如果落在一条**真正结束**了这一轮
   的分隔线之后（`final` 比视图自己的 status 先到，掉队的行仍可能带着 `busy`），也不折——那一行不
   属于任何在飞的 run，在它上面建块就等于挂在一扇已经关上的门上。这一条只认**它正下方那一条**分隔
   线，而且往上走到**它自己的任务行**就停：一个流区里除了第一轮，每个任务行上面都躺着上一轮的
   `completed`，按"最近一条分隔线"读，整轮都折不起来（下一节）。
4. **正文顺序**：散文是**分段边界**（`holdsTheLine()`，只认 `.event.text`）：块体只会
   `appendChild` 到末尾（和结尾 `mergeOpenFold` 追加的顺序一致），所以一条"排在散文之前"的
   步骤行搬进去以后永远放不回原位。散文因此留在明处，它上面的那一块就地收尾，它后面的行另起一块
   （这是 0.1.67 改的形态，见下一节）。同一段之内，块与到达行之间的一切都是**这一轮的中段**，原地
   按文件顺序收进块里（`absorbInto()`）：打断时分隔线本身、它的 `completion-note`、读者那一句续发
   消息——结尾 `mergeOpenFold()` 收的正是这些，边跑的形态才和重放的形态是同一个。`.live` 行（重连
   提示、正在压上下文）跳过：那是这一轮在**说**自己的事，不是它的一步，留在原处。收进来的行里有读者
   自己的消息时，块**打开**：他刚写下的东西不由这个文件自作主张藏起来，而说"它进了哪"的那个头行就在
   那儿，再按一次就折回去。
5. **环**：`.turn-fold-spin`（`ui/style.css`）就在头行的标签后面，10px、`--border` 底 +
   `--accent` 缺口、700ms 一圈——和 `.older-spinner` 是**同一个环**，因为这张表只有一种"加载中"
   语言，换一个字形就是换一种状态。只在 `[data-turn-live="1"] .turn-fold-head[aria-expanded="false"]`
   下显示：展开的块有行在到达（同一个事实，不用字形），结束的块不该再像在忙。用属性而不是 `:has()`
   （手机上渲染这页的是系统 WebView，版本归设备）。`prefers-reduced-motion` 下全表停帧，环画着不转。
6. **熄灭**：`settleRunBlocks()`（`autoFoldTurn()` 末尾）删掉 `turnLive`、`aria-busy="false"`；
   读者没动过的块如果还开着（他发的那句话把它打开过），就地收起来（走的还是 `foldCollapse` 那一条
   过渡），本来就是折叠态的块不再补一次动画。掉线走 `clearRunLive()`——只熄
   环不折块，因为读者可能正在读它，而这一轮剩下的会由 `foldOpenTurn()` / `mergeOpenFold()` 收口。
7. **贴尾**：行搬进块会让尾部比底边短一个头行的高度，所以 `foldLiveRow()` 末尾调一次
   `autoScroll()`（`js/stream-view.js` 的锁存：贴底才吸，读者滚上去了不动）。

**取舍（明确接受；0.1.67 起改掉）**：这一轮**先说了散文、然后才**开始有条步骤行的场景里，
0.1.66 的块建在散文**下面**，"边跑边看"与"重放同样的记录"因此可能不同。0.1.67 把散文改成
**分段**边界（见「模型中途说一句话之后…」一节）：每一段 process 各自成块，边跑与重放落成同一个
形状，这条取舍不再存在。

**回归**：`node tests/auto-fold-test.js` 新增第 10 节：10a 边跑边折（建块、后续行入块且计数跟着走、
散文与用户行不进去、落在折叠态、按一次展开再按一次折回去、结尾并进同一块且 `turnLive` 消失）；
10b 落在折叠态的块随结尾不再补动画、计数仍在；10c `loading` / 重连追赶 / 空闲三种状态都不折；
10d 掉线留下的未完成块接着收续发的行（分隔线、note、读者那一句按文件顺序进块，块因此打开）；
10e **边跑边折**与**重放**对同一串记录给出同一个 `shapeOf()`（完成的一轮、打断的一轮、**断线又续上
的一轮**各一份）；10f 观察者只盯流区的 `childList`、只留元素节点；10g 上一轮已折好的流区里**新起
一轮**也能边跑边折、打断后续发的那一轮也能边跑边折；外加一条：落在**真正结束**了这一轮的分隔线之后
的掉队行不建块。
第 8 节补了环的样式钉子（含 `!/(\.turn-fold[^{]*:has\()/`：不许用 `:has()`）、`settleRunBlocks()`
在 `autoFoldTurn()` 里排在 `foldRegion()` 之后、以及文件底部 `if (eventsEl) watchLiveRows();`。
另外用 jsdom 在**真 DOM** 里跑了一遍同一条路径（一次性的，不进套件：仓库没有 jsdom 依赖）：观察者
真的会触发、`parentNode` / 搬行 / `classList` 都是浏览器语义，块只建一个、不嵌套、环只在该显示时
显示。

**待验（真机）**：让它跑一个长任务（多轮工具调用），行还在往下掉的时候`process · N steps` 已经在
流顶上了，而且**默认是折着的**、头行标签右边有转着的环；点一下展开，后面的行继续进块、计数跟着变；
再点一下折回去，环回来；等它答完，环自己消失，块仍是读者给的那个状态。中途杀掉远端 sshd：环立刻
停，块不消失。

## 正常在跑的那一轮也折不起来：正在生成的行顶上根本没有 `process` 按钮（报告："正常进行中的内容也无法被折叠"）

**报告**：上一节交付的"边跑边折"只在某些情况下成立——正常跑的一轮，行在往下掉的时候，**流区顶上
没有 `process` 头行**，整段过程摊在明处，直到 `final` 落地才一次折起来。也就是说最需要折叠的那种
"正常进行中"的形态，恰恰是没有按钮的那种。同一个报告里还有一条：上一次说"打断后接着跑"的那一截
也折不起来，只有到结尾才突然并进上一块。

**两个根因**（都在 `ui/js/auto-fold.js`，都是把"上一轮的结尾"读成了"这一轮的边界"）：

1. **掉队行的判据走得太远**（`openRunBlock()`）。`final` 比视图自己的 status 先到，所以掉队的行
   可能仍带着 `busy`；原来的判据是"往上找最近的一条 `.completion`，如果它结束了这一轮，就不折"。
   但一个流区里**除了第一轮**，每个任务行上面都躺着上一轮的 `completed`——于是**整轮**都被判成掉队
   行，头行一次都没建起来。复现（jsdom）：流区里已有一轮结束过 → 新任务跑起来 → 块数 0；同样的
   新任务作为流区第一轮 → 块数 1。
2. **`.completion` 被当成"边跑边折"的硬边界**（原 `runBoundaryRow()`）。打断时分隔线（`error`）
   就站在未完成块和续发的行之间，于是续发的那一段一步都不进块，全留在明处，等结尾 `mergeOpenFold()`
   一把收进去——正好就是"只在结束时合并"的观感。复现：自动恢复与读者手动续发两种形态，块体在续跑
   过程中都停在 2 行不动，一旦落地就跳变。

**修法**：

1. 掉队行只认**它正下方那一条**分隔线，而且往上走到**它自己的任务行**（`.event.user`）就停：只有
   "紧贴在一条结束了某轮的分隔线下面、且那条分隔线上面另有任务行"的行，才属于"没有在飞的 run"。
   新任务因此正常建块。
2. 边界只剩**散文**（`holdsTheLine(el)` = `.event.text`）：正文要按文件顺序，而块体只会向后追加，
   一条排在散文之前的步骤搬进去就再也放不回原位。其他一切——打断的分隔线、它的 `completion-note`、
   读者的续发消息——都按文件顺序原地收进块（`absorbInto()`），和结尾 `mergeOpenFold()` 收的
   完全一致。`.live` 行（重连提示、正在压上下文）跳过，留在原处。散文本身从 0.1.67 起是**分段**
   边界：它上面的块收尾，它后面的行另起一块（见下一节）。
3. 收进来的行里有**读者自己的消息**时，块**打开**（`openBlock()`）：他刚写下的东西不由这个文件自
   作主张藏起来；说"它进了哪"的头行就在那儿，再按一次就折回去。
4. **落地状态改成折叠**（`closeBlock()`，建块后立刻、不带动画）：这正是报告里说的形态——进行中的
   过程**默认折起但可展开**，头行说 `process · N steps`、环说还在长，按一次就看。块从未画成展开过，
   所以没有给读者看的移动；读者自己开过的块（`_touched`）不受结尾影响。上一节原本让块**落在展开
   态**，那一条按这次报告改掉了。
5. `settleRunBlocks()` 对已经是折叠态的块不再补一次 `foldCollapse()`：只收回"读者没动过、但被续发
   消息打开过"的块。

**取舍（明确接受）**：读者续发一句话把块打开，一轮结束时这个块会**折回去**（`_touched` 只记读者
自己的点击），所以那句续发消息会跟着过程一起进折叠。这是**重放同样的记录**必然的形态：日志重放
时它本来就在块里、块是折着的；边跑边看与事后重放给出同一个形状，比"读者那句特殊对待"更值。

**回归**：`tests/auto-fold-test.js` 第 10 节按新语义重写并补钉：10a 块落在折叠态、`turnOpen` 仍在、
按一次开、再按一次折回去、结尾不再补动画；10d 续发行按文件顺序进块且把块打开；**10g** 上一轮已
折好的流区里新起一轮也能边跑边折（就是报告里的"没有 process 按钮"）、打断之后续发的那一轮也能边跑
边折；10e 新增"断线又续上"的一轮：边跑边折与重放的 `shapeOf()` 相同——`task | fold[bash … / error /
the session … went away / carry on / bash … again]=process · 5 steps | done | completed`。
jsdom 复现脚本在**真 DOM** 里各跑一遍：新任务下块存在且持行；续跑时块体 2 → 6（读者续发时 2 → 7），
结尾块体顺序即文件顺序。

**待验（真机）**：见下面清单第 20 条。

## 模型中途说一句话，后面整段又折不起来（报告："当任务本身没有结束，只是 agent 中途输出一句话而非工具调用时，后面的内容都不可折叠了"）

**报告**：一轮任务还没结束，agent 只是**中途说了一句话**（不是工具调用，也没有 `final`），从那句话
往后的行就全都折不起来了。期望：agent 的话照常显示在流里，但**它后面的过程**应该收进**一个新的**
`process` 块，直到 agent 再说话、或者这一轮真正结束。

**根因**（`ui/js/auto-fold.js`，0.1.66 的形态把散文当成了"这一轮的尾巴"）：两条路都在散文处停住，
而且停的方式互相矛盾——

1. **边跑的那条**：`openRunBlock()` 一见块和到达行之间有 `.event.text` 就 `return null`，行原地留在
   明处；块也不再收行。理由是块体只会 `appendChild`，排在散文之前的步骤搬进去就放不回原位——这个
   理由对，但结论错：不该"不折"，该"另起一块"。
2. **结尾的那条**：`mergeOpenFold()` 把**最后一段**散文当成尾巴，它之前的行追加进上一块，之后的
   行一个字都不动。于是中途这句话之后的步骤既进不了上面的块（顺序），也等不到自己的块（结尾只认
   最后一段散文）——正好是报告里"整段摊在明处"的形态。

**修法**：散文从"尾巴"改成**分段边界**。这一轮是几段 process，就有几个块；散文和答案一样留在明处。

1. **分段**：`turnHead(kids, span, to)` 取这一轮的**头**（span 里第一条 `.event.user`，遇到
   `.completion` 或 `.turn-fold` 就停——续发消息因此不会被当成头，这是 0.1.66 已经修过的那条）；
   `segmentFrom(kids, head, at)` 给出到达行所在的**段起点**：头与它之间**最后一条散文**之后；
   中间没有散文就是头的下一行。
2. **结尾**：`foldSegmentRows(root, from, to, animate)` 把 `[from, to)` 按散文切段，每段各自成块；
   段里已经有块（打断留下的、或这一段之前就有的）就把行并进**那一块**（`absorbInto()`，上面的行
   前插、下面的行追加，都按文件顺序），没有块就 `buildFold()` 建一块。`mergeOpenFold()` 只剩记账：
   把头行和 divider 打上 `turnFolded`，再用 `setTurnOpen()` 标出**最新那一块**——它才是续跑的行
   该进的块。
3. **边跑**：`foldLiveRow()` 看到 `.event.text` 先 `settleRunBlocks()` 再返回——散文是这一段 process
   的收尾，块就地停下（环也停），句子本身留在流里。之后的第一条 process 行由重写后的
   `openRunBlock()` 按 `segmentFrom()` 建**新块**：它只装这一段的行，`markLive()` 通过 `setTurnOpen()`
   把"在飞的块"从上一块挪到它身上。
4. **顺序**：`absorbInto(root, wrap, rows, atTop)` 取代了原来的 `absorbMiddle()` 和
   `absorbIntoRegion()`——同一段里块与到达行之间的行（打断的分隔线、它的 note、读者续发的那句话、
   分页补进来的行）都走同一个入口，上插/追加按文件顺序，`.live` 行照旧跳过。段与段之间永远不互相
   搬行，所以两边的正文都是文件顺序。
5. **尾段也折**：散文是边界而不是尾巴，所以**最后一段** process 也成块——答案（或 `completed`）
   直接贴在最后一个块下面，和"只有一段"的一轮是同一个形状。

**取舍（明确接受）**：一轮里有几句话就有几个块。读者要"整轮一次展开"现在得按几下；换来的是
**边跑边看**和**事后重放同一条日志**落成完全相同的形状（`shapeOf()` 逐字相同），以及散文永远在
明处、不会被藏进任何块体。

**回归**：`node tests/auto-fold-test.js` 全绿，其中 9e（掉线那一轮最后被答完）从"一块五步"改成
**两块**：`[task, fold[bash / thinking], 散文, fold[续发消息 / 续跑的步骤], 答案, completed]`；10a
（边跑边折）补一条钉子——散文让上面的块熄环，散文之后的步骤另起一块、`turnOpen` 从上一块挪到
新块；结尾后 `[task, fold, 散文, fold, 答案, completed]`，两个块各自的块体顺序不变。10e 新增
`tailAfterProse`（最后一句话之后还有步骤）与 `proseThenMessage`（散文后是读者/agent 的 user 行）
两组硬编码 `shapeOf()`：边跑与重放逐字相同。jsdom 复现（`tmp/repro-live.js` 第 3 节，真 DOM）：
散文留在流里、上面的块熄环且计数不变、后面两步进新块且新块是 live、结尾两块加散文一个不少。

**待验（真机）**：见下面清单第 21 条。

## `compressing context` 那张卡永远钉在块下面（报告："压缩完了它还挂着，重连也不消失"）

**报告**：一轮跑到一半触发了上下文压缩，`compressing context` 出现、字数往上走；压缩**成功**之后
它不退场，一直停在 `process · N steps` 那块折叠块**下面**，后面 agent 的话就排在这张卡底下。
重连、重开项目、点 Stop 再发一条都不清，只有整个页面重开才消失——而重开之后同一个位置是一条
`context compressed`。也就是说：**回放里有记录，活视图里没有**。

**根因**：不是 UI 忘了收，是**压缩记录从来没有上线过**。写 durable 记录的地方有两个，只有一个会广播：

1. `Agent._emit`（`agent/loop.py:79`）——append（日志顺手给记录盖上它自己的字节偏移）→
   `broadcaster.publish`。所有 `user_message` / `assistant_message` / `tool_result` / `final` 都走它。
2. `Compactor.compact()` 成功路径（`agent/core/compaction.py`）——直接
   `self.log.append(CompactionEvent(...))` 然后 `return True`。它手里那个 `sink` 只能发
   `compaction_delta`（瞬时进度），压根没有 append 能力。

于是 UI 收到的是「开卡 + 进度」，永远收不到**取代**它的那条 `compaction` 记录。而 UI 侧本来只有
两个合法的退场口（`ui/js/stream-events.js`）：`compaction_delta{done:true}`（只有失败/取消时才发）
和 durable `compaction`（成功时的记录）。成功的压缩一条都不发，卡片就没有任何东西能取代它；`.live`
行又被 auto-fold 的各处过滤排除在外（不参与折叠），所以它既不会被吸收、也不会被折掉——**永久钉住**。
失败路径全都会发 `done=true`，恰恰是「它们没有记录可依赖」的反证。

**修法**：删掉第二个写入口，而不是给卡片补一条清理路径。`Compactor` 不再拿 `log`(可写) + `sink`
(只发进度)，改为拿 `emit`——就是 `Agent._emit` 本身。`compact()` 成功时
`self.emit(CompactionEvent(summary=summary))`：一次调用里 append（盖偏移）+ 广播，和 loop 里每一条
durable 事件走的是同一条路；窗口滑动直接用它的返回值 `log_offset`（`run()` 里拿 user_message 的
偏移开 checkpoint 用的是同一个机制），不再回读 `log.items()[-1][0]`。**UI 一行没改。**

失败/取消仍然发 `done=true`，那不是兜底：瞬时 UI 对象的终结只有两种合法方式——**被记录取代**，或者
（根本没有记录时）**自己的终止帧**。成功路径属于前者，二者互斥且穷尽。

**取舍**：`compaction_delta` 保持瞬时（不入日志、不回放），`compaction` 保持一条、带自己的偏移。
于是「活视图收到的东西 = 日志里的那一条、同一个位置」成了不变量，重连时 `streamHighOffset` 水位线
能认出它，不会把同一条记录画第二遍（往 `compact()` 里塞一句 `self.sink(ev)` 的补法做不到这点：
那样发出去的事件没有 `log_offset`，重连就会重复一行）。

**回归**：`tests/loop_test.py` 13 补上真正缺的那半条——一次真跑（`Agent` + `sink`）里，成功的压缩
必须把 `CompactionEvent` 送到 sink，且**就是**日志里的那一条、带着自己的 `log_offset`；并且线上
**每一条** durable 事件都必须是日志里的同一对象、同一偏移（这是「活视图与回放同形」的可执行版本）。
13b 钉住成功路径没有 `done` 帧、失败路径有 `done` 帧且**没有**压缩记录。`node tests/auto-fold-test.js`
7c 早就钉住了回放形态（窗口第一行就是 `context compressed`），现在活视图落到同一个形态上。
`tests/lazy_check.py`、`tests/selfcheck.py`、`tests/server_test.py` 全绿。

**待验（真机）**：见下面清单第 22 条。



完整 SSH 路径的最后一块拼图：手机上**没有** pip/bash，pylibs tar 改为 CI 预构建、
Release 索引下载。四处改动：

1. **策略门**：`ui/server-bundle.js` 新增 `hasLocalBundle()`（注册了 artifact
   provider 即 false），`ui/ssh-tunnel.js` 的 `chooseStrategy` 的 bundle 分支加此门。
   原因：nodejs-mobile 的 `process.platform` 是 `linux`、手机是 aarch64——不修的话，
   手机连 linux-aarch64 远端会命中"同平台=bundle"并在 provider 硬拒绝处死掉，永远
   走不到 pylibs。
2. **下载器**：`android/host/artifact-provider-android.js`——索引 URL 解析顺序
   `CLUTCH_PYLIBS_INDEX_URL` env → 同目录盖章文件 `pylibs-index-url.txt`（release CI
   用 APK 自己的 tag 写入）→ releases/latest（dev 兜底）。索引必须与 APK 同 commit：
   tar 内嵌 agent/ 源码，漂移会有协议错配风险。下载后本地复算 sha256，远端 VERSION
   门（=tar 哈希前 16 hex）原样复用。**供给 seam 是两问**：`resolvePyLibsVersion(target)`
   只回答"这一版发的是哪个制品"——读几 KB 索引，零字节下载，VERSION 门问的是它；
   `ensurePyLibsTar(target)` 才给字节，只在真安装时调用（`ui/tunnel-bootstrap.js`
   的 `install:fetch` 阶段）。两者缺一，`setArtifactProvider` 直接拒绝。索引条目还会
   自校验 `version === sha256[0:16]`：条目自相矛盾时在下载任何字节之前就被拒。
   **镜像同样作用于这条供给线**：索引与 tar 的取数 URL 都过一遍与组件来源同一处的接缝
   （`ui/net-fetch.js` 的 `mirrorPrefix()`/`mirrored()`，前缀取 `CLUTCH_SOURCE_MIRROR`
   env 或 `~/.clutch/settings.json` 的 `source_mirror`；手机上的入口是插件页顶端那个
   `Source mirror` 字段，见「源镜像在手机上够不着」一节），于是 `github.com` 不可达时索引
   与 tar 一起改从 `<镜像>/<原始绝对 URL>` 取。**改的只是取数的那一跳**：索引缓存仍以
   原始 indexUrl 为键、缓存里存的 `url` 字段与错误文案也仍是原始 URL——盖章 tag 必须继续
   和磁盘上那份对上，镜像今天有明天没有都不该让缓存失效，也不该让别的 release 的索引被
   认领。手机上的 node 18 没有 Chromium 那层栈，代理仍不通（只有直连或镜像）。
3. **CI**：`.github/workflows/release.yml` 增 `pylibs-matrix`（**现在是**
   x86_64/aarch64 × glibc/musl = 4 格：键里没有解释器，tar 的字节也不依赖它——
   当初是 py3.10–3.13 × arch × libc = 16 格、`pip download --platform`，那 16 个
   tar 逐字节相同，见「py 侧清空 5 个钉死 wheel」）+ `pylibs-index`（聚合校验：
   文件名哈希==内容哈希，生成 `pylibs-index.json` 附到 Release）。
4. **确定性修复**：`scripts/build-pylibs-tar.sh` 原会把本机 venv 编译的 `.pyc`
   （cp310，远端 python3.12 根本不加载）连同仓库 `agent/__pycache__` 一起打进 tar，
   且 pyc 内嵌安装时刻 mtime → **两次构建字节不同**，缓存/VERSION 门全失效。已改
   `--no-compile` + 打包前清 `*.pyc`/`__pycache__`（远端首 import 自行编译）。

**验证**（`node tests/android-pylibs-path-test.js`，全绿）：同一目标两次真实构建
sha256 逐字节相同；CI 命名 tar 过假索引服务器 → 真 provider → 真 `ensurePyLibsTar`
seam，落盘沙箱 `~/.clutch/bundles`，`version === fileHash(tar).slice(0,16)`；二次调用
tar 零下载（索引 JSON 每次重读是设计行为）；缺键干净拒绝；篡改下载过不了 sha256 门。
`tests/android-provider-test.js` 第 3 节钉住门不再搬字节：只有索引、没有 tar 时
VERSION 门照过，`tarFetches` 仍为 0；第 4 节钉住索引撒谎（自洽条目 / 自相矛盾条目）
在下载前被拒。
`tests/remote-strategy-test.js` 补 N4：注册 provider 后同平台远端也走 pylibs、无
python3 仍 null、`setArtifactProvider(null)` 还原桌面行为。

**待验**（需设备/真远端）：手机对全新 x86_64 与 aarch64 远端各一键连接成功，远端
`~/.clutch-server/VERSION` == tar 哈希。

## M1 验收对照

| 验收项 | 状态 |
|---|---|
| Node 启动 + `ssh2` 可用 | **Linux 已验**：staging 出的 `nodejs-project/index.js` 按手机目录布局直接启动，写就绪标记 `bridge.port`，SSE 出帧（真实入口 + 真实依赖树，仅换引擎本体） |
| WebView 加载 ui/ + bridge-shim | 代码交付；真机待验 |
| `clutchApi.baseUrl()` 走通（对手动装好后端的远端） | 全链路 Linux 已验（`tests/bridge-server.test.js`：shim→桥→android-host→host-core→(伪)隧道→会话认领→SSE 回推）；真机 ssh2 握手待验 |
| 引擎 JNI（libnode） | C++ 已对照钉版头文件做语法检查；编译+真机待验 |

## Linux 已验证（`node tests/…`，全绿）

- `tests/bridge-server.test.js` — M1 引擎回路端到端：真 shim + 真桥 + 真
  android-host/host-core/settings-mirror，伪隧道/伪 supervisor。覆盖
  baseUrl 认领、settings 镜像 0600/自愈、tunnel.connect/progress(SSE)、
  心跳死→自愈重认领→base-changed 推送、disconnect 释放会话、错误→reject、
  单一 EventSource、`bridge.port` 就绪标记契约。
- `tests/android-provider-test.js` — N3：下载→自算 sha256→落盘桌面同缓存、
  二次命中不重下、清单篡改→拒收且零残留、索引缺键→拒绝、`ensureBundle`
  恒拒绝、`version` 与桌面 `fileHash().slice(0,16)` 逐字节相等；第 10 节起
  镜像整条作用于索引+tar、**只写在 settings 文件里（env 一概不设）也算数**。
- 其余 16 个既有 JS 套件全绿（含 settings-mirror/bridge-shim/
  server-bootstrap——M1 对 `ui/` 的三处共享层改动不破坏桌面；`tunnel-reconnect`
  的 bind 超时/对端死亡两问、`components-panel` 的镜像字段一节、
  `settings-mirror` 第 6 节见各自报告一节）。

## 真机待验清单（下一台 Android 设备/CI device farm）

1. libnode 引擎启动：`adb logcat -s clutch` 见引擎输出；`filesDir/bridge.port` 生成。
2. WebView 首屏：`appassets.androidplatform.net/ui/` 加载、localStorage 持久、
   `?bridge=` 注入生效（shim 连上 `/events`）。
3. 对一台已手动装好后端的远端完成一次完整对话（SSE 流式、权限弹窗、返回键/外链）。
4. 软键盘 `adjustResize`、Activity 重建（旋转）后桥自动重连（shim `retry: 2000`）。
5. N5（M3）：首启弹通知权限；回桌面/锁屏数分钟后回来隧道仍活（前台服务保活）；
   `adb shell dumpsys activity services io.clutch.mobile` 见 `TunnelService`
   处于 foreground；下拉通知栏有静默常驻通知。
6. N7（M3）：窄屏下顶栏两行不溢出、工作区面板在流区下方可滚动、弹窗不出屏。
7. M4：连上远端后熄屏 5–10 分钟，远端 `kill` 掉 sshd（或断网），**不碰手机**，隧道
   应自己重连（`adb logcat -s clutch | grep ladder`）；首启弹一次电池优化豁免对话框
   （拒绝后不再弹）；`adb shell dumpsys power | grep clutch:tunnel` 只在有隧道意图时
   有这把锁，断开后消失。
8. 启动器图标：抽屉/桌面出现红 ▣（不是系统默认小人）；系统若允许选图标形状，圆形
   与方形两种遮罩下标记本体都不被裁，红块四角与圆角遮罩边之间看得见那圈留白——
   `aapt2 dump badging` 的 `application: … icon='res/mipmap-anydpi-v26/ic_launcher.xml'`
   是后台判据，肉眼这一条才是判据（见「启动器图标」一节）。
9. 源镜像（报告"国内镜像没生效"）：插件页顶端填一个镜像 → Save → 判词行印出当前前缀；
   `adb logcat -s clutch | grep '\[artifact\]'` 见 `source mirror … — fetching …`；
   清空后再保存并连一次，同一行变回 `no source mirror set: … (github.com) directly`。
   在**不能**直连 github.com 的网络里，组件市场与远端 pylibs 安装都应能走通（见
   「源镜像在手机上够不着」一节）。
10. 隧道不落地（报告"0.1.47 卡在 Starting tunnel…"）：连一台**对反向转发请求不回话**的远端
    （中间盒 / 非 OpenSSH sshd / 卡住的 request 通道），进度条必须**照常走到连上**。connect
    现在**一条反向转发请求都不发**（先问话的是第一条会话认领之后的插件通道），所以沉默根本
    碰不到 connect 的判决。连上之后在页面里做一件要插件的事（认领一次会话）：那一次请求问的
    是**对端自选端口**（port 0，插件通道没有契约端口），`~/.clutch/tunnel.log` 里此时应出现
    `reverse forward unanswered (…did not answer the reverse-forward request within 4000ms…);
    not asking for a port of its own (plugin)`，紧接着
    `the far side would not forward a port for this client's plugins`——**只问一次**，不会跟着
    再问一个数字；隧道本身不受影响（`tunnel:status` 里没有 `modelPath` 这类字段，连接照旧在），
    远端 sshd 一旦释放掉那个没装上的监听，下一次认领又问 0。对端确实**拒绝**
    （`Address already in use`）时才是另一条路：同一端口阶梯重试 6 次、再请对端自选端口
    （见上一节报告）。
11. 坏掉的 pylibs 树不再"假装修好了"（报告"移动端连不上，报错 no backend"）：在一台
    `~/.clutch-server/VERSION` 与本次发布**相同**、但树里叠了两代 `pydantic*-dist-info`（或
    `PYTHONPATH=~/.clutch-server/site-packages python3 -c "import pydantic, pydantic_core"`
    直接 SystemError）的远端上点连接，必须**看到一次重装并连上**，而不是停在
    "Not connected — no backend"：`~/.clutch/tunnel.log` 里先有
    `[bootstrap] … the VERSION file matches but its tree does not (DUP:pydantic_core) — installing
    over it`，随后重装完成；连上后远端 `ls ~/.clutch-server/site-packages | grep dist-info` 里
    `pydantic*` 各只剩一代，`~/.clutch-server/{VERSION,STRATEGY}` 已更新。反向的一半同样可验：
    tar 传坏（上传成功、解包失败）时界面报的是 `the remote could not unpack the artifact (exit N…).
    Nothing was replaced …`，且**远端 `VERSION` 没变**（`ssh` 上机复核）——这是"失败不再留下半棵树
    的证据"，也是下一次连接会重试的前提。
    - **（2026-11-25 补注）** 两代 `pydantic*` 只可能来自**旧版本留下的树**：当前 tar 里没有 wheel，
      `site-packages/` 是空的，新装的远端那一条 `ls` 什么都不打。所以这一项现在的用途是"从老树升上来"
      的回归，不是常态；常态树不自洽时给的是 `IMPORT:ImportError` / `IMPORT:SyntaxError`（探针导入
      `agent.server`，不再导入 `pydantic`）。
12. 反向转发只归还自己的编号：断开后停一两秒，在远端 `ss -ltnp | grep 127.0.0.1` 里，那条会话
    （以及它自己那条 `sshd: ubuntu@notty`）留下的监听不该还在——**监听不残留**是这条唯一的判据
    （客户端不会替对端去收回什么，也收不了：一条连接只能 cancel 被它自己授予的 forward）。
    那个编号永远是 sshd 当场给的：插件通道没有契约端口，每一次都是
    `client.forwardIn("127.0.0.1", 0, …)`，8892 这类号码不会被预先填进去。所以再认领一次时应
    看到它**重新问 0**、拿到一个新编号，`ss` 里不会出现一个"上一代留下、被别人复用"的写死端口
    （见上一节）。
13. 系统栏同色（报告"状态栏/导航栏不是 App 的底色"）：状态栏、导航栏、App 底色三处同色，
    栏上图标识是浅色；旋转屏幕与弹出软键盘时系统栏区域不闪白（见「系统栏不是 App 的底色」一节）。
14. 缩放锁（报告"两指误触就放大"）：聊天区、顶栏两指蹭与双击都不放大，界面不会停在"糊住且
    不回弹"的状态；图表查看器里捏合、双击 1:1、拖动**照旧**（同一节）。
15. 折叠有过渡（报告"process 在手机上是瞬间展开"）：展开/收起 `process · N steps` 是滑开而不是
    "蹦"出来，时长随内容高度在 200–420ms 之间；移开手指后立刻反点，能从当前高度接上、不重放整段；
    系统"移除动画"打开时直接落位（即**不再**是瞬间，而是"无动画但有终态"）。见「process 块在手机上
    是"蹦"出来的」一节。
16. 翻页有反馈（报告"load earlier records 点下去像没反应"）：点下**同一帧**看到环与 `loading N…`；
    一页较大时先出现 `rendering earlier records…` 再插入；中途再点不产生第二个请求；到历史尽头
    pill 消失；失败时回到 `load earlier records (…)` 并在下面有一行 `Failed to load earlier
    records: …`（同一节）。
17. 设置页的版本号（报告"设置里看不到软件版本"）：设置弹窗第三个标签 **About** 里的号码是人眼
    能读的一行等宽大字，且**等于这个包自己的** `versionName`——
    `adb shell dumpsys package io.clutch.mobile | grep versionName` 与屏上那一行逐字相同（不是
    `dev build`，也不是源码树里可能更新的号）；下面两行分别是 `Android <N> · Android WebView ·
    Chromium <M>` 与后端地址（未连接时是 `not connected`，连上后是那条会话的地址）。切换标签时
    弹窗高度随之变化但仍是滑过去、不是跳过去；About 页可以反复进出，号码不会变成空行。
18. 下拉列表浮在弹窗**上面**而不是里面（报告"模型页的下拉列表被放在窗口里，只能在很窄的一条里拖滚动条"）：
    设置 → **Model**，按 "Saved profiles" 右侧箭头——列表从按钮下方**浮出**并盖住/越出弹窗边框
    （按钮贴着屏幕下沿时从**上方**浮出），宽度至少与按钮同宽、高度到屏幕边为止，**没有第二根
    细滚动条**、也不被弹窗或页签面板切断；在列表里上下拖动时手机本身不跟着滚；把弹窗内容滚到底、
    转屏或弹软键盘，列表跟着按钮走，按钮滚出可见区时列表自己收起；选中一行后按钮显示 profile 名
    与 ✓、列表消失。同一个控件在「Open project」的主机列表、profile 编辑器的 reasoning effort /
    API protocol 上表现一致（见「模型页的下拉列表被窗口裁掉」一节）。
19. 中途掉线的那一截也折叠、续发的消息并进同一块（报告"断开的那部分并不能折叠"）：跑到一半杀掉远端
    sshd（或断网）并让重连失败——流里那一截**立刻**折成 `process · N steps`，块下方**没有**编出来的
    结尾；再发一条消息接着问，等模型答完——**只有一块**，开头贴着最初那条指令、结尾贴着模型的回答，
    步数把中间那截算进去了；改成点 Stop 之后再发消息，则是**两块**（那是新任务）。重启 App 后重新
    打开同一个项目也一样：只有一块，不是摊着的一段加一块（见「会话中途掉线…」一节）。
20. 边跑边折、**默认折着**、折着的时候头行有个环（报告"让内容在流式输出的过程中也可以被随意折叠
    和展开"、"正常进行中的内容也无法被折叠"）：发一个会跑很多步的任务（多轮工具调用），结果**还在
    流式输出**时，第一步刚落地流顶就该出现 `process · N steps`——**这时它是折着的**，头行标签右边
    有**一个转着的环**（不是文字），过程的行在块里继续长、计数跟着变。点一次展开，看到的就是正在到
    达的那些行；再点一次折回去，环回来。终态（答完 / 点 Stop）环自己消失，块保持读者给的状态。
    **在一个已经有上一轮结束过的会话里再发一个新任务**，同样如此（这是报告的主场景：不能只有会话的
    第一轮能折）；跑到一半杀掉远端 sshd 再让它自动续上，续跑的那一段也**当场**进同一块，不是等答完
    才跳一下（见「跑着的时候那一截折不起来」「正常在跑的那一轮也折不起来」两节）。
21. 模型中途说话之后的过程**另起一个** `process` 块（报告"agent 中途输出一句话，后面的内容都不可
    折叠了"）：让它跑一个会中途说几句话的长任务（例如先说"先看测试"再调工具、说完"改完了"再跑一遍）。
    每句话都**留在流里**、在明处；它**上面**的块在那一刻停住（环消失、计数不再变），它**后面**的
    工具行当场收进**一个新块**，头行标 `process · N steps`、带转着的环，默认折着；再往下说话、
    再跑，就再多一块。答完之后：**一句话一个块**，句子都夹在块之间，最后一个块直接贴着回答，
    `completed` 在最下面；重启 App 重开同一个项目，形态**逐块相同**（不是摊着的一段加一个块）。
    只有一句话、中间没有步骤的那种轮次，仍然只有一块（见「模型中途说一句话，后面整段又折不起来」
    一节）。
22. 压缩成功后那张卡**当场换成记录**（报告"compressing context 一直挂着，重连也不消失"）：把上下文
    塞到超窗（长任务 + 几次大文件读取），看到 `compressing context — rolling earlier turns into a
    summary…` 与 `… N chars streamed`；压缩成功的那一刻它**变成**一条 `context compressed`，且留在
    **原位置**（不是钉在块下面不动的卡），后面 agent 的话排在这条记录之后。此时停掉隧道（或锁屏到
    连接掉线）再让它重连：同一条记录**不重复出现**、卡不复活；重启 App 重开同一个项目，那条
    `context compressed` 还在同一个位置（见「`compressing context` 那张卡永远钉在块下面」一节）。

## 与初版方案的偏差（均已定案）

- `app/libs/nodejs-mobile.aar` → 改为按 ABI 的 `libnode.so` + 自有 JNI 壳
  （`cpp/native-lib.cpp`）。少一层 aar 打包，钉版与升级走同一个校验脚本；
  兜底不变（桥以 loopback HTTP 为界，最坏换 sshj 只动一个模块）。
- 前台服务 `TunnelService`（N5 完整形态）原计划归 M3，已随 M3 落地（见上）。
- npm 的 allowScripts 策略会跳过 `ssh2` 的 `install.js`（可选原生
  cpu-features）——Android 上本就要纯 JS 路径，这是期望行为，不是缺陷。

## 从本机到真机：验证与安装手册

### 第 0 步 · 本机验证（无需设备/SDK，全部可复跑）

```bash
uv pip install pip                        # 一次性：uv venv 默认无 pip，构建 tar 需要
for f in tests/*.test.js tests/*-test.js; do
  case "$f" in *e2e*) continue;; esac
  node "$f" || echo "FAILED: $f"          # 56 个套件应全绿（*e2e* 需 CLUTCH_E2E_*，跳过）
done
uv run python -m tests.selfcheck          # python 侧

node tests/android-pylibs-path-test.js    # M2 供给线专项：两次真构建 sha256 相同、
                                          # 假索引→真 provider→缓存命中/篡改拒绝（联网，约 1 分钟）
node tests/remote-strategy-test.js        # N4：provider 注册后同平台远端也走 pylibs
```

更强的本机验证（可选）：`node tests/remote-bootstrap-e2e.js` 用 PC 对一台真远端
走完整 probe→安装→健康门。手机跑的是**同一批宿主 JS**（sync 脚本原样复制），
这条绿了，手机端剩余风险就只剩 nodejs-mobile 引擎与 ssh2 握手本身。

### 第 1 步 · 出一个 APK

**首选——CI 代劳（本机无需任何 SDK）**：

- **正式路线**：推 `v*` tag → `release.yml` 的 `pylibs-matrix`/`pylibs-index`/
  `android-apk` 三个 job 串行 → Release 页直接下载 `clutch-android-<tag>.apk`
  （索引已自动盖章，就是本 tag 的 pylibs-index.json）。
- **快迭代路线**：Actions 页手动跑 **android-debug**（可选 `pylibs_index_url`
  输入，比如第 2 步 B 路线的局域网索引；留空 = 最新 Release 的索引）→ 下载
  artifact `clutch-android-debug-apk`。

**本机路线**（需 JDK 17 + Android SDK）：

```bash
scripts/build-android-apk.sh "<pylibs-index-url>" dev clutch-android.apk
```

三种路线产物一致（debug 签名，覆盖安装需先卸载——签名互不相同）。

### 第 2 步 · 给手机一个 pylibs 索引（仅本机/局域网构建需要；CI 路线已自动盖章）

手机装后端时要从索引下载 CI 预构建 tar。两条路二选一：

**A. GitHub Release 路线（最接近最终形态）**：仓库推到 GitHub → 打 `v*` tag →
release workflow 的 `pylibs-matrix` + `pylibs-index` 两个 job 产出 16 格 tar +
`pylibs-index.json` → 把
`https://<owner>/<repo>/releases/download/<tag>/pylibs-index.json`
写进 `android/host/pylibs-index-url.txt` → 重跑 sync 或 `build-android-apk.sh`
（该文件在 sync 时被打进包，provider 启动时读它）。**Release 的 android-apk
job 已把这条路线整个自动化**——此处仅供本机自建 APK 时手工对齐。

**B. 局域网快路（迭代最快，不依赖 CI）**——在 PC 上现构建、现供出，命名逐字对齐 CI：

```bash
ssh <远端> python3 --version                               # 只要 >= 3.8；版本不进 tar 的名字
mkdir -p /tmp/pylibs-srv && cd /tmp/pylibs-srv
bash <仓库>/scripts/build-pylibs-tar.sh t.tar.gz Linux x86_64 glibc
H=$(sha256sum t.tar.gz | cut -d' ' -f1)
mv t.tar.gz "agent-pylibs-linux-x86_64-glibc-${H:0:16}.tar.gz"
printf '{"linux-x86_64-glibc":{"file":"agent-pylibs-linux-x86_64-glibc-%s.tar.gz","sha256":"%s","version":"%s"}}\n' \
  "${H:0:16}" "$H" "${H:0:16}" > pylibs-index.json
python3 -m http.server 8000        # 供出；aarch64 远端同法换 arch 再建一条
```

然后 `echo "http://<PC局域网IP>:8000/pylibs-index.json" > android/host/pylibs-index-url.txt`
→ sync → 重新出 APK。手机与 PC 同一 Wi-Fi 即可。构建脚本不打 wheel：只拷 `agent/` 与空的
`site-packages/`，所以 x86 的 PC 也能直接构建 aarch64 的 tar，无需 QEMU；tar 的字节与 target 无关
（`tests/android-pylibs-path-test.js` 钉着这条）。索引键里**没有解释器版本**——一台 py3.8 远端和一台
py3.12 远端拿的是同一个 artifact，解释器地板（`PY_FLOOR = [3, 8]`）是 host 侧对探针结果的一句话判断。

### 第 3 步 · 真机验收（M1+M2 判据）

1. **冷启动**：App 打开出现 Clutch 界面 = node 引擎起来了、桥握手成功
   （`adb logcat` 可看 NodeEngine/node 日志；界面前端走 `bridge.port` 就绪标记）。
2. **准备远端**：全新 Linux——x86_64 用任意云主机/局域网机器/sshd 容器；
   aarch64 用树莓派、ARM 盒子或 ARM 云实例。要求：sshd 能被手机访问、有 python3。
3. **连接**：App 里填 SSH 主机/用户/密钥 → 一键连接。观察进度：
   probe → 下载 tar（第 2 步的索引）→ SFTP 上传 → 远端解压 → 前向转发 → 健康门
   （反向转发不在这条路上：它由第一次 claim 为插件端点单独安装，见 `ui/tunnel-connect.js`）。
4. **远端核对（M2 的硬判据）**：
   ```bash
   ssh <远端> cat ~/.clutch-server/VERSION        # 16 hex
   ssh <远端> ls ~/.clutch-server                 # agent/ site-packages/ STRATEGY=pylibs
   ```
   VERSION 应 == 所装 tar 的 sha256 前 16 位（索引里 `version` 字段的值）。
5. **完整对话**：设置里配 LLM key（**模型请求在本机进程内发出**，走 `ui/llm-client.js`，
   不经过隧道、也不需要隧道上有任何端口），发一轮消息确认 SSE 流式与权限确认弹窗正常。
6. **M2 达标线**：x86_64 与 aarch64 各一台全新远端一键连接成功，且 VERSION==tar 哈希。
