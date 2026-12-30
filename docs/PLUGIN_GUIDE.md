# 单文件 JS 插件使用与开发手册（v1）

通过 `ashare-volpulse` 插件系统，你可以用**单个 `.js` / `.mjs` / `.cjs` 文件**为 A 股能量看板扩展个性化的盘中分析策略、分时做T买卖点提醒、自定义分时指标叠加线、大盘/指数竞价动量监控，或实盘告警外发（如飞书/钉钉/企业微信 Webhook、本地日志、定时简报等），**无需 Fork 主仓库、无需配置打包环境**，直接分享单文件即可供其他用户导入使用。

- **单文件即插即用**：1 个文件包含元信息、配置表单定义与逻辑代码，默认零已装插件（未启用时不启动任何插件子进程）。
- **零 UI 代码自动生成配置表单**：在 `configSchema` 中声明 `global` 全局参数或 `perSymbol` 单标的覆写参数（覆盖自选股与受管指数），主程序自动渲染表单与系统加密密钥框。
- **同一份 `evaluate` 代码支持分钟级近似回测**：同步编写的 `evaluate(ctx)` 可在盘中实时评估，也可在「复盘回放控制台」对历史录制交易日一键回测并调参试跑。
- **物理隔离的独立子进程**：实盘常驻 `liveWorker` 与复盘按需 `--replay-worker` 物理隔离事件循环、看门狗与模块缓存，保留完整 Node.js 能力（`fetch`、`node:fs`、`node:path` 等），同时防止插件异常拖垮主界面。

> **状态与权威源说明**：当前文档状态为**已实现**。
> - 唯一权威 TypeScript 类型源：[`docs/plugin-sdk/volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts)（单 JS 插件可通过 JSDoc `@type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1}` 获得完整 IDE 补全）
> - 功能规格与实施记录：[`docs/specs/plugin-system.md`](specs/plugin-system.md) / [`docs/specs/plugin-system-plan.md`](specs/plugin-system-plan.md)
> - 官方开箱即用示例集：[`examples/plugins/`](../examples/plugins/README.md)（打包版位于安装目录 `resources/examples/plugins/`）

---

## 1. 终端用户使用手册（从导入到回放与维护）

即使不写代码，你也可以直接导入官方示例或可信社区插件使用：

### 1.1 两阶段安全导入（防 TOCTOU）
1. 打开 **详情浮层 → 设置 → 插件扩展**，点击右上角 **「+ 导入 .js 插件」**。
2. 选择 `.js` / `.mjs` / `.cjs` 文件（单文件上限 `2 MB`）。宿主先以**纯文本静态方式**读取并缓存文件字节（**零代码执行**），弹出导入确认窗展示：
   - 安全与信任须知（威胁模型告知）；
   - 静态预览的 `id` / 名称 / 版本 / 模块格式与 **SHA-256 指纹**；
   - 若覆盖同 ID 已装插件，会显式提示版本变化及 **「将继承 N 个已保存密钥」**；
   - 完整只读源码预览。
3. 审阅源码无误后点击 **「确认信任并安装」**，宿主才会拉起一次性校验进程验证缓存字节并原子落盘为 `<id>.mjs` 或 `<id>.cjs`。
   - 若插件通过动态表达式构造 `id` / `version` 导致静态预览与运行时导出不一致，宿主会拦截并展示实际运行时 ID、版本与真实继承密钥数，须显式二次确认后才可安装。

### 1.2 配置自定义参数与加密密钥
展开插件卡片中的 **「配置参数」**，宿主按插件声明自动呈现：
- **全局参数（`global`）**：数字、开关、文本、下拉选择，修改后点击 **「保存参数」** 立即热生效（未保存草稿切换子页会自动暂存并显示提示点）。
- **单标的覆写参数（`perSymbol`）**：点击 **「+ 添加覆写」**，可从**自选股**与**受管指数**中任选标的单独配置（如单只股票的持仓成本价、独立偏离阈值或单独停用开关），点击「移除」恢复默认。
- **加密密钥（`secret`）**：使用密码框独立保存（如飞书 Webhook URL、第三方 Token），经系统 `safeStorage`（Windows DPAPI / macOS Keychain）加密存入 `plugin-secrets.enc`，界面仅展示「已配置 / 未配置」状态，保存后、切页或按 `Esc` 隐藏详情窗时立即清空输入框明文。

### 1.3 启停、复盘回测与一键应用到实盘
- **实盘启用 / 复盘回放双开关**：每条插件支持独立控制是否参与盘中实盘与历史复盘；你可以**先关闭「实盘启用」、仅开启「复盘回放」**，在历史数据上充分验证后再开启实盘。
- **复盘回放试调**：切换到 **详情浮层 → 复盘回放**，展开 **「插件回放」** 折叠面板：
  - 勾选本次回放要参与的插件，查看各插件全天触发次数与单帧均耗；
  - 临时试调非敏感 `global` 参数以及当前选中标的的 `perSymbol` 参数（失焦或按 `Enter` 重算，不影响实盘配置）；
  - 试跑满意后点击 **「应用插件参数到实盘」** 一键写回并热生效。
- **查看脱敏日志**：点击插件卡片的 **「日志」** 按钮可查看最近 100 条日志（所有已配置密钥明文会自动脱敏为 `[REDACTED]`）。

### 1.4 本地编辑重载、重启进程与卸载清理
- **本地编辑确认规则**：点击 **「打开插件目录」** 可直接查看或编辑已安装托管文件（Windows：`%APPDATA%\ashare-volpulse\plugins\`；macOS：`~/Library/Application Support/ashare-volpulse/plugins/`）。宿主**不会**自动执行被外部修改的文件，而是将其标为 **「本地已修改（待确认）」** 并暂停加载；检查无误后点击 **「确认重新加载」** 才会通过校验并更新 SHA-256。
- **重启插件进程**：热重载 ESM 插件会在 V8 模块缓存中保留旧版实例；长期开发调试或触发异常崩溃上限后，点击 **「重启插件进程」** 可彻底释放模块缓存并清零崩溃计数。
- **卸载与全量清理**：点击插件卡片 **「卸载」** 会移除托管文件、数据库记录与对应加密密钥（默认保留 `plugin-data/<id>/` 私有数据目录以免误删历史日志）；在 **设置 → 数据与系统 → 卸载与全量清理** 执行「全量清理并退出…」时会一并彻底清空 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc`。

