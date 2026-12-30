# 单文件 JS 插件系统（Plugin System v1）

## Goal

当前已有不少用户在 fork 仓库后进行高度个性化的盘中扩展（例如分时均价线做T买卖点提醒、自定义分时指标/参考线、读取本地持仓表联动提醒、以及将告警转发至飞书/钉钉等外部通道）。这类需求过于个性化，既不便合入主干，又让用户长期承受同步上游代码冲突和自行打包的维护成本。

完成后，`ashare-volpulse` 将原生提供一套**低侵入、单文件 `.js` 导入分享、支持分钟级近似复盘回测**的插件扩展体系（默认无已安装插件，对未启用用户零影响）：
- 以 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts) 为唯一协议权威源，并配套开发者指南 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md)，支持以单个 `.js` 文件编写、导入与分享策略提醒、分时图叠加标注、轻量状态胶囊与实盘告警外发插件；
- 保留插件完整的当前用户态 Node.js 联网与本地文件读写能力，同时采用 Electron `utilityProcess` 独立子进程 + 宿主看门狗保障主程序与看盘链路的稳定性；
- 实盘主链路彻底非阻塞：标准行情推送与内置告警 0ms 零等待，插件叠加层与徽章经独立轻量通道异步增量合入；
- 零 DOM/React 面板入侵：所有视觉展示均由插件输出结构化数据，由主程序统一按 A 股暗色红涨绿跌规范渲染；
- MVP 直接打通「**复盘回放控制台**」，支持同一份 `evaluate` 代码在本地录制的历史交易日上进行防前视（anti-look-ahead）分钟级近似回测与临时调参，满意后可一键将非敏感参数应用到实盘。

## Threat Model（威胁模型）

本系统明确采用**「用户自愿信任 + 稳定性隔离」**模型，**不是安全沙箱**：
- **本机权限边界**：插件运行于独立 `utilityProcess` 中并保留完整当前用户态 Node.js 能力（`node:fs`、`fetch`、`node:child_process` 等）。恶意插件理论上可自行读取当前用户有权访问的本机文件（含 `%APPDATA%\hithink-finance\credentials.env`、`ashare-volpulse.sqlite`，或以同用户身份调用系统 DPAPI/Keychain 解密 `.enc` 文件）。因此子进程隔离仅保障主进程稳定性，绝不宣称可阻止恶意插件窃密；风险防控核心在于两阶段源码预览确认与显式风险告知。
- **防意外泄露卫生措施**：宿主不主动向子进程传递主程序 `AppDatabase`、`BrowserWindow` 或主程序 `safeStorage` 解密后的 API Key，并在启动子进程时从 `process.env` 剔除 `HITHINK_FINANCE_API_KEY`（明确界定为防意外泄露的卫生措施，而非安全边界）。
- **插件间信任与防串改**：方案 (a) 下全部已启用插件共用同一常驻插件子进程的 `globalThis`，插件之间互相信任；为防无意改写行情对象造成串台，宿主传给每个插件 `evaluate` 的独立行情 DTO 均做深冻结或独立克隆。
- **密钥与日志卫生**：插件自身 `type: 'secret'` 配置经 `safeStorage` 独立加密存至 `plugin-secrets.enc`，仅通过 `ctx.secrets` 暴露给实盘异步/生命周期钩子（不传入 `evaluate`、不传入 `REPLAY`）；`ctx.log` 转发渲染进程前，宿主对已配置密钥明文执行 `[REDACTED]` 替换脱敏。

## Behavior

**单文件 `.js` 两阶段防 TOCTOU 导入与本地修改确认**
- 在「设置」页新增独立子页「**插件扩展**」（接入 `settingsNavigation.ts`），提供「导入 `.js` 插件」「打开插件目录」「重新加载」「重启插件进程」等操作入口。
- 导入严格遵循**两阶段防 TOCTOU 流程**：
  1. **静态读取、内存缓存与预览（零执行）**：选择本地 `.js` 文件后（大小上限 `2 MB`），主进程以 UTF-8 仅读取一次原始字节并缓存在主进程内存，计算 SHA-256、静态提取元信息预览、签发一次性短生命周期 `previewToken`（TTL 5 分钟）；弹出安装确认弹窗，显式提示本机文件与联网风险并提供完整源码预览。
  2. **确认后独立校验进程加载**：用户点击「确认信任并安装」后，主进程仅使用 `previewToken` 对应的内存缓存字节（再次核对 SHA-256，绝不重新读取外部源路径），启动一个**一次性短生命周期校验 `utilityProcess`** 执行 `validateModule`（校验完立即退出，绝不波及常驻实盘插件进程）。
     - 校验 `apiVersion === 1`、`id` 合法性（正则 `^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$` + 禁止 Windows 设备保留名 `con/prn/aux/nul/com1..9/lpt1..9` 含首点前缀）、必填字段与钩子定义；
     - 若运行时导出的 `id` 或 `version` 与静态预览不一致，拒绝安装或强制要求二次确认；
     - 识别模块格式（ESM / CommonJS），原子落盘至 `userData/plugins/<id>.mjs` 或 `<id>.cjs` 并写入 `installed_plugins`；校验失败时宿主托管文件与数据库记录原子回滚。
