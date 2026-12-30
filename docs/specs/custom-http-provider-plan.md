# 自定义 HTTP 数据源（Custom HTTP Provider）分阶段实施计划

> **关联文档**：
> - 对外协议契约：[`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md)
> - 应用功能规格：[`docs/specs/custom-http-provider.md`](custom-http-provider.md)
> - 所在分支：`feat/custom-http-provider`
>
> 本文档将 [`custom-http-provider.md`](custom-http-provider.md) 拆解为 5 个可独立验证、按逻辑节点本地提交的实施阶段，确保每一步均可静态类型检查与单测闭环。**本阶段仅完成设计落盘，待评审确认后按阶段顺序实施。**

---

## 阶段总览

| 阶段 | 主题 | 核心产出 | 依赖 |
| :---: | --- | --- | :---: |
| **Step 1** | 共享类型、常量与纯领域口径扩展 | `ProviderId` / `CalendarSource` / `CustomHttpProviderConfig` 类型、创业板 `custom` 口径组纯函数 | — |
| **Step 2** | 配置持久化、Token 加密存储与卸载清理 | `CustomProviderSettingsStore`、`CustomProviderTokenStore`（`safeStorage`）及卸载清理纳入 | Step 1 |
| **Step 3** | `CustomHttpProvider` 适配器实现 | 严格符合 v1 协议的 `health / snapshots / intraday / calendar / search` 实现与 Schema 边界校验 | Step 1、2 |
| **Step 4** | 调度器按能力接入、日历优先级与热切换 | `PollingScheduler`、`SnapshotFailoverManager`、`IntradayBackfillService`、`TradingCalendarService` 改造与 IPC/Preload 接线 | Step 2、3 |
| **Step 5** | 设置页 UI、状态栏展示与端到端回归 | 「数据与系统」子页自定义数据源卡片、连接测试、草稿保留、HUD/详情状态条文案与全量门禁验证 | Step 4 |

---

## Step 1：共享类型、常量与纯领域口径扩展

**目标**：在不触碰任何网络或 UI 代码的前提下，打通前后端共享契约与 `src/core/` 纯领域口径定义。

### 改动清单
1. **`src/core/baselineEngine.ts`（及 `src/core/index.ts` 导出）**：
   - 将 `CybScopeGroup` 扩展为 `'tx_sina' | 'em_hithink' | 'custom'`。
   - 更新 `resolveCybScopeGroup(source, customGroup?)`：当 `source === 'custom'` 时默认返回 `'custom'`（支持按配置覆写为 `'tx_sina'` 或 `'em_hithink'`），保持对既有 `'tencent' | 'sina' | 'eastmoney' | 'hithink'` 100% 兼容。
2. **`src/shared/types.ts`**：
   - `ProviderId` 扩展为 `'tencent' | 'sina' | 'eastmoney' | 'hithink' | 'custom'`。
   - `CalendarSource` 扩展为 `'sqlite_cache' | 'custom' | 'hithink' | 'inferred_degraded'`。
   - 新增自定义数据源相关共享类型：
     - `CustomProviderCapabilities`: `{ snapshots: boolean; intraday: boolean; calendar: boolean; search: boolean }`
     - `CustomHttpProviderConfig`: `{ enabled: boolean; displayName: string; baseUrl: string; timeoutMs: number; capabilities: CustomProviderCapabilities; cybScopeGroup: CybScopeGroup }`
     - `CustomProviderTokenStatus`: `{ configured: boolean; encryptionAvailable: boolean }`
     - `CustomProviderTestInput`: `{ baseUrl: string; timeoutMs?: number; token?: string | null; useStoredToken?: boolean }`
     - `CustomProviderHealthDetail`: 继承/扩展 `ProviderHealthStatus`，增加 `protocolVersion: string | null`、`serverName: string | null`、`capabilities: CustomProviderCapabilities | null`、`cybScopeGroup: CybScopeGroup | null`。
   - `MarketDashboardState`（或 `CollectorStatus`）补充可选 `activeSnapshotProviderLabel?: string`（或由前端结合配置 `displayName` 渲染，避免破坏既有结构）。
3. **`src/shared/constants.ts`**：
   - 新增设置键 `SETTING_CUSTOM_HTTP_PROVIDER = 'custom_http_provider_config'`、加密令牌文件名 `ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME = 'custom-provider-token.enc'`、协议文档链接常量与默认超时常量（`DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS = 5000`、`MIN = 1000`、`MAX = 30000`、`MAX_DISPLAY_NAME_LENGTH = 24`）。
4. **`src/shared/seriesGuards.ts`**：
   - 透传 `customCybScopeGroup` 参数给 `resolveCybScopeGroup`，确保 `399006.SZ` 在实盘、复盘与回放中均能正确识别 `'custom'` 口径冲突。

### 单元测试与验收
- 新增/扩展 `tests/core/baselineEngine.test.ts` 与 `tests/shared/seriesGuards.test.ts`：
  - 验证 `custom` 独立口径组与 `tx_sina`、`em_hithink` 均触发跨口径冲突拦截；
  - 验证 `custom` 显式配置为 `tx_sina` 时可与腾讯/新浪历史基线兼容；
  - 验证 `npm run typecheck` 与 `npm run test` 全绿。

---

## Step 2：配置持久化、Token 加密存储与卸载清理

**目标**：建立自定义数据源配置的规范化持久化与 Bearer Token 的 `safeStorage` 加密存储，并纳入安全脱敏与卸载清理闭环。

### 改动清单
1. **新建 `src/main/storage/customProviderSettingsStore.ts`**：
   - 实现 `DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG`（`enabled: false`、`displayName: '自定义源'`、`baseUrl: ''`、`timeoutMs: 5000`、`capabilities: { snapshots: true, intraday: true, calendar: true, search: false }`、`cybScopeGroup: 'custom'`）。
   - 实现 `sanitizeCustomHttpProviderConfig(raw, base)`：
     - 校验 `baseUrl` 仅允许空串或合法 `http:` / `https:` URL（拒绝 `file:`、`javascript:` 等协议，自动剔除 URL 内嵌 `username:password` 或警告、去除末尾 `/`）；
     - 强制 `enabled = true` 时必须具备合法 `baseUrl` 且至少开启 1 项能力（否则保存校验直接返回明确错误提示，防止脏配置落库）；
     - 约束 `timeoutMs` 至 `[1000, 30000]`、`displayName` 截断至 24 字符。
   - 封装 `CustomProviderSettingsStore`（基于 SQLite `app_settings` 表 `load()` / `update()`）。
2. **新建 `src/main/storage/customProviderTokenStore.ts`**（或复用 `SafeStorageAdapter` 抽公共加密文件读写辅助函数）：
   - 将可选 Bearer Token 加密保存至 `path.join(userDataDir, ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME)`；
   - 提供 `initialize()`、`getToken()`、`setTokenAsync(token)`、`clearToken()`、`getStatusAsync()`；
   - 严格保证 `getStatusAsync()` 永不返回明文或片段。
3. **`src/main/shellController.ts`**：
   - 在 `MainRuntimeContainer` 注册 `customProviderSettingsStore`、`customProviderTokenStore`、`customHttpProvider`；
   - 扩展 `sanitizeErrorText(runtime, text)`：同时脱敏同花顺 API Key 与自定义数据源 Bearer Token。
4. **`src/main/cleanup/uninstallCleaner.ts`**：
   - 将 `ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME` 纳入卸载全量清理预览清单与实际删除步骤。

### 单元测试与验收
- 新建 `tests/main/customProviderStores.test.ts`：
  - 覆盖 URL 协议校验（拒绝非 `http/https`）、尾部斜杠规范化、边界超时钳位、无能力启用拦截；
  - 覆盖 `safeStorage` 同步/异步加密读写、清除、无加密能力报错与明文零泄露；
  - 补充 `uninstallCleaner` 测试验证自定义 Token 加密文件会被预览并彻底清理。

---

## Step 3：`CustomHttpProvider` 适配器实现

**目标**：严格按 [`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md) 实现高鲁棒、零副作用的 HTTP 适配器。

