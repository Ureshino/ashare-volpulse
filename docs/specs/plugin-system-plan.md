# 单文件 JS 插件系统（Plugin System v1）分阶段实施计划

> **关联文档**：
> - 唯一协议权威源：[`docs/plugin-sdk/volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts)
> - 对外插件开发与分享指南：[`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md)
> - 应用功能规格：[`docs/specs/plugin-system.md`](plugin-system.md)
> - 所在分支：`feat/plugin-system`
>
> 本文档将 [`plugin-system.md`](plugin-system.md) 拆解为 5 个可独立验证、按逻辑节点本地提交的实施阶段，确保每一步均可静态类型检查与单测闭环。**当前设计与实施计划已评审确认，将按 Step 1 → Step 5 顺序逐步实施。**

---

## 阶段总览

| 阶段 | 主题 | 核心产出 | 依赖 |
| :---: | --- | --- | :---: |
| **Step 1** | 协议共享类型、DTO 映射、纯辅助工具与 SQLite / 凭据存储 | `src/shared/pluginTypes.ts`、独立 DTO 映射、清洗与纯工具、多态告警 `PLUGIN_SIGNAL` 扩展、`installed_plugins` 与 `alert_events` 幂等迁移、`PluginSecretStore` 与卸载清理纳入 | — |
| **Step 2** | `PluginWorkerTransport` 抽象、独立子进程运行时与防 TOCTOU 导入 | `src/main/plugins/`（传输抽象、`utilityProcess` 与 Node 测试适配器、一次性校验进程、Worker 运行时、看门狗熔断、冷却与滑动窗口限流、`electron.vite.config.ts` 多入口） | Step 1 |
| **Step 3** | 实盘非阻塞接入、独立增量 IPC 通道与图表 / HUD 渲染 | `PollingScheduler` 非阻塞单飞调度、`PLUGIN_OVERLAYS_UPDATED`（仅详情窗）与 `PLUGIN_BADGES_UPDATED`、`AlertDispatcher`（含 `-1` 竞价与 `onAlert`）、`chartData.ts` / `chartOption.ts`、`AlertsPanel` & `HudView` | Step 2 |
| **Step 4** | 独立复盘回放全入口异步化、防前视与稀疏存储联调 | `InteractiveReplayController` 全入口异步/串行化 + `computeGeneration` 令牌、防前视截断与探针测试、回放稀疏叠加压缩、`ReplayConsolePanel` 调参 UI | Step 2、3 |
| **Step 5** | 设置页「插件扩展」管理 UI、示例插件与打包 E2E 冒烟 | 设置子页（导入预览防 TOCTOU 弹窗、继承密钥提示、本地修改确认、动态全局/单股表单、脱敏日志抽屉）、两份示范单 JS 插件与 `asar` 打包冒烟验收 | Step 3、4 |

---

## Step 1：协议共享类型、DTO 映射、纯辅助工具与 SQLite / 凭据存储

**目标**：在不触碰主进程调度与 UI 的前提下，定型与 [`volpulse-plugin.d.ts`](../plugin-sdk/volpulse-plugin.d.ts) 一致的内部共享契约、独立行情 DTO 映射、清洗工具及本地存储/凭据层。

### 改动清单
1. **新建 `src/shared/pluginTypes.ts`（并与 `docs/plugin-sdk/volpulse-plugin.d.ts` 保持严格类型对齐）**：
   - 定义完整 ABI DTO 与内部管理类型：`PluginSymbolView`、`PluginMarketTotalView`、`PluginQuoteView`、`PluginBarPoint`、`PluginMarketSummary`、`PluginConfigField`、`PluginConfigSchema`、`PluginConfigValues`、`PluginAlertMeta`、`PluginSignalOutput`、`PluginSymbolOverlay`、`PluginBadgeOutput`、`PluginEvaluateResult`、`PluginImportPreview`（含 `previewToken`、`sha256`、`sourcePreview`、`staticMeta`、`existingVersion`、`inheritedSecretCount`）、`InstalledPluginRecord`、`PluginRuntimeStatus`（含 `ACTIVE / DISABLED / FAULTED / MODIFIED_PENDING_CONFIRM`）、`PluginLogEntry`、`LivePluginOverlaysPayload`、`LivePluginBadgesPayload`（含 `asOfTimestampMs`、`stale`）、`SparseReplayPluginResult`。