- **同 ID 覆盖更新**：若目标 `id` 已安装，确认弹窗展示版本号变更并显式提示「**将继承 N 个已保存密钥**」，默认保留原有非敏感参数与已加密 `secret`。
- **禁止静默自动执行未登记文件**：宿主只加载 `installed_plugins` 中已登记记录，绝不自动扫描并执行目录中新出现的未登记文件；若已安装文件在磁盘上的 SHA-256 与数据库不一致，状态标为 `MODIFIED_PENDING_CONFIRM`（本地已修改，待确认）并暂停加载，需用户在设置页点击「重新加载」确认后才更新哈希并加载。

**独立插件子进程、生命周期与看门狗熔断（方案 a）**
- **懒启动条件统一**：无已启用插件且无回放插件请求时，不启动常驻插件子进程（导入校验统一走一次性短生命周期校验进程）。
- **生命周期与双状态模型**（权威类型见 [`volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts)）：
  - `ctx.state`（当日态，按 `(pluginId, mode, tradeDate)` 隔离，切交易日或新回放清空）与 `ctx.store`（实例态，按 `(pluginId, mode)` 隔离，跨日保留）；
  - `onInit(ctx)`：实盘启用/重载时执行 1 次；回放单日开始前以 `mode: 'REPLAY'`（`secrets = {}`）执行 1 次；
  - `onDayStart(ctx)`：实盘盘中启动后的**首个有效交易日帧**及每次跨日时触发；回放单日开始前在 `onInit` 后触发；
  - `onConfigChange(ctx)` / `onDispose(ctx)`：仅实盘；
  - `onSchedule(ctx)`：仅实盘按 `scheduleIntervalSec`（≥ `5s`）触发，**严格单飞**（上轮未完成则跳过本轮），仅传入轻量 `marketSummary`；
  - `evaluate(ctx)`：**必须同步**，实盘与回放共用，不传入 `ctx.secrets`；
  - `onAlert(event, ctx)`：仅实盘，受 `subscribeAlerts: 'none' | 'self' | 'all'` 控制（`'self'` 仅订阅本插件自身触发的 `PLUGIN_SIGNAL`）；每插件并发上限 `3`、待处理队列上限 `20`（超出丢弃最旧并记录警告）、单次超时 `10s`。
- **两级耗时监控与看门狗熔断**：
  - **常规单插件耗时归因**：worker 内部用 `performance.now()` 逐插件测量 `evaluate` 耗时——软告警 `> 100ms` 记录慢执行日志，单插件超预算 `> 150ms` 或抛错计为 1 次故障；**只要单插件成功在预算内完成 1 次即清零连续故障计数**，连续达到 `3` 次即标记为 `FAULTED` 并跳过评估（不重启子进程、不影响其余插件）。
  - **死循环看门狗与实盘/回放隔离**：实盘运行在常驻 `liveWorker`（单帧看门狗 `500ms`，异步 `onDayStart`/`onInit`/`onConfigChange`/`onDispose` 走独立生命周期看门狗，不占用 500ms 同步帧预算），复盘回放按需启动独立的 `--replay-worker` 子进程（批量看门狗 `5000ms`，与实盘物理隔离事件循环、模块缓存与熔断状态）。worker 在进入每个插件的同步评估或钩子前向主进程同步上报 `eval-enter { pluginId, seq, kind }`；若实盘超时，主进程强制 kill 实盘子进程，将匹配 `seq`/`kind` 的活跃插件标记为 `FAULTED` 并自动重启跳过该插件（**看门狗重启不计入异常崩溃配额**）。
  - **异常崩溃配额与恢复**：非看门狗触发的意外崩溃最多有界退避自动重启 `3` 次（超限提示手动重启）；进入 `FAULTED` 的插件须经用户点击「重试 / 重新加载」或保存修改后的配置方解除熔断。
  - **模块缓存释放**：文档与设置页明示，ESM `?rev=` 热重载会在 V8 模块缓存留存旧实例，可通过「重启插件进程」彻底释放。

**实盘非阻塞主链路与独立增量推送**
- `DashboardStateBuilder.buildDashboardState()` 保持 100% 同步：主进程立即推送 `MarketDashboardState` 并立即派发内置急缩放/阈值告警（**0ms 阻塞**）。
- `PollingScheduler` 分钟闭合或补齐时向插件子进程增量同步 `bars`，每 3 秒快照帧以**单飞合并**方式异步投递轻量快照与指标给插件子进程（若上一帧尚未返回，合并为最新帧不堆积）。
- 插件评估完成后：
  - 信号经 `PluginSignalGate` 守卫/限流后立即送入 `AlertDispatcher`；
  - `overlays` 经独立 IPC `PLUGIN_OVERLAYS_UPDATED` **仅推送给详情浮层窗口**（不广播给 HUD，杜绝无效序列化）；
  - `badges` 经轻量 IPC `PLUGIN_BADGES_UPDATED` 推送给详情浮层与 HUD，并携带 `asOfTimestampMs` 与 `stale` 标记；
  - 若当前帧超时或子进程重启中，界面沿用上一帧 `overlays` / `badges` 并显式标为插件数据陈旧。

**结构化扩展面（零 DOM 入侵）**
- **① 多态告警通道（`PLUGIN_SIGNAL`）**：
  - 落库 `alert_events`（`event_type = 'PLUGIN_SIGNAL'`、`plugin_meta_json` 记录 `pluginId / pluginName / tag / tone / chartMarker`，参与 30 交易日滚动清理），同步驱动系统通知、HUD 按 `tone` 呼吸高亮、提示音与事件流「插件信号」筛选；
  - **标的与时段守卫**：受全局 `alertsEnabled`、`!status.stale` 控制；自选股额外受 `watchlist.alertEnabled` 控制，受管指数额外受 `indexThresholds[symbol]?.enabled !== false` 控制；默认仅连续竞价派发，若 `allowAuctionSignals: true` 则允许在 `OPEN_AUCTION` / `AUCTION_GAP` 且具备有效 `09:25` 竞价锚点时派发（`minuteIndex` 统一记为 `-1`，时间展示 `'09:25'`）；
  - **去重键与水合隔离**：宿主统一生成规则键 `PLUGIN:<pluginId>:<symbol>:<signalKey>`；支持 `cooldownMinutes`（默认 5，范围 0..240）与 `oncePerDay: true`；重启水合时 `PluginSignalGate` 仅加载 `PLUGIN:` 前缀键，`ThresholdAlertEngine` 反向排除 `PLUGIN:` 前缀键；
  - **实盘硬限流语义**：单插件**滑动 60 秒窗口 ≤ `5` 条**、**当日 ≤ `100` 条**（盘中重启后从当日 `alert_events` 计数恢复）；被限流拦截的信号不派发、不落库、**不锁定** `oncePerDay` / 冷却，且**不绘制** `chartMarker`。
- **② 分时图叠加层（`overlays`）**：
  - `EnergyDualChart` 复用现有 ECharts 实例渲染插件 `lines`（单插件单标的 ≤ `6` 条、**跨插件单图总线数 ≤ `12` 条**，序列 ID 命名空间 `plugin:<pluginId>:<lineId>`，缺失保持 `null` 绝不补零）、`priceLines`（单插件单标的 ≤ `10` 条）、`markers`（单插件单标的 ≤ `40` 个）；
  - 当日已触发且带 `chartMarker` 的 `PLUGIN_SIGNAL` 事件自动投影到主图价格曲线上（不混入下图急放/急缩边际量比散点）；`MARKET_TOTAL` 的 `axis: 'price'` 与 `chartMarker` 锚定上证点位右轴（无上证点位数据时跳过）；
  - 所有插件 Tooltip 文本经 `escapeHtml` 转义并强制标注 `[插件名]` 来源，呼应真实数据完整性。
- **③ 轻量状态胶囊（`badges`）**：
  - 单插件单标的 ≤ `2` 个、**跨插件单标的 HUD 总数 ≤ `3` 个**，限长 `10` 字符，严格使用 `up / down / warn / accent / neutral` 语义色板（遵循 A 股红涨绿跌规范）。
- **④ 声明式配置表单（`configSchema`）**：
  - 支持 `global` 全局参数与 `perSymbol`（覆盖**自选股与受管指数**）单标的参数；遵循 [`docs/specs/settings-subpages.md`](settings-subpages.md) 草稿语义，切换设置子页保留普通参数草稿并点亮提示点，`secret` 明文输入框在保存/切页/关闭时立即清空。

**独立复盘回放全链路联调（分钟级近似回测）**
- 明确向用户传达：复盘回放为**同一份 `evaluate` 代码的分钟级近似回测**（盘中 3 秒实时价 vs 回放分钟收盘价；回放不执行 `onSchedule`/`onAlert` 且无 `secrets`；第 240 帧 `minuteIndex = 239` 保持既有 `POST_MARKET` 阶段不破坏回归基线）。
- **防前视（Look-ahead Bias）硬约束**：回放第 `k` 帧（`stepIndex = 0` 为 `09:25` 竞价，`stepIndex = k ∈ [1..240]` 对应 `minuteIndex = k - 1`）的 `todaySeries` 严格截断为 `minuteIndex <= k - 1`，`quote`（含 `high / low / open / price / turnoverCny / volumeShares`）严格由截至该帧的数据推导；`calcVwapSeries` 等所有 `helpers` 仅基于截断视图计算。
- **全入口异步化与竞态保护**：`InteractiveReplayController` 引入单调递增 `computeGeneration` 令牌，覆盖全部可触发重算的入口（`getState` 挂起刷新、`loadDate`、`play`、`pause`、`restart`、`seek`、`step`、`updateParams`、`resetParams`、`markAppliedToLive`、`syncLiveMonitorConfig`、`syncWatchlistChanged`、`notifyRecordedDataUpdated` 及 `updateReplayPlugins`），过期世代的 RPC 响应一律丢弃；当插件子进程不可用时，基础 241 帧回放降级照常运行，仅插件回放区展示报错。
- **稀疏回放存储**：默认非重绘曲线（`repaintable !== true`）仅存终态 241 序列 + 逐帧截断游标，前端按 `slot <= stepIndex` 截断显示；重绘曲线（`repaintable: true`）与 `priceLines / markers / badges` 按变化帧差分存储，控制整日回放内存占用。
- 回放控制台支持勾选参与回放的插件（`supportsReplay !== false`）、临时调整非敏感参数即时重算、展示各插件触发数/耗时/报错，并支持一键将满意参数应用至实盘。

**卸载清理闭环**
- `uninstallCleaner` 清理前先优雅终止插件子进程释放文件锁，并在预检清单中显式展示 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc`，全量清理后无残留。

## Constraints

- **零主干侵入与领域纯净**：`src/core/` 保持零 Electron、DOM、文件系统与网络 IO 依赖，不改动现有两市聚合（`000001.SH + 399106.SZ`）、对比基线、全天预测与急缩放告警公式。
- **独立 ABI DTO**：插件消费冻结在 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts) 中的 `PluginSymbolView` / `PluginMarketTotalView` DTO，严禁将内部 `SymbolEnergySnapshot` / `IntradayBarRow` 原样透出导致今后重构破坏插件兼容性。
- **零 MSVC 与双端打包兼容**：仅使用 Electron 45 内置 `utilityProcess`、`node:sqlite` 与原生 Node API，兼容 Windows `.zip` 与 macOS `.dmg`（`asar: true`）。
- **默认零副作用**：无已启用插件且无回放插件请求时，不启动常驻插件子进程，对既有实盘轮询、复盘回放与 UI 渲染零性能与行为影响。
- **SQLite 幂等迁移**：`alert_events` 增加 `plugin_meta_json` 列与新增 `installed_plugins` 表必须完全幂等且保留原 `id` 与历史记录；30 交易日滚动清理同步覆盖 `PLUGIN_SIGNAL` 记录。
- **渲染安全边界**：渲染进程维持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；插件文本经 `escapeHtml` 转义，严禁回传 `secret` 明文或注入任意 HTML。
- **协议单一源一致**：主进程实现、文档与校验规则必须与 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts) 及 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md) 逐条一致。

