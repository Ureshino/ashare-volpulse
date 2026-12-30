# 项目全量审查与缺陷核验报告（ashare-volpulse）

- **审查日期**：2026-12-10
- **基线版本 / 提交**：`v0.2.1`（`6c72f7a`）
- **审查范围**：`src/core/`、`src/shared/`、`src/main/`、`src/preload/`、`src/renderer/`、`scripts/`、`tests/`、打包与 CI/Release 工作流
- **对应修复 Spec**：[`docs/specs/audit-bugfixes-and-hardening.md`](specs/audit-bugfixes-and-hardening.md)

---

## 1. 核心结论与基线门禁核验

项目整体架构清晰、领域边界扎实，现行自动化质量门禁全量通过：

- **TypeScript 严格类型检查**（`npm run typecheck`）：`tsconfig.node.json` 与 `tsconfig.web.json` 均 **0 错误**。
- **单元测试**（`npm run test`）：**38 个测试文件 / 215 条用例 100% 通过**。
- **生产构建**（`npm run build`）：`out/main`、`out/preload`、`out/renderer` 均正常产出。

经全仓逐文件源码走查及与 [`docs/PLAN.md`](PLAN.md)、[`docs/DATA_SOURCES.md`](DATA_SOURCES.md)、同花顺 Fuyao REST 官方契约交叉核对，共识别 **10 项真实 Bug 与缺陷**（**P1 高危 3 项、P2 中危 4 项、P3 低危 3 项**）。

---

## 2. 领域硬不变量与安全红线核验表

| 核验维度 | 结论 | 核验说明 |
| --- | :---: | --- |
| 沪深两市总成交额防重复累加 | 通过 | 严格固定 `000001.SH + 399106.SZ`（不含北证，不叠加双创/宽基），单边缺失或时间未对齐时显式标记 `degraded` 且 `cumTurnover = null` |
| 午休折叠与冷启动告警抑制 | 通过 | `11:30–13:00` 完全折叠（丢弃腾讯 `1300` 重复点与 `>1500` 盘后固定价格交易），`09:30–09:34`（`minuteIndex < 5`）严格抑制斜率告警 |
| `399006.SZ` 跨源口径防跳变 | 通过 | `src/shared/seriesGuards.ts` 严格区分 `tx_sina` 与 `em_hithink` 两组统计口径，拒绝跨口径混除制造 `+1.13%` 假放量 |
| 同花顺 API Key 安全与脱敏卫生 | 通过 | 遵循 `safeStorage → HITHINK_FINANCE_API_KEY → credentials.env` 读取优先级，仅经 `X-api-key` Header 传输，IPC 与异常文本均做脱敏，无明文入库或打日志 |
| Electron 进程隔离与渲染安全 | 通过 | `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；外链严格限制 `https://`；Release Notes 纯 React 安全渲染，无 `dangerouslySetInnerHTML` |
| 零 MSVC 编译约束 | 通过 | 全程使用内置 `node:sqlite` (`DatabaseSync`) 与系统内置归档能力，无任何 `node-gyp` C++ 原生编译依赖 |

---

## 3. 发现的 Bug 与缺陷清单

### 3.1 P1 高危功能与可靠性 Bug

#### [P1-1] 全局告警总开关（`alertsEnabled = false`）对全部自选股完全失效（实盘 + 复盘回放双端）
- **涉及源码**：
  - `src/core/alertEngine.ts`（`resolveAlertConfig`、`AlertEngine.evaluate`）
  - `src/main/scheduler/pollingScheduler.ts`（`parseWatchlistOverride`、`buildDashboardState`）
  - `src/main/replay/dayReplayEngine.ts`（`parseWatchlistOverride`、`stepNext`）