---

## 2. 威胁模型与运行边界（必读）

请开发者与使用者清楚理解以下现实边界：

1. **稳定性隔离，而非安全沙箱**：
   - 插件运行在独立的 Electron `utilityProcess` 中，保留当前操作系统用户的完整 Node.js 权限（`node:fs`、`fetch`、`node:child_process` 等）。
   - 这意味着恶意插件**理论上可以读取当前用户有权访问的本机文件**（包括本机凭据或以同用户身份调用系统 DPAPI/Keychain）。
   - 子进程隔离的目标是**防止插件崩溃、死循环或内存泄漏拖垮主看盘界面**，而不是阻止恶意代码窃密。请仅导入来自可信作者或已审阅完整源码的插件。
2. **宿主防误泄露卫生措施**：
   - 插件子进程不接触主进程内存中的 `AppDatabase`、`BrowserWindow` 或主程序解密后的 API Key，启动时也会从 `process.env` 剔除 `HITHINK_FINANCE_API_KEY`（卫生措施，不作为沙箱论据）。
   - 插件敏感凭据务必声明为 `type: 'secret'`：经 `safeStorage` 独立加密，仅在实盘异步/生命周期钩子的 `ctx.secrets` 中按需提供，**绝不传入 `evaluate(ctx)` 或 `REPLAY` 模式**，日志与错误信息自动单趟正则脱敏为 `[REDACTED]`。
3. **实盘与回放物理隔离 + 数据防篡改**：
   - 实盘运行在常驻 `liveWorker`，复盘回放运行在独立的按需 `--replay-worker` 子进程（独立 5000ms 看门狗与全新模块缓存），互不抢占事件循环，回放异常或超时绝不会熔断实盘插件。
   - 传给每个插件 `evaluate(ctx)` 的行情 DTO 均经过**深冻结**，防止插件间意外串改行情对象。
4. **零 DOM 入侵与只读行情**：
   - 不开放 DOM/React 修改权限；插件不能篡改两市总成交额聚合口径（`000001.SH + 399106.SZ`）或覆盖历史基线数据。