### 改动清单
1. **新建 `src/main/providers/customHttpProvider.ts`**（并从 `src/main/providers/index.ts` 导出）：
   - 实现 `MarketDataProvider` 接口 + `fetchTradingDays(startDate?, endDate?)` + `probeHealth(override?)`。
   - 内部读取最新动态配置（`getConfig()`）与加密 Token（`getToken()`），无需每次改配置都销毁重建多个引用对象。
   - **5 个端点实现与严格边界校验**：
     - `probeHealth()` / `healthCheck()`：调用 `GET /v1/health`，严格校验 `ok === true` 与 `protocolVersion === '1'`，解析 `capabilities`、`name`、`cybScopeGroup`。
     - `fetchBatchSnapshots(symbols, nameLookup?)`：超过 50 标的自动按每批 50 拆分；校验每条 `symbol` 格式、`price >= 0`、`prevClose >= 0`、`turnover >= 0`、`tradeDate`（`YYYY-MM-DD`）、`timestampMs`；按规范补算缺失的 `name / open / high / low / changeAmt / changePct / volumeShares`；整批有效数为 0（非空请求）时抛出可重试 `ProviderRequestError`。
     - `fetchIntradayMinutes(symbol, days)`：请求 `GET /v1/intraday?symbol=...&days=...`；校验并过滤 `minuteIndex`（严格整数 `0..239`）、去重排序、校验 `cumTurnover >= 0`；缺失 `minuteStr` 自动由 `minuteIndexToLabel` 生成，缺失 `barTurnover` 自动按 `auction` 与前一根 `cumTurnover` 差分推导；校验 `auction`（无效则置 `null`，绝不补 0）。
     - `fetchTradingDays(startDate?, endDate?)`：请求 `GET /v1/calendar`；兼容 `items: [{ date, isOpen }]` 与 `openDates: string[]` 两种规范响应；校验日期格式、去重升序；无有效开市日时抛出 `ProviderRequestError` 触发回退。
     - `searchTickers(keyword, limit?)`：请求 `GET /v1/search`；仅保留合法沪深 `SH/SZ` 且 `assetType in ('STOCK', 'INDEX', 'FUND')` 的条目，缺失 `ticker/exchange` 按 `symbol` 补全。
   - **错误与限流分类**：
     - `401 / 403` → `retryable: false, rateLimited: false`（提示检查认证令牌）
     - `429` → `retryable: true, rateLimited: true`
     - `5xx / timeout / network / invalid JSON` → `retryable: true, rateLimited: false`
     - 错误消息绝不包含 `Authorization` 头或 Token 内容。