- **触发条件与根因**：
  - 自选股添加时默认 `alertEnabled: true`。
  - `PollingScheduler` 与 `DayReplayEngine` 在评估自选股时均无条件传入 `symbolOverride = { enabled: item.alertEnabled }`。
  - `resolveAlertConfig(this.globalConfig, input.symbolOverride)` 采用对象浅合并 `{ ...DEFAULT_ALERT_CONFIG, ...globalConfig, ...symbolOverride }`，导致单股的 `enabled: true` 直接覆盖全局 `this.globalConfig.enabled: false`。
- **实际影响**：用户在「设置」页取消勾选「启用全局告警」（或在「复盘回放 → 参数调优」中取消勾选「开启急缩放推演」）后，仅大盘与指数停止告警，**所有开启单股提醒的自选股仍照常触发写库、Windows 原生通知、HUD 呼吸高亮与提示音（回放控制台也继续生成回放告警与散点）**。
- **修复建议**：将全局 `this.globalConfig.enabled` 作为独立前置总闸门，全局关闭时无论单股开关如何一律返回 `DISABLED`。

#### [P1-2] 快照源故障转移链在末端死锁长达 5 分钟（网络闪断或运行时清除 Key 后无法及时恢复）
- **涉及源码**：
  - `src/main/scheduler/pollingScheduler.ts`（`selectNextFallbackProvider`、`handlePollFailure`、`maybeProbePrimaryRecovery`）
  - `src/main/index.ts`（`IPC_CHANNELS.SECRET_CLEAR_KEY`）
- **触发条件与根因**：
  - `selectNextFallbackProvider` 为单向无环链 `tencent → sina → (hithink) → null`，且切源时重置 `this.lastPrimaryProbeAt = nowMs`。
  - 当短暂断网使主备源依次失败切入末端源（配置了 Key 时为 `hithink`，未配置 Key 时为 `sina`）后：若网络恢复但 `hithink` Key 已失效/限流 `4001`（或用户在设置页点击「清除已存 Key」），或企业网络屏蔽 `sina` 而 `tencent` 已恢复，`selectNextFallbackProvider` 恒返回 `null`，且主动恢复探测被 `PRIMARY_RECOVERY_PROBE_INTERVAL_MS`（**5 分钟**）冷却锁死。
- **实际影响**：网络瞬断恢复后或清除无效同花顺 Key 后，盘中实时行情可能长达 5 分钟无法恢复更新。
- **修复建议**：末端源连续失败达阈值或同花顺凭据不可用时支持回切/即时探测公开源；清除 Key 后若当前快照源为 `hithink` 且已无有效凭据，立即切回主公开源并触发刷新。

#### [P1-3] 盘中跨缺口/中途启动落盘与分时解析把多分钟累计额伪造进单根 1m 增量柱 `barTurnover`
- **涉及源码**：
  - `src/main/scheduler/pollingScheduler.ts`（`persistClosedPendingBar`）
  - `src/main/providers/tencentProvider.ts`（`parseTencentIntradayResponse`）
  - `src/main/providers/eastmoneyProvider.ts`（`parseEastmoneyIntradayResponse`）
  - `src/shared/chartData.ts`（`buildBarIncrements`、`buildEnergyChartDataset`）
- **触发条件与根因**：
  1. `persistClosedPendingBar` 在紧邻上一分钟 `prevBar` 缺失时（如电脑休眠唤醒，或盘中 `10:35` 启动而分时补齐暂未成功），回退使用不相邻历史分钟做差，甚至在当日缓存为空时直接令 `barTurnover = pending.cumTurnover`，将开盘以来数十分钟的累计成交额写入单根 1 分钟的 `bar_turnover` 落盘。
  2. `parseTencentIntradayResponse` 计算 `entry.cumTurnover - prevBar.cumTurnover` 时未校验 `entry.minuteIndex === prevBar.minuteIndex + 1`，首根非 `0` 分钟时也直接拿累计额充当单分钟增量。
  3. `parseEastmoneyIntradayResponse` 在 `bars.sort(...)` 之前按原始数组顺序累加 `runningCumTurnover`，若上游乱序或中间缺分钟会导致累计额偏移。
  4. `chartData.ts` 对指数与个股未校验相邻连续性便直接采信 `b.barTurnover` 填入 `explicitBars`，绕过了 `buildBarIncrements` 的防缺口保护。