---

## 3. 插件导出结构与标识规范

完整 TypeScript 定义见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts) 中的 `VolpulsePluginV1`。核心元信息约束如下：

| 字段 | 必填 | 规范 |
| --- | :---: | --- |
| `apiVersion` | 是 | 固定为 `1` |
| `id` | 是 | 长度 `3..64`，正则 `^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$`（仅小写字母/数字/`.`/`_`/`-`，禁止连续点号、禁止以符号或点号开头/结尾）；禁止 Windows 保留设备名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9`，含首点前缀如 `con.v1`） |
| `name` | 是 | 显示名称（≤ `32` 字符） |
| `version` | 是 | 语义化版本（≤ `24` 字符，如 `"1.0.0"`） |
| `description` | 是 | 功能说明（≤ `240` 字符） |
| `author` | 否 | 作者标识（≤ `48` 字符） |
| `scope` | 否 | `Array<'market_total' \| 'indices' \| 'watchlist'>`，默认 `['watchlist']` |
| `supportsReplay` | 否 | 是否允许参与复盘回放（默认 `true`；纯实盘外发/定时类插件应设为 `false`） |
| `subscribeAlerts` | 否 | 实盘 `onAlert` 订阅范围：`'none'`（默认）\| `'self'`（仅本插件自身触发的 `PLUGIN_SIGNAL`）\| `'all'`（全系统实盘告警） |
| `allowAuctionSignals` | 否 | 是否允许在 `09:25` 集合竞价阶段（`OPEN_AUCTION` / `AUCTION_GAP` 且具备有效竞价锚点时）派发本插件信号（默认 `false`） |
| `scheduleIntervalSec` | 否 | 实盘 `onSchedule` 定时周期（秒，最小 `5`） |
| `configSchema` | 否 | 声明式配置表单（`global` 全局参数 + `perSymbol` 单标的覆写参数） |

**双模块格式支持**：同时支持标准 ESM（`export default { ... }`）与 CommonJS（`module.exports = { ... }`），导入时宿主自动探测语法并规范落盘为 `<id>.mjs` 或 `<id>.cjs`。

---

## 4. 声明式配置表单（`configSchema`）完整参考

插件声明 `configSchema` 后，宿主自动在设置页（全量字段）和复盘控制台（非敏感字段）生成对应控件，并在持久化与运行时自动执行类型清洗、边界裁剪与默认值填充：

```js
configSchema: {
  global: [ /* 全局字段数组，最多 32 项（global + perSymbol 各自独立计数） */ ],
  perSymbol: [ /* 单标的覆写字段数组，覆盖自选股与受管指数，禁止声明 type: 'secret' */ ],
}
```

### 4.1 支持的 5 种控件类型

| `type` | 渲染控件 | 支持属性 | 读取方式 | 说明 |
| --- | --- | --- | --- | --- |
| `'number'` | 数值输入框（支持负数/小数） | `key`, `label`, `description?`, `default` (`number \| null`), `min?`, `max?`, `step?`, `nullable?` | `ctx.config.global[key]` / `ctx.config.perSymbol[sym]?.[key]` | `nullable: true` 时允许留空保存为 `null`；超出 `[min, max]` 会被宿主自动夹紧 |
| `'boolean'` | 复选开关 | `key`, `label`, `description?`, `default` (`boolean`) | 同上 | 布尔开关 |
| `'string'` | 文本输入框 | `key`, `label`, `description?`, `default` (`string`), `placeholder?`, `maxLength?` | 同上 | 长度默认上限 500（可配更小 `maxLength`） |
| `'select'` | 下拉单选框 | `key`, `label`, `description?`, `default` (`string`), `options: [{ value, label }]` | 同上 | 非法选项值会自动回退 `default` |
| `'secret'` | 密码框（仅 `global`） | `key`, `label`, `description?`, `default?: ''`, `placeholder?` | 仅在实盘异步/生命周期钩子通过 `ctx.secrets[key]` 读取 | 经 `safeStorage` 加密存 `plugin-secrets.enc`，不进入 `ctx.config`，不传入 `evaluate` 与回放 |

### 4.2 字段键名与校验约束
- `key` 须满足 `/^[a-zA-Z0-9_.-]{1,48}$/`，且禁止原型污染键名（`__proto__`、`constructor`、`prototype`）。
- 覆盖更新同 ID 插件时，宿主会按新版 `configSchema` 自动迁移清洗旧的非敏感参数（保留仍有效字段、补齐新增字段默认值），并完整继承已保存的加密密钥。

---

## 5. 生命周期钩子与实盘 / 回放差异

所有上下文类型定义于 [`volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts)：