2. **扩展 `src/shared/types.ts` 与 `src/shared/constants.ts`**：
   - `AlertEventType` 扩展加入 `'PLUGIN_SIGNAL'`；`AlertEventInput` 增加可选 `pluginMeta?: PluginAlertMeta | null`（文档注明 `minuteIndex === -1` 专用于 `09:25` 集合竞价插件信号）。
   - `ReplaySessionState` 增加可选 `replayPlugins?: ReplayPluginSessionState | null`。
   - `constants.ts` 新增常量：`PLUGIN_API_VERSION = 1`、`PLUGIN_RULE_KEY_PREFIX = 'PLUGIN:'`、`PLUGINS_DIR_NAME = 'plugins'`、`PLUGIN_DATA_DIR_NAME = 'plugin-data'`、`ENCRYPTED_PLUGIN_SECRETS_FILENAME = 'plugin-secrets.enc'`，以及各类限额常量（单文件 ≤ `2 MB`、单插件单标的曲线 ≤ `6` / 参考线 ≤ `10` / 标注 ≤ `40` / 胶囊 ≤ `2`、跨插件单图总线数 ≤ `12` / HUD 单标的胶囊 ≤ `3`、滑动 60 秒 ≤ `5` 条 / 每日 ≤ `100` 条、单插件软告警 `100ms` / 超预算 `150ms` / 整帧看门狗 `500ms` / 回放批量看门狗 `5000ms`、连续故障 `3` 次、`onAlert` 并发 `3` / 队列 `20` / 超时 `10s`、`previewToken` TTL `5` 分钟）。
3. **新建 `src/shared/pluginSanitizers.ts`、`src/shared/pluginHelpers.ts` 与 `src/shared/pluginDtoMapper.ts`**：
   - `pluginSanitizers.ts`：
     - 严格校验 `pluginId`：正则 `^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$` + 黑名单 Windows 保留设备名（`con/prn/aux/nul/com1..9/lpt1..9` 及其首点前缀）；
     - 清洗 `configSchema`（支持 `global` 与 `perSymbol`），剥离 `type: 'secret'` 绝不写入非敏感配置 JSON；
     - 清洗 `signals / overlays / badges`（缺失值严禁补零、校验合法颜色白名单、截断超长文本与超额元素，保留 `repaintable` 标记）；
     - 实现 `redactSecretValues(text, secrets)` 用于日志脱敏（`[REDACTED]`）。
   - `pluginHelpers.ts`：纯工具函数实现（`calcVwapSeries`、`calcMa`、`minuteIndexToLabel` 严格对齐 `tradingClock.ts` 且 `-1 → '09:25'`、越界安全返回 `''`、`slotIndexToLabel`、`formatTurnover`、`calcVolumePriceQuadrant`），复用 `src/core/` 纯逻辑且**零改动 `src/core/`**。
   - `pluginDtoMapper.ts`：将内部 `SymbolEnergySnapshot` / `MarketTotalState` / `IntradayBarRow` 映射为冻结/独立的 `PluginSymbolView` / `PluginMarketTotalView` DTO（剔除 `source`、`degradedReason`、`baselineMeta`、`shReference` 等内部字段），并提供**回放防前视截断构造器** `buildTruncatedReplaySymbolView(bars, auction, prevBars, stepIndex)`。
4. **扩展 `src/main/storage/database.ts`**：
   - 新增 `installed_plugins` 表（`id TEXT PRIMARY KEY, file_name TEXT NOT NULL, module_format TEXT NOT NULL, enabled INTEGER NOT NULL, replay_enabled INTEGER NOT NULL, config_json TEXT NOT NULL, sha256 TEXT NOT NULL, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL`）及 CRUD 方法。
   - 幂等迁移 `alert_events` 补充 `plugin_meta_json TEXT` 列（保留原 `id` 与历史记录）；
   - 新增 `getTriggeredPluginRuleKeys(tradeDate)`（仅返回 `rule_key LIKE 'PLUGIN:%'`）与 `getPluginDailyAlertCounts(tradeDate)`（重启恢复每插件每日 100 条计数）；
   - 同步更新 `getTriggeredRuleKeys(tradeDate)`（或新增过滤参数）确保 `ThresholdAlertEngine` 水合时排除 `PLUGIN:` 前缀键。