### 单元测试与验收
- 新建 `tests/main/customHttpProvider.test.ts`（使用注入的 `FetchLike` 桩，零外网依赖）：
  - 覆盖 5 个端点的标准正常路径、缺省字段补算路径与分批拆分（>50 标的）；
  - 覆盖边界脏数据拒收（`NaN`、负成交额、`minuteIndex = 240` 或午休重复索引、非法日期、非沪深搜索结果、不兼容 `protocolVersion: "2"`）；
  - 覆盖 `401/403`、`429`、`500`、超时和断网错误分类，并断言错误消息不含明文 Token。

---

## Step 4：调度器按能力接入、日历优先级与热切换

**目标**：让自定义数据源按 4 项能力无缝融入现有调度体系，支持运行时热切换与故障转移，且未启用时 100% 保持原链路。

### 改动清单
1. **`src/main/scheduler/snapshotFailoverManager.ts`**：
   - 支持动态更新主备快照源（`updateProviders({ primarySnapshotProvider, secondarySnapshotProvider })`）：
     - 当启用自定义源且勾选 `snapshots`：`primary = customHttpProvider`、`secondary = tencentProvider`；
     - 否则：`primary = tencentProvider`、`secondary = sinaProvider`。
   - 切换配置时重置 `consecutiveFailures`、`activeSnapshotProvider = primary.id` 与恢复探测计时器，保证立即生效且不残留旧源退避状态。
2. **`src/main/scheduler/intradayBackfillService.ts`**：
   - 支持动态更新主备分时源（`updateProviders({ primaryIntradayProvider, secondaryIntradayProvider })`）与 `customCybScopeGroup`：
     - 当启用自定义源且勾选 `intraday`：`primary = customHttpProvider`、`secondary = tencentProvider`；
     - 否则：`primary = tencentProvider`、`secondary = eastmoneyProvider`。
   - 切换分时源时按需触发 `399006.SZ` 口径重检，防止新旧源基线混算。
3. **`src/main/scheduler/tradingCalendarService.ts`**：
   - 注入可选 `customCalendarProvider`（含 `isCalendarEnabled()` 与 `fetchTradingDays()`）。
   - 更新 `initializeCalendarForDate()` 优先级：
     1. SQLite 当日有效缓存（未要求强制重载时）；
     2. **`customCalendarProvider`（已启用且勾选 `calendar`）** → 落盘 SQLite，标记 `calendarSource = 'custom'`；
     3. `hithinkProvider`（已配置 Key）→ 落盘 SQLite，标记 `calendarSource = 'hithink'`；
     4. 旧缓存 / 公开分时 + 工作日探测推断 → `calendarSource = 'inferred_degraded'`。
   - 新增 `invalidateTodayCacheAndReload()`：在自定义源启用/变更 `calendar` 配置或更换 `baseUrl` 时清除当日缓存标记并触发强制重载。
4. **`src/main/scheduler/pollingScheduler.ts`**：
   - 注入 `customHttpProvider` 及其配置读取回调；
   - 更新 `searchTickers()`：若自定义源启用且勾选 `search`，优先尝试自定义搜索，异常时平滑回退到现有搜索链；
   - 新增 `applyCustomProviderConfig(config)` 热更新入口：原子化更新快照源、分时源、日历源与口径组，按需清理受影响的日历缓存并立即触发一次 `refreshNow()`。