| 钩子 | 上下文类型 | 异步 | 实盘 (`LIVE`) | 复盘 (`REPLAY`) | `ctx.secrets` | 触发时机与典型职责 |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| `onInit(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ✅ | 实盘有 / 回放 `{}` | 实盘启用或重载时执行 1 次；回放单日开始前执行 1 次（如读取本地只读持仓 CSV 存入 `ctx.store`） |
| `onDayStart(ctx)` | `PluginDayStartContext` | ✅ | ✅ | ✅ | 实盘有 / 回放 `{}` | 实盘**盘中启动后的首个有效交易日帧**及每次跨交易日时执行（走独立生命周期看门狗，不占用 500ms 同步帧预算）；回放单日开始前在 `onInit` 后执行 |
| `onConfigChange(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ❌ | 有 | 用户在设置页保存配置或密钥后执行 |
| `onSchedule(ctx)` | `PluginScheduleContext` | ✅ | ✅ | ❌ | 有 | 仅实盘按 `scheduleIntervalSec`（≥ 5s）执行，**严格单飞**（上轮未完成则跳过本轮）；入参含轻量 `marketSummary` |
| `evaluate(ctx)` | `PluginEvaluateContext` | **❌ 同步** | ✅ | ✅ | **无** | 核心策略帧评估（实盘约 3s 帧、回放 `09:25→15:00` 241 帧）；禁止返回 Promise 或执行慢 IO |
| `onAlert(event, ctx)` | `PluginAlertContext` | ✅ | ✅ | **❌ 严禁** | 有 | 实盘告警派发后异步回调（受 `subscribeAlerts` 控制；每插件并发上限 `3`、队列 `20`、单次超时 `10s`） |
| `onDispose(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ❌ | 有 | 仅实盘在停用、卸载、重载或进程退出前释放资源 |

### 5.1 两种隔离内存态：`ctx.state` vs `ctx.store`
- **`ctx.state`（当日工作态）**：按 `(pluginId, mode, tradeDate)` 隔离，**每次切换交易日或新回放自动清空**，适合盘中当日状态机（如当日已创高点、当日写入条数）。
- **`ctx.store`（实例持久态）**：按 `(pluginId, mode)` 隔离，**跨交易日保留**直至停用/重载/重启，适合在 `onInit` / `onSchedule` 中缓存跨日有效数据（如本地持仓表、累计统计）。

### 5.2 实盘与复盘回放的边界说明（分钟级近似回测）
回放是**「同一份 `evaluate` 代码的分钟级近似回测」**，与实盘存在以下 3 项已知差异：
1. **评估频次与价格粒度**：实盘盘中约每 `3` 秒评估一次（`elapsedSeconds ∈ [0, 59]`）；回放每分钟仅评估 `1` 次（取该分钟收盘价，`elapsedSeconds = 60`）。
2. **外部异步能力差异**：回放绝不调用 `onSchedule`、`onAlert` 与 `onDispose`，且 `ctx.secrets` 恒为 `{}`。
3. **末分钟阶段口径**：回放第 240 帧（`minuteIndex = 239`，`15:00`）的 `phase` 为 `'POST_MARKET'`（`isContinuousTrading = false`），连续竞价信号评估区间为 `09:30–14:59`。

**回放防前视（Look-ahead Bias）硬保证**：第 `k` 帧（`stepIndex = 0` 为 `09:25` 竞价，`1..240` 对应 `minuteIndex 0..239`）传入的 `todaySeries` 与 `quote`（含 `price / high / low / turnoverCny / volumeShares`）严格截断至截至该帧的数据，未来槽位恒为 `null`。

---

## 6. 只读行情 DTO、时间轴口径与 `ctx.helpers` 速查

### 6.1 核心单位与时间轴约定
- **成交额（`...Cny`）**：统一为**人民币元**（`turnoverCny` / `cumTurnoverCny` / `barTurnoverCny` / `auctionTurnoverCny`）；
- **成交量（`...Shares`）**：统一为**股**（`volumeShares` / `cumVolumeShares`）；
- **涨跌幅（`changePct`）**：百分比数值（`+1.46%` 表示 `1.46`）；缺失值恒为 `null`，**绝不补零**；
- **`minuteIndex`**：`-1` 专用于 `09:25` 集合竞价信号；`0..239` 对应连续交易分钟（`0 → "09:30"`、`119 → "11:29"`、`120 → "13:00"`、`239 → "14:59"`）；
- **`slotIndex`**：`0..240` 对应 ECharts 241 槽位（`0 → "09:25"`、`1 → "09:30"`、`240 → "15:00"`）。

### 6.2 `evaluate(ctx)` 行情快照速查
- `ctx.marketTotal`：沪深两市总成交额（`cumTurnoverCny`、`shTurnoverCny`、`szTurnoverCny`、`auctionTurnoverCny`、`prevAuctionTurnoverCny`、`prevFullDayTurnoverCny`、`metrics`、`todaySeries`、`prevSeries`、`degraded`）。
- `ctx.indices` / `ctx.watchlist`：每个元素为 `PluginSymbolView`（`symbol`、`name`、`isIndex`、`quote`、`metrics`、`auctionTurnoverCny`、`prevAuctionTurnoverCny`、`prevFullDayTurnoverCny`、`todaySeries`、`prevSeries`、`degraded`）。
- `ctx.metrics`（存在时）：含 `volumeState`（`EXPANDING`/`FLAT`/`SHRINKING`/`UNAVAILABLE`）、`cumRatio`、`cumRatioPct`、`predictedFullDayTurnoverCny`、`slope`、`windowMultiple`、`windowDeviationPct`、`slopeWindow`。

### 6.3 内置数学与时间工具 `ctx.helpers`

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `calcVwapSeries` | `(symbolView) => Array<number \| null>` | 返回长度 241 的分时均价线（`cumTurnoverCny / cumVolumeShares`），槽位 0 与无量槽位恒为 `null` |
| `calcMa` | `(values, window) => Array<number \| null>` | 对长度 241 序列计算滚动简单均值（跳过槽位 0；窗口内有 `null` 则返回 `null`） |
| `calcVolumePriceQuadrant` | `(symbolView) => PluginVolumePriceQuadrant \| null` | 计算单标的量价四象限（`EXPANDING_UP` / `EXPANDING_DOWN` / `SHRINKING_UP` / `SHRINKING_DOWN`） |
| `formatTurnover` | `(cny) => string` | 按量级格式化成交额（如 `"1.28万亿"`、`"864.5亿"`、`"3.4亿"`、`"5,820万"`） |
| `minuteIndexToLabel` | `(minuteIndex) => string` | `-1 → "09:25"`，`0..239 → "09:30".."14:59"`，越界安全返回 `""` |
| `slotIndexToLabel` | `(slotIndex) => string` | `0 → "09:25"`，`1..239 → "09:30".."14:58"`，`240 → "15:00"`，越界返回 `""` |

---

## 7. 声明式输出、守卫与限额汇总

### 7.1 提醒信号（`signals`）守卫、去重与限流
- **标的提醒开关守卫**：`MARKET_TOTAL` 受全局 `alertsEnabled` 控制；受管指数额外受 `indexThresholds[symbol]?.enabled !== false` 控制；自选股额外受 `watchlist.alertEnabled === true` 控制。
- **新鲜度与竞价守卫**：`stale === true` 时抑制实盘派发；默认仅连续竞价派发；若 manifest 声明 `allowAuctionSignals: true`，则在 `OPEN_AUCTION` / `AUCTION_GAP` 且具备有效 `09:25` 竞价锚点时放行（`minuteIndex = -1`，时间显示 `'09:25'`）。
- **去重键与水合隔离**：宿主拼接全局键 `PLUGIN:<pluginId>:<symbol>:<signalKey>`；支持 `cooldownMinutes`（默认 `5`，范围 `0..240`）与 `oncePerDay: true`（重启仅水合 `PLUGIN:` 前缀，与内置阈值引擎严格隔离）。
- **实盘硬限流语义**：单插件**滑动 60 秒窗口 ≤ `5` 条**、**当日 ≤ `100` 条**；被限流拦截的信号不派发、不落库、**不锁定** `oncePerDay`/冷却、不绘 `chartMarker`，并在插件日志记录限流警告。

### 7.2 图表叠加（`overlays`）、胶囊（`badges`）与视觉语义
- **容量上限**：单插件单标的 `lines ≤ 6`、`priceLines ≤ 10`、`markers ≤ 40`、`badges ≤ 2`；跨插件全局上限：单张图表最多 `12` 条插件线，单标的 HUD 最多 `3` 个插件胶囊（按启用顺序截断并记警告日志）。
- **`MARKET_TOTAL` 与 `09:25` 标注说明**：
  - `MARKET_TOTAL` 的 `axis: 'price'` 叠加统一锚定**上证点位右轴**（缺上证参考时自动跳过）；
  - `09:25` 竞价槽位（`slotIndex = 0`）的连续分时价恒为 `null`，若需在 `09:25` 竞价信号上绘制 `chartMarker`，请显式传入 `price`（如 `idx.quote?.open`）。
- **红涨绿跌 `tone` 规范**：`up` = 红，`down` = 绿，`warn` = 琥珀，`accent` = 蓝，`neutral` = 灰。
- **重绘曲线提示**：`PluginOverlayLine.repaintable` 默认为 `false`（按终态游标高效压缩）；若指标会重绘历史点，请显式设置 `repaintable: true`。

---

## 8. 官方完整 Demo 套件（4 个开箱即用示例）

全部源码位于 [`examples/plugins/`](../examples/plugins/README.md)（打包版位于安装目录 `resources/examples/plugins/`），并均经过真实子进程自动化回归测试：

| 示例文件 | 模块格式 | 实盘 / 复盘 | 演示的核心能力 |
| --- | :---: | :---: | --- |
| [`vwap-t-trade.js`](../examples/plugins/vwap-t-trade.js) | ESM | 实盘 + 复盘 | 自选股 VWAP 均价线 + 上下轨 + `perSymbol` 成本价参考线 + 做T低吸/高抛 `chartMarker` + HUD 胶囊 |
| [`feishu-webhook-forwarder.js`](../examples/plugins/feishu-webhook-forwarder.js) | ESM | 仅实盘 | `onAlert` 全系统告警转发 + `type: 'secret'` 加密保存飞书 Webhook URL + `fetch` 外发 + 每日本地日志 |
| [`market-auction-pulse.js`](../examples/plugins/market-auction-pulse.js) | ESM | 实盘 + 复盘 | `scope: ['market_total', 'indices']` + `09:25` 竞价信号（`allowAuctionSignals` / `oncePerDay`）+ `select`/`string` 控件 + `calcMa` 副图叠加 + `calcVolumePriceQuadrant` 指数胶囊 |
| [`lifecycle-schedule-report.cjs`](../examples/plugins/lifecycle-schedule-report.cjs) | CJS | 仅实盘 | CommonJS `module.exports` + `onInit`/`onDayStart`/`onConfigChange`/`onSchedule`/`onDispose` 完整生命周期 + `ctx.state` vs `ctx.store` 跨日隔离 + 定时写入 JSONL 简报 |

### 示例 1 节选：自选股分时均价线（VWAP）做T提醒（[`vwap-t-trade.js`](../examples/plugins/vwap-t-trade.js)）

```js
/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.vwap-t-trade',
  name: '分时均价线做T提醒',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description: '在自选股分时图叠加分时均价线（VWAP）、上下乖离轨与持仓成本线，触及低吸/高抛偏离阈值时标点提醒。',
  scope: ['watchlist'],
  supportsReplay: true,
  subscribeAlerts: 'none',

  configSchema: {
    global: [
      { key: 'buyDevPct', label: '低吸偏离阈值 (%)', type: 'number', default: -1.5, min: -9, max: -0.2, step: 0.1 },
      { key: 'sellDevPct', label: '高抛偏离阈值 (%)', type: 'number', default: 1.8, min: 0.2, max: 9, step: 0.1 },
      { key: 'cooldownMinutes', label: '同方向冷却 (分钟)', type: 'number', default: 15, min: 1, max: 120, step: 1 },
      { key: 'showBands', label: '分时图显示上下偏离轨', type: 'boolean', default: true },
    ],
    perSymbol: [
      { key: 'enabled', label: '启用此股做T', type: 'boolean', default: true },
      { key: 'costPrice', label: '持仓成本价 (可选)', type: 'number', default: null, min: 0, step: 0.001, nullable: true },
    ],
  },

  evaluate(ctx) {
    // 完整实现见 examples/plugins/vwap-t-trade.js（调用 ctx.helpers.calcVwapSeries 计算均价线、上下轨、成本线与做T信号）
    const signals = [];
    const overlays = {};
    const badges = {};
    const { buyDevPct, sellDevPct, cooldownMinutes, showBands } = ctx.config.global;

    for (const stock of ctx.watchlist) {
      const symCfg = ctx.config.perSymbol[stock.symbol];
      if (symCfg && symCfg.enabled === false) continue;
      const vwap = ctx.helpers.calcVwapSeries(stock);
      const curVwap = vwap[ctx.slotIndex];
      const price = stock.quote?.price ?? null;
      if (price === null || price <= 0 || curVwap === null || curVwap <= 0) continue;

      const devPct = ((price - curVwap) / curVwap) * 100;
      const lines = [{ id: 'vwap', name: '分时均价', axis: 'price', color: '#f59e0b', width: 1.4, style: 'solid', data: vwap }];
      if (showBands) {
        lines.push(
          { id: 'vwap_sell', name: '高抛参考轨', axis: 'price', color: 'rgba(248, 81, 73, 0.45)', width: 1, style: 'dashed', data: vwap.map((v) => (v !== null ? v * (1 + Number(sellDevPct) / 100) : null)) },
          { id: 'vwap_buy', name: '低吸参考轨', axis: 'price', color: 'rgba(63, 185, 80, 0.45)', width: 1, style: 'dashed', data: vwap.map((v) => (v !== null ? v * (1 + Number(buyDevPct) / 100) : null)) }
        );
      }
      const priceLines = typeof symCfg?.costPrice === 'number' && symCfg.costPrice > 0
        ? [{ id: 'cost', label: `成本 ${symCfg.costPrice}`, value: symCfg.costPrice, axis: 'price', color: '#58a6ff', style: 'dotted' }]
        : [];
      if (ctx.isContinuousTrading && ctx.minuteIndex !== null && ctx.minuteIndex >= 5) {
        if (devPct <= Number(buyDevPct)) {
          signals.push({
            symbol: stock.symbol, signalKey: 'VWAP_BUY', tone: 'up', tag: '做T低吸',
            message: `${stock.name} 现价 ${price.toFixed(2)} 低于分时均价 ${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T买', shape: 'triangleUp', color: '#f85149' },
          });
        } else if (devPct >= Number(sellDevPct)) {
          signals.push({
            symbol: stock.symbol, signalKey: 'VWAP_SELL', tone: 'down', tag: '做T高抛',
            message: `${stock.name} 现价 ${price.toFixed(2)} 高于分时均价 +${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T卖', shape: 'triangleDown', color: '#3fb950' },
          });
        }
      }
      overlays[stock.symbol] = { lines, priceLines };
      badges[stock.symbol] = [{
        text: `均线 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(1)}%`,
        tone: devPct >= Number(sellDevPct) ? 'up' : devPct <= Number(buyDevPct) ? 'down' : 'neutral',
        tooltip: `分时均价 ${curVwap.toFixed(2)}，当前偏离 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(2)}%`,
      }];
    }
    return { signals, overlays, badges };
  },
};
```

### 示例 2：飞书群告警转发 + 本地日志（[`feishu-webhook-forwarder.js`](../examples/plugins/feishu-webhook-forwarder.js)）

```js
import fs from 'node:fs/promises';
import path from 'node:path';

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.feishu-webhook',
  name: '飞书告警转发',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description: '将实盘触发的急放/急缩、阈值提醒与插件信号推送到飞书机器人，并可选落盘为本地每日文本日志。',
  supportsReplay: false,
  subscribeAlerts: 'all',

  configSchema: {
    global: [
      { key: 'webhookUrl', label: '飞书 Webhook URL', type: 'secret', default: '', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
      { key: 'onlyPluginSignals', label: '仅转发插件信号（忽略内置告警）', type: 'boolean', default: false },
      { key: 'writeLocalLog', label: '同时记录到本地日志文件', type: 'boolean', default: false },
    ],
  },

  async onAlert(event, ctx) {
    const { onlyPluginSignals, writeLocalLog } = ctx.config.global;
    const webhookUrl = ctx.secrets.webhookUrl;
    if (onlyPluginSignals && event.eventType !== 'PLUGIN_SIGNAL') return;

    const timeLabel = ctx.helpers.minuteIndexToLabel(event.minuteIndex) || '盘中';
    const line = `[${event.tradeDate} ${timeLabel}] ${event.name}(${event.symbol}) ${event.message}`;
    if (writeLocalLog) {
      await fs.appendFile(path.join(ctx.dataDir, `alerts-${event.tradeDate}.log`), `${line}\n`, 'utf8');
    }
    if (typeof webhookUrl === 'string' && webhookUrl.trim()) {
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text: line } }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) ctx.log.warn(`飞书推送失败：HTTP ${res.status}`);
    }
  },
};
```

### 示例 3 与 示例 4
- **两市竞价与指数动量**（[`examples/plugins/market-auction-pulse.js`](../examples/plugins/market-auction-pulse.js)）：展示 `scope: ['market_total', 'indices']`、`allowAuctionSignals: true`、`oncePerDay: true`、`select`/`string` 配置控件、副图 `axis: 'marginal'` 边际量比均线叠加、以及大盘与受管指数 HUD 胶囊（含 `09:25` 竞价显式 `price` 标注）。
- **盘中量能定时简报（CommonJS）**（[`examples/plugins/lifecycle-schedule-report.cjs`](../examples/plugins/lifecycle-schedule-report.cjs)）：展示 `module.exports` 格式、`onInit`/`onDayStart`/`onConfigChange`/`onSchedule`/`onDispose` 完整实盘生命周期、`ctx.state`（跨日自动清空）与 `ctx.store`（跨日保留）分工，以及按 `scheduleIntervalSec: 60` 向 `ctx.dataDir` 写入 JSONL 简报。

---

## 9. 调试自检清单与常见问题

### 开发调试建议流程
1. **静态自检**：确认 `apiVersion: 1`、`id` 为小写字母/数字/`.`/`_`/`-` 字面量、`evaluate` 为纯同步函数（不写 `async`）、不使用未声明的 `scope` 标的。
2. **回放首测**：导入后先关闭「实盘启用」、仅开启「复盘回放」，在复盘控制台跑完 241 帧，核对触发次数、均耗（建议 `< 10ms`）与图表叠加位置。
3. **热重载循环**：在「插件目录」直接修改托管文件后，回设置页点击 **「确认重新加载」** 验证最新代码并查看脱敏日志；多轮 ESM 调试后点击 **「重启插件进程」** 释放旧模块缓存。

### 常见问题（FAQ）
- **导入时提示预览与运行时元信息不一致**：若插件通过表达式动态构造 `id`/`version`，或注释干扰了静态提取，宿主会拦截并展示实际运行时导出及真实覆盖密钥数，要求二次确认。建议把 `id` 与 `version` 以清晰字符串字面量直接写在导出对象中。
- **插件进入 `FAULTED`（熔断）如何恢复？**：`evaluate` 连续 3 次抛错或单帧超预算（`150ms`），或触发死循环看门狗（实盘 `500ms` / 生命周期钩子 `8000ms`），插件会被自动卸载并标为 `FAULTED`（不影响兄弟插件）。修复代码或调整参数后点击「重试 / 重载」或保存新配置即可恢复。
- **为什么在 `evaluate` 里读不到 `ctx.secrets`？**：`secret` 字段仅下发给实盘异步/生命周期钩子（`onInit`、`onDayStart`、`onConfigChange`、`onSchedule`、`onAlert`），不传入策略热路径与回放模式。
- **单文件如何安全分享给他人？**：直接把 `.js` / `.cjs` 文件发给对方即可。你的个人参数、单股成本价和 `secret` 密钥全部保存在本机 SQLite / `safeStorage` 中，绝不会写入 `.js` 源码文件。