5. **新建 `src/main/storage/pluginSecretStore.ts` 与更新 `src/main/cleanup/uninstallCleaner.ts`**：
   - 经 `safeStorage` 独立加密存取 `plugin-secrets.enc`（按 `pluginId -> fieldKey`），对外仅暴露 `{ configured, encryptionAvailable }`；支持查询某 `pluginId` 已保存密钥数量（用于同 ID 更新提示）及卸载全清。
   - 将 `plugins/`、`plugin-data/`、`plugin-secrets.enc` 纳入 `uninstallCleaner.ts` 预检清单与清理执行。

### 单元测试与验收
- 新建 `tests/shared/pluginSanitizers.test.ts`、`tests/shared/pluginHelpers.test.ts`、`tests/shared/pluginDtoMapper.test.ts`：覆盖 `pluginId` 边界（含 `a..b`、末尾点、`con.v1`）、颜色注入、日志密钥脱敏、`minuteIndexToLabel(-1 / 0 / 239 / 999)`、VWAP 零成交量、以及回放防前视截断 `high / low / todaySeries`。
- 扩展 `tests/storage/database.test.ts`、新建 `tests/storage/pluginSecretStore.test.ts`、扩展 `tests/main/uninstallCleaner.test.ts`：覆盖幂等迁移、水合前缀严格隔离、每日计数恢复、`secret` 加密零泄露与卸载清理。

---

## Step 2：`PluginWorkerTransport` 抽象、独立子进程运行时与防 TOCTOU 导入

**目标**：搭建可纯 Node 单元测试的传输层抽象、一次性校验进程、防 TOCTOU 两阶段导入器、单 `utilityProcess` + 看门狗宿主，以及完整的冷却/滑动窗口限流状态机。

### 改动清单
1. **`electron.vite.config.ts`**：
   - 将 `main.build.rollupOptions.input` 扩展为双入口：`index: resolve('src/main/index.ts')` 与 `pluginWorker: resolve('src/main/plugins/workerEntry.ts')`，产出 `out/main/index.js` 与 `out/main/pluginWorker.js`（兼容 `asar: true`）。
2. **新建 `src/main/plugins/transport.ts`（解决 P1-8 纯 Node 单测可行性）**：
   - 定义 `PluginWorkerTransport` 接口（`postMessage`、`onMessage`、`onExit`、`kill`、`pid`）；
   - 实现 `ElectronUtilityProcessTransport`（封装 `utilityProcess.fork`，克隆并剔除 `HITHINK_FINANCE_API_KEY` 环境变量）；
   - 实现 `NodeChildProcessTransport`（封装 `child_process.fork`，供 `vitest` 在纯 Node 环境下真实运行 `workerEntry` 与看门狗 `kill()` 测试）。
3. **新建 `src/main/plugins/pluginImportService.ts`**：
   - `previewImportFile(filePath)`：只读一次原始字节（检查 `.js/.mjs/.cjs` 与 ≤ `2 MB`），计算 SHA-256、静态探测模块格式与元信息摘要，将 `{ buffer, sha256, detectedFormat, staticMeta, expiresAt }` 缓存在主进程内存并签发一次性 `previewToken`（**零代码执行**）；若同 `id` 已安装，同步查出 `existingVersion` 与 `inheritedSecretCount`。
   - `commitImport(previewToken, options)`：消费缓存字节并二次校验 SHA-256（绝不重读外部源路径），识别模块格式写入临时文件 `.mjs` 或 `.cjs`，拉起**一次性短生命周期校验子进程**执行 `validateModule` 并立即销毁该子进程；比对运行时导出 `id/version` 与静态预览（不符则拒绝或要求显式 `confirmMismatch: true`）；通过后原子落盘至 `userData/plugins/<id>.mjs/.cjs` 并更新 `installed_plugins`；失败自动清理临时文件实现宿主托管文件原子回滚。
   - `verifyInstalledHashes()` & `confirmReloadModified(pluginId)`：仅检查 `installed_plugins` 已登记记录，若磁盘 SHA-256 不一致标记为 `MODIFIED_PENDING_CONFIRM` 不自动加载；用户确认重新加载后才更新数据库 SHA-256 并重新加载。
   - `uninstallPlugin(pluginId, removeDataDir)`：同步卸载运行时、删除托管文件、`installed_plugins` 记录与 `pluginSecretStore` 密钥。