- **实际影响**：下图 1 分钟增量柱出现数十倍异常巨柱，压缩纵轴比例，导致全天其余正常分钟柱被压扁至不可见。
- **修复建议**：仅在分钟严格相邻（或 `minuteIndex === 0` 且存在集合竞价锚点）时计算确定性单分钟增量，缺口处保持未知/空值；东财分时先按分钟排序再计算累计前缀；图表构建层对全部标的统一执行相邻性校验。

---

### 3.2 P2 中危边界、兼容与安全缺陷

#### [P2-4] 原生系统通知 `Notification` 实例未保持强引用，V8 GC 后点击通知无法跳转详情浮层
- **涉及源码**：`src/main/alerts/alertDispatcher.ts`（`sendElectronNotification`）
- **触发条件与根因**：`const n = new Notification(...)` 为函数局部变量，未保存在长生命周期集合中。V8 垃圾回收执行后底层通知对象的 `click` 回调被一并回收。
- **实际影响**：告警弹出数秒后或在系统通知中心点击历史通知时，无法触发打开详情浮层并定位对应标的。
- **修复建议**：在 `AlertDispatcher` 内维护活跃通知引用集合，在 `click` / `close` / `failed`（含超时兜底）时释放引用。

#### [P2-5] 同花顺紧急兜底快照混入场内 ETF/LOF 触发端点类型错误，且搜索未过滤外币 B 股/债券与 `asset_type`
- **涉及源码**：
  - `src/main/providers/hithinkProvider.ts`（`fetchBatchSnapshots`、`searchTickers`、`parseHithinkSearchResults`）
  - `src/main/providers/eastmoneyProvider.ts`（`parseEastmoneySearchResponse`）
- **触发条件与根因**：
  1. `HithinkProvider.fetchBatchSnapshots` 仅按 `isIndexThscode` 区分指数与非指数，将自选中的场内 ETF/LOF（如 `510300.SH`、`159915.SZ`）一并送入 `/api/a-share/prices/snapshot`。按同花顺 Fuyao 官方契约，场内基金快照必须单标调用 `GET /api/fund/market/snapshot?thscode=...`（字段为 `open_price`/`prev_price`），混入 A 股端点会返回 `code=3004` 抛错并拖垮同批次所有正常 A 股个股快照。
  2. 同花顺搜索请求未附加 `asset_type=a-share,a-share-index,fund-etf,fund-lof`，`limit=10` 易被场外基金 `.OF`/期权/期货挤占；且同花顺与东财搜索解析未剔除美元/港元计价的沪深 B 股（`900xxx.SH` / `200xxx.SZ`）及债券/逆回购代码。
- **实际影响**：含 ETF 自选股的用户在极端切入同花顺兜底时整批个股快照失败；用户可能搜出并误添加外币 B 股或债券导致金额口径错误。
- **修复建议**：同花顺快照将场内基金拆分为 `/api/fund/market/snapshot` 单标容错查询并兼容字段映射；搜索请求限定支持的 `asset_type` 且统一排除 B 股、债券等非人民币 A 股/场内基金标的。

#### [P2-6] 自动更新跨重启恢复 `ready` 态与执行 `applyInstall` 前缺少二次 SHA-256 完整性复验（TOCTOU）
- **涉及源码**：
  - `src/main/updater/resumableDownloader.ts`（`inspectCachedDownload`）
  - `src/main/updater/updateService.ts`（`checkForUpdates`、`applyInstall`）