## Out of Scope

- 不向插件开放自定义 React 组件、任意 DOM 注入、独立弹窗或修改主窗口布局的能力。
- 不做限制联网/读文件的 OS/WASM 硬安全沙箱（用户自愿承担所装插件的信任责任）。
- 不内置远程插件商店、自动联网拉取安装或自动更新第三方插件功能。
- 不支持多文件包/压缩包导入或内置 npm 依赖安装（v1 严格聚焦单 `.js` 文件）。
- 不在插件系统中重复实现行情源采集适配器（继续沿用 [`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md)）。
- 不实现自动下单或交易执行接口。

## Acceptance Criteria

- **默认无感与懒启动**：无已启用插件且无回放插件请求时，不拉起常驻插件子进程，既有测试、构建与回放回归基线零回归。
- **两阶段防 TOCTOU 导入与修改确认**：
  - 预览阶段仅读取并内存缓存字节，绝不执行顶层代码；修改源文件后再提交，落盘的仍是预览时缓存的字节（防 TOCTOU）；
  - 校验在一次性短生命周期 `utilityProcess` 中执行，不波及常驻实盘插件；运行时 `id/version` 与预览不符时拦截或触发二次确认；校验失败时宿主托管文件与数据库记录原子回滚；
  - 同 ID 覆盖更新明确提示继承密钥数量；手动修改已安装文件导致 SHA-256 变更时暂停自动加载并标为待确认，目录中未登记的新 `.js` 文件绝不自动执行。
- **看门狗熔断、并发限流与主链路非阻塞**：
  - 单插件 `evaluate` 抛错或内部耗时超 `150ms` 连续 3 次进入 `FAULTED`（成功 1 次即清零计数），不影响其余插件；死循环插件触发整帧 `500ms` 看门狗后自动重启子进程并摘除该故障插件（不消耗异常崩溃配额）；
  - 实盘推送 `MarketDashboardState` 与内置告警零阻塞等待插件 RPC；`overlays` 仅推送给详情浮层窗口不广播给 HUD；
  - `onAlert` 遵守并发上限 3 / 队列 20 / 超时 10s，`onSchedule` 严格单飞；卫生测试验证常驻子进程 `process.env` 不含 `HITHINK_FINANCE_API_KEY`（注：仅作防意外泄露卫生验证，非安全沙箱论据），`ctx.log` 中的 `secret` 明文被替换为 `[REDACTED]`。
- **告警、图表与徽章全链路**：
  - 示范「分时均价线做T提醒」插件正确渲染叠加线、上下轨、成本线、状态胶囊与 `T买 / T卖` 标注，Tooltip 标注 `[插件名]` 并转义 `<script>` 等特殊字符；
  - 验证 `PLUGIN:<pluginId>:<symbol>:<signalKey>` 去重与水合隔离（不污染 `ThresholdAlertEngine`）、滑动 60 秒 5 条与每日 100 条（重启恢复计数）硬限流、被限流信号不锁冷却/不落 `chartMarker`、`allowAuctionSignals` 竞价信号（`minuteIndex = -1`）、受管指数与 `MARKET_TOTAL` 守卫、跨插件单图 ≤ 12 线与 HUD ≤ 3 胶囊上限全部生效。
- **复盘回放防前视与竞态保护**：
  - 防前视探针单测断言：回放第 `k` 帧插件无法看到 `minuteIndex > k - 1` 的任何分钟条、未来 `high/low` 或未来 VWAP 数值；
  - 回放单日调用 `onInit(REPLAY，secrets={})` → `onDayStart(REPLAY)` → 241× 同步 `evaluate`，绝不调用 `onAlert` / `onSchedule`、不写实盘 `alert_events`、不弹系统通知；
  - 并发切换日期/改参数/拖动进度条时，`computeGeneration` 丢弃过期 RPC 响应无竞态覆写；插件 worker 故障时基础 241 帧回放降级照常可用。
- **凭据与清理闭环**：插件 `secret` 仅经 `safeStorage` 加密存储、状态查询零明文、切设置子页立即清空输入框；应用内全量卸载清理能停止插件子进程并彻底删除 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc`。
- **验证门禁**：基于 `PluginWorkerTransport` 抽象跑通纯 Node `vitest` 全套单测（`npm run typecheck`、`npm run test`、`npm run build` 全绿），并对 `asar: true` 打包产物完成 E2E 冒烟验收。