4. **新建 `src/main/plugins/pluginSignalGate.ts`**：
   - 规则键统一生成 `PLUGIN:<pluginId>:<symbol>:<signalKey>`；
   - 实现冷却（`cooldownMinutes`）、当日单次（`oncePerDay` + 仅按 `PLUGIN:` 前缀水合）、滑动 60 秒窗口（≤ `5` 条）与每日 `100` 条硬限流（支持重启后由 `database.getPluginDailyAlertCounts` 水合初始计数）；
   - 严格保证被限流拦截的信号**不写入**冷却/当日单次锁定集合、**不返回** `chartMarker`。
5. **新建 `src/main/plugins/workerEntry.ts`（同时适配 `process.parentPort` 与 `process.send`）**：
   - 支持一次性校验模式（`--validate-only`）与常驻运行时模式；
   - 维护分离的 `liveStore / liveState` 与独立 `replayStore / replayState`；
   - 为每个插件传入**深冻结的行情 DTO**，杜绝跨插件篡改；
   - `evaluateLiveFrame`：进入每个插件前先发送 `eval-enter { pluginId, seq }`，再用 `performance.now()` 精确测量该插件同步耗时；执行完毕返回每个插件的 `durationMs`、`error` 与原始输出；
   - `dispatchLiveAlert`：按插件维护并发池（`maxConcurrency: 3`、`maxQueue: 20` 溢出丢弃最旧并记日志、`timeoutMs: 10_000`）；
   - `onSchedule` 调度器：仅实盘启用，严格单飞（in-flight 时跳过下一轮）；
   - `runReplayDay`：独立回放运行时（`secrets = {}`）→ 对参与回放插件依次执行 `onInit(REPLAY)` → `onDayStart(REPLAY)` → `stepIndex = 0..240` 循环（**严格使用防前视截断 DTO**，逐帧同步调用 `evaluate`）→ 按 `repaintable` 规则压缩输出稀疏回放结果，绝不调用 `onAlert` / `onSchedule`；
   - `ctx.log` 收集最近 100 条日志并在转发前经 `redactSecretValues` 脱敏。
6. **新建 `src/main/plugins/pluginHost.ts`（主进程协调器）**：
   - 按需懒启动常驻子进程（无已启用插件且无回放插件请求时不启动）；
   - 维护单插件连续故障计数（> `150ms` 或抛错累加，成功 1 次清零，连续 `3` 次置 `FAULTED`）；
   - 维护实盘整帧看门狗（`500ms`）与回放批量看门狗（`5000ms`）：超时即 kill 子进程、将最后 `eval-enter` 上报的插件标为 `FAULTED` 并自动重启子进程跳过它（不计入意外崩溃重启配额）；意外崩溃最多有界退避重启 `3` 次；
   - 负责在实盘首次见到有效 `tradeDate`（含盘中启动首帧）与跨交易日时触发 `onDayStart`。