- **触发条件与根因**：安装包下载完成后若跨应用重启，`inspectCachedDownload` 仅检查 `download-state.json` 的 `verified === true` 与文件字节大小即置为 `ready`，后续 `applyInstall()` 解压覆盖（Windows）或打开 `.dmg`（macOS）前未重新计算文件 SHA-256 并比对校验清单。
- **实际影响**：缓存文件在磁盘驻留期间若发生损坏、外部修改或远端同版本资产重传，将绕过完整性校验直接进入安装流程。
- **修复建议**：在 `applyInstall()` 真正执行解压或打开安装包前，强制核对目标版本 `expectedSha256` 并重算本地文件 SHA-256，校验失败时立即删除损坏缓存并报错。

#### [P2-7] `PollingScheduler` 解析 `watchlist.custom_thresholds_json` 未做类型与范围清洗
- **涉及源码**：`src/main/scheduler/pollingScheduler.ts`（`parseWatchlistOverride`）
- **触发条件与根因**：`PollingScheduler` 直接展开 `JSON.parse` 对象而未复用 `sanitizeWatchlistThresholds`（与 `DayReplayEngine` 的白名单过滤不一致）。`resolveAlertConfig` 仅忽略 `undefined`，若历史 JSON 含 `null`（如 `surgeSlopeThreshold: null`，JS 中 `slope >= null` 等价于 `slope >= 0`）、字符串或越界 `slopeWindow`，会污染实盘告警判定。
- **修复建议**：实盘调度器与回放引擎统一复用同一套阈值清洗逻辑，忽略非法字段与越界值。

---

### 3.3 P3 低危交互一致性与工程配置问题

#### [P3-8] `package.json` 版本号停留在 `0.1.0`，与已发布的 `CHANGELOG.md`（`0.2.1`）脱节
- **涉及源码**：`package.json`、`CHANGELOG.md`、`scripts/package-app.mjs`
- **实际影响**：本地开发态（`npm run dev` / `preview`）下 `app.getVersion()` 返回 `0.1.0`，导致启动静默更新检查长期误报存在新版本 `v0.2.1`；从不含 `.git` 标签的源码压缩包打包时也会回退产出 `0.1.0` 版本号。
- **修复建议**：同步更新 `package.json`（及 `package-lock.json`）版本至最新已发布版本，并在后续发版流程中保持同步。

#### [P3-9] 分时双图 `15:00` 收盘槽位 Tooltip / 准星显示 `14:59`，且隐藏折线独显散点时 Tooltip 槽位错位
- **涉及源码**：`src/shared/chartData.ts`、`src/renderer/src/detail/chartOption.ts`
- **实际影响**：
  1. 槽位 `240`（`minuteIndex = 239`）在 X 轴刻度与回放控制台均显示 `15:00`，但 `xLabels[240]` 为 `14:59`，悬停收盘点时十字准星与 Tooltip 标题显示 `14:59`，前后矛盾。
  2. `tooltip.formatter` 直接取 `list[0].dataIndex` 作为槽位号，当用户在图例中隐藏折线与柱状图、仅剩稀疏的异动散点系列时，`dataIndex` 变为散点序号而非时间槽位，导致 Tooltip 错位展示 `09:25` 数据。
- **修复建议**：统一收盘槽位在 X 轴、准星与 Tooltip 中的 `15:00` 标注，并兼容从稀疏散点数据项或类目轴安全解析时间槽位。

#### [P3-10] `vitest.config.mts` 缺少 `@renderer` 路径别名映射
- **涉及源码**：`vitest.config.mts`、`tsconfig.web.json`、`electron.vite.config.ts`
- **实际影响**：`tsconfig.web.json` 与 `electron.vite.config.ts` 均声明了 `@renderer` 别名，唯独 `vitest.config.mts` 未配置；后续一旦使用 `@renderer/...` 导入，会出现类型检查与构建通过但单测运行报错的不一致。
- **修复建议**：在 `vitest.config.mts` 的 `resolve.alias` 中补齐 `@renderer` 映射。