5. **IPC 与 Preload 接线**：
   - `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/ipc/`（新增 `customProviderIpc.ts` 并在 `src/main/ipc/index.ts` 注册）：
     - `CUSTOM_PROVIDER_GET_CONFIG` / `CUSTOM_PROVIDER_SAVE_CONFIG`
     - `CUSTOM_PROVIDER_GET_TOKEN_STATUS` / `CUSTOM_PROVIDER_SAVE_TOKEN` / `CUSTOM_PROVIDER_CLEAR_TOKEN`
     - `CUSTOM_PROVIDER_TEST_CONNECTION`
   - `src/main/index.ts`：在 `initServices()` 初始化 Store 与 `CustomHttpProvider` 并装配到 `PollingScheduler`。

### 单元测试与验收
- 扩展 `tests/main/pollingScheduler.test.ts` 与新增 `tests/main/customProviderIntegration.test.ts`：
  - 验证默认未启用时与现有行为 100% 一致；
  - 验证启用 4 项能力时：快照/分时/日历/搜索全部优先命中自定义源；
  - 验证自定义源故障注入（超时/500/429）时：快照自动切腾讯、分时自动切腾讯、日历自动降级同花顺/推断、搜索自动回退内置源，且健康恢复后可自动切回；
  - 验证运行时热开启/热关闭自定义源无需重启即可生效，且变更日历配置后立刻重载交易日历。

---

## Step 5：设置页 UI、状态栏展示与全量验收

**目标**：在「设置 → 数据与系统」子页交付清晰易用的开源配置界面，同步完善状态栏文案，并跑通全量构建与测试门禁。

### 改动清单
1. **新建 `src/renderer/src/detail/settings/CustomProviderSection.tsx`**：
   - 布局风格严格对齐 `ApiKeySection.tsx` 与暗色 HUD 视觉规范（适配 `85%–150%` 界面缩放）：
     - 标题栏展示「自定义 HTTP 数据源」+ 当前状态徽章（`已启用` / `未启用`）+「查看协议文档」按钮（通过 `openExternalUrl` 打开协议文档说明）；
     - 表单区：启用开关、显示名称、Base URL 输入、请求超时（ms）、4 项能力复选框（`实时快照`、`1 分钟分时`、`交易日历`、`标的搜索`）、创业板指口径组下拉框；
     - 操作区：「连接测试」（支持测草稿配置，并展示服务端能力探测结果 + 提供「按探测结果同步勾选能力」快捷按钮）、「保存配置」；
     - 认证令牌独立区（可选 Bearer Token）：展示「已配置 / 未配置」、密码输入框、「保存令牌」「清除令牌」，保存或切换子页后立即清空明文。
2. **`src/renderer/src/detail/SettingsPanel.tsx` & `src/renderer/src/detail/settings/settingsNavigation.ts`**：
   - 将 `CustomProviderSection` 挂载至「数据与系统」子页；
   - 纳入子页未保存草稿保护与「数据与系统」导航项未保存提示点（普通表单草稿保留、Token 明文跨子页清空）。
3. **状态栏与文案格式化（`src/renderer/src/utils/format.ts`、`HudView.tsx`、`DetailView.tsx`）**：
   - 统一处理 `ProviderId === 'custom'` 的展示文案：优先展示用户配置的 `displayName`（缺省 `自定义源`）；
   - 处理 `CalendarSource === 'custom'` 的日历来源提示文案（如 `自定义源交易日历`）。
4. **文档同步**：
   - 在 `README.md` 与 `docs/DATA_SOURCES.md` 补充指向 [`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md) 的简要入口说明（不混入任何私有券商细节）。

### 单元测试与最终验收门禁
- 扩展渲染层设置页测试（`tests/renderer/settingsSubpages.test.tsx` 或新建 `customProviderSection.test.tsx`）：
  - 覆盖表单校验、连接测试结果渲染、按探测能力一键同步勾选、跨子页草稿保留及 Token 明文不跨页留存。
- 执行全量验证门禁：
  - `npm run typecheck`（0 错误）
  - `npm run test`（全部单测 100% 通过）
  - `npm run build`（Electron 主进程 + 预加载 + 渲染进程构建通过）
- 端到端手动核验：启动最小本地 HTTP Mock 服务，在设置页完成「连接测试 → 保存启用 → 观察 HUD 状态条切换与分时/日历刷新 → 停止 Mock 服务观察自动降级回腾讯 → 恢复 Mock 服务观察切回 → 关闭开关恢复默认源」。