### 单元测试与验收
- 新建 `tests/main/pluginSignalGate.test.ts`：覆盖 `PLUGIN:<pluginId>:<symbol>:<signalKey>` 去重、滑动 60 秒 5 条、每日 100 条重启恢复、被限流信号不锁冷却/不落 `chartMarker`。
- 新建 `tests/main/pluginImportService.test.ts`：覆盖预览零执行、TOCTOU 源文件篡改防护（落盘仍为预览字节）、静态/运行时元信息不符拦截、一次性校验进程隔离、本地修改 SHA 变更暂停加载、同 ID 更新返回继承密钥数。
- 新建 `tests/main/pluginHost.test.ts`（通过 `NodeChildProcessTransport` 跑真实子进程）：覆盖 ESM `.mjs` & CJS `.cjs` 加载、读写 `ctx.dataDir`、深冻结防插件间篡改、慢执行 3 次熔断且成功 1 次清零、**真实 `while(true)` 死循环触发看门狗 kill 重启并精准归因摘除（不消耗崩溃配额）**、`onAlert` 并发/队列/超时、`onSchedule` 单飞、`env` 不含 `HITHINK_FINANCE_API_KEY`、日志密钥脱敏。

---

## Step 3：实盘非阻塞接入、独立增量 IPC 通道与图表 / HUD 渲染

**目标**：在不阻塞实盘 3 秒推送与内置告警的前提下，将插件输出接入多态告警通道、ECharts 分时双图、事件流与 HUD。

### 改动清单
1. **主进程非阻塞调度与独立 IPC 通道**：
   - `src/main/scheduler/pollingScheduler.ts`：
     - `DashboardStateBuilder.buildDashboardState()` 维持 100% 同步，标准 `MarketDashboardState` 与内置告警立即推送派发（0ms 额外延迟）；
     - 分钟闭合/补齐/切日时异步 `pluginHost.syncBars(...)`；每 3 秒快照帧以单飞合并模式后台调用 `pluginHost.evaluateLiveFrame(...)`；
     - 结果到达后：通过守卫（全局 `alertsEnabled`、`!stale`、自选股 `watchlist.alertEnabled`、受管指数 `indexThresholds[sym]?.enabled !== false`、`MARKET_TOTAL` 全局开关、连续竞价或 `allowAuctionSignals`）与 `PluginSignalGate` 派发 `PLUGIN_SIGNAL`；
     - 新增独立 IPC 广播：
       - `PLUGIN_OVERLAYS_UPDATED`：**仅向详情浮层窗口发送**（不发 HUD）；
       - `PLUGIN_BADGES_UPDATED`：向详情浮层与 HUD 发送轻量胶囊映射（附 `asOfTimestampMs` 与 `stale`）；
       - 超时/重启期间推送 `stale: true` 保留上一帧叠加层。
   - `src/main/alerts/alertDispatcher.ts`：
     - `buildAlertNotification` 适配 `PLUGIN_SIGNAL` 与 `minuteIndex === -1`（`'09:25'`）；
     - `dispatch()` 完成后异步调用 `pluginHost.notifyLiveAlert(payload)`，驱动实盘 `subscribeAlerts !== 'none'` 插件的 `onAlert`。
   - `src/main/shellController.ts` & `src/main/index.ts`：装配全部插件服务，窗口打开详情浮层时补发最新缓存的 `PLUGIN_OVERLAYS_UPDATED`，退出与卸载清理时调用 `pluginHost.dispose()`。
2. **渲染进程图表、事件流、提示音与 HUD 适配**：
   - `src/shared/chartData.ts`：
     - `EnergyChartDataset` 新增 `pluginLines`（跨插件总上限 `12` 条，命名空间 `plugin:<pluginId>:<lineId>`）、`pluginPriceLines`、`pluginMarkers`（自动合并当日 `PLUGIN_SIGNAL` 带 `chartMarker` 的持久化事件与实时 `overlays.markers`；兼容 `minuteIndex === -1 → slotIndex = 0`；`MARKET_TOTAL` 价格轴锚定上证点位，无上证点位时安全跳过）；
     - 下图急放/急缩边际量比散点继续严格仅渲染 `VOLUME_SLOPE`。
   - `src/renderer/src/detail/chartOption.ts`：
     - 增量渲染插件折线、水平 `markLine` 与买卖点标注；Tooltip 强制标注 `[插件名]` 并对全部文本调用 `escapeHtml`。
   - `src/renderer/src/detail/AlertsPanel.tsx`：
     - `AlertTypeFilter` 新增 `'PLUGIN'` 筛选器；渲染插件标签与来源名；兼容 `minuteIndex === -1` 展示 `'09:25'`。
   - `src/renderer/src/detail/DetailView.tsx`、`src/renderer/src/hud/HudView.tsx`、`src/renderer/src/audio/alertSound.ts`：
     - 详情页与 HUD 监听独立增量通道渲染插件胶囊（跨插件单标的 HUD 总上限 `3` 个）与陈旧提示；
     - HUD 呼吸高亮与 `alertSound.ts` 适配 `PLUGIN_SIGNAL`。

### 单元测试与验收
- 扩展 `tests/main/pollingScheduler.test.ts`：断言插件慢执行/超时期间，标准 `MarketDashboardState` 与内置告警零延迟立即推送，且 `PLUGIN_OVERLAYS_UPDATED` 不发往 HUD。
- 扩展 `tests/main/alertDispatcher.test.ts`、`tests/shared/chartData.test.ts`、`tests/renderer/chartOption.test.ts`、`tests/renderer/alertsPanel.test.ts`：覆盖 `PLUGIN_SIGNAL`、`minuteIndex = -1` 竞价信号、受管指数/`MARKET_TOTAL` 守卫、跨插件 12 线 / 3 胶囊上限、ECharts 命名空间防撞名与 Tooltip XSS 转义。

---

## Step 4：独立复盘回放全入口异步化、防前视与稀疏存储联调

**目标**：彻底完成 `InteractiveReplayController` 异步化改造与竞态防护，打通 241 帧防前视近似回测与稀疏存储。

### 改动清单
1. **`src/main/replay/replayController.ts`（完整异步化与 `computeGeneration` 竞态保护）**：
   - 引入单调递增 `private computeGeneration = 0` 与异步串行队列，全量改造所有涉及 `recomputeFrames` / `flushPendingRefresh` 的入口：
     - 异步 IPC 入口：`loadDate()`、`play()`（空缓存触发 `loadDate`）、`pause()`（`flushPendingRefresh`）、`restart()`（空缓存 + `flushPendingRefresh`）、`seek()`（`flushPendingRefresh`）、`step()`（`flushPendingRefresh`）、`updateParams()`、`resetParams()`、`markAppliedToLive()`、新增 `updateReplayPlugins(patch)`；
     - 后台通知入口：`syncLiveMonitorConfig()`、`syncWatchlistChanged()`、`notifyRecordedDataUpdated()` 触发异步重算后通过 `onStateUpdate` 推送最新状态（过期 `computeGeneration` 自动丢弃）；
     - `getState()`：立即返回当前快照；若存在 `pendingRefresh` 且未在播放中，异步触发后台重算并在完成后经 `onStateUpdate` 推送，不阻塞同步读取。
   - 单次批量 RPC 调用 `pluginHost.runReplayDay({ generation, tradeDate, dayData, steps, enabledPluginIds, configOverrides })`：
     - 校验返回 `generation === this.computeGeneration`，过期响应静默丢弃；
     - 降级路径：若插件子进程不可用或 RPC 失败，保留基础 241 帧回放结果照常可用，仅在 `replayPlugins.error` 展示清晰错误；
     - 将稀疏叠加结果按 `stepIndex` 截断/索引合并到回放视图（非重绘曲线按 `slot <= stepIndex` 截断，重绘曲线与标记按变化帧读取）；将回放插件信号转为带 `[回放]` 前缀的内存 `AlertDispatchPayload` 合并进累计告警与分标的计数。
   - `applyReplayParamsToLive()` 同步支持将试调满意的插件非敏感参数写回实盘并热通知实盘插件。
2. **IPC 与 Preload（`src/shared/ipc.ts`、`src/main/ipc/replayIpc.ts`、`src/preload/index.ts`）**：
   - 更新全部 `replay:*` handler `await` 异步控制器方法，新增 `REPLAY_UPDATE_PLUGINS`。
3. **`src/renderer/src/detail/ReplayConsolePanel.tsx`**：
   - 新增可折叠「插件回放」面板：勾选 `supportsReplay !== false` 的插件、展示分钟级近似回测提示、展示各插件当日触发数/耗时/报错，支持临时修改非敏感参数即时重算并联动「应用到实盘」。

### 单元测试与验收
- 扩展 `tests/main/replayController.test.ts`：
  - **防前视探针单测**：注入探针插件校验 `0..240` 每一帧 `todaySeries`、`quote.high/low` 与 `calcVwapSeries` 均绝不可见未来数据；
  - 校验回放调用 `onInit(REPLAY, secrets={})` → `onDayStart(REPLAY)` → 241× 同步 `evaluate`，断言 `onAlert` / `onSchedule` 调用 0 次、实盘 `alert_events` 零写入；
  - 校验稀疏曲线截断与任意 `Seek` 确定性一致；
  - 校验并发调用 `loadDate` / `updateParams` / `seek` 时 `computeGeneration` 正确丢弃旧响应；
  - 校验插件 worker 故障时基础 241 帧回放降级正常运行。

---

## Step 5：设置页「插件扩展」管理 UI、示例插件与打包 E2E 冒烟

**目标**：交付安全直观的插件管理界面与两份官方示范单 JS 插件，跑通全量门禁与打包产物 E2E 冒烟验证。

### 改动清单
1. **插件管理 IPC 与 Preload（`src/main/ipc/pluginIpc.ts`、`src/main/ipc/index.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`）**：
   - 注册：`PLUGIN_GET_ALL`、`PLUGIN_PICK_AND_PREVIEW`、`PLUGIN_COMMIT_IMPORT`、`PLUGIN_SET_ENABLED`、`PLUGIN_SET_REPLAY_ENABLED`、`PLUGIN_SAVE_CONFIG`、`PLUGIN_SAVE_SECRET`、`PLUGIN_CLEAR_SECRET`、`PLUGIN_RELOAD`、`PLUGIN_RESTART_WORKER`、`PLUGIN_UNINSTALL`、`PLUGIN_GET_LOGS`、`PLUGIN_OPEN_DIR`、`PLUGIN_STATE_UPDATED`、`PLUGIN_OVERLAYS_UPDATED`、`PLUGIN_BADGES_UPDATED`。
2. **设置页新增「插件扩展」子页**：
   - 更新 `src/renderer/src/detail/settings/settingsNavigation.ts`：扩展 `SettingsSubPage` 加入 `'plugins'`，联动草稿指示点与故障提示。
   - 新建 `src/renderer/src/detail/settings/PluginsSection.tsx`、`PluginImportModal.tsx`、`PluginConfigForm.tsx`：
     - 导入确认弹窗：展示威胁模型风险声明、静态预览摘要、SHA-256、同 ID 覆盖时的「继承 N 个已保存密钥」提示与完整源码预览；
     - 本地修改待确认提示条（`MODIFIED_PENDING_CONFIRM`）：需用户点击「确认重新加载」；
     - 动态配置表单：自动渲染 `global` 与按「自选股 + 受管指数」展开的 `perSymbol` 参数；`secret` 密码框保存/切页/关闭立即清空；
     - 运维区：展示运行状态、单帧平均耗时、今日触发数、已脱敏日志抽屉、「重新加载」与「重启插件进程（释放 ESM 缓存）」按钮，及 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md) 外链。
3. **示范插件与正式文档同步**：
   - 新建 `examples/plugins/vwap-t-trade.js` 与 `examples/plugins/feishu-webhook-forwarder.js`（与 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md) 源码 100% 同步）；
   - 所有代码落地验收后，同步更新 `docs/ARCHITECTURE.md`、`docs/USER_GUIDE.md` 及 `docs/specs/README.md`（状态更新为「已实现」）。

### 全量验证门禁
- `npm run typecheck`：主进程（含 `pluginWorker`）与渲染进程 0 错误。
- `npm run test`：原有全套单测 + 新增插件系统单测 100% 通过。
- `npm run verify:replay`：既有离线回放回归基线零回归。
- `npm run build` & `npm run package:win`（及 macOS 验证）：在 `asar: true` 真实打包产物上完成 E2E 冒烟测试（两阶段导入单 `.js` 插件 → 实盘叠加与通知 → 复盘 241 帧回放 → 重启进程释放缓存 → 全量卸载清理）。
