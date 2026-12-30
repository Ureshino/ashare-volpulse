# Changelog

本文件记录 `ashare-volpulse` 的主要变更历史。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.0] - 2026-12-29

### Added
- **自定义 HTTP 数据源（Custom HTTP Provider v1）**：
  - 支持通过标准 HTTP JSON 协议（`/v1/health`、`/v1/snapshots`、`/v1/intraday`、`/v1/calendar`、`/v1/search`）按能力接入用户自建行情桥接或外部行情服务，默认关闭且未启用时零网络请求。
  - 支持在「设置 → 数据与系统 → 自定义 HTTP 数据源」配置服务地址、超时时间、分能力接管开关及 `Authorization: Bearer` 认证令牌（经系统 `safeStorage` 独立加密保存），支持一键连接测试、保存即热生效、超时/限流自动平滑回退内置公开源与定时恢复探测。
  - 支持 `399006.SZ` 口径组声明（默认独立组 `custom`，防止自定义源与内置公开源跨源混算制造假放缩量），并配套本地 Mock HTTP 端到端测试。
- **单文件 JS 插件系统（Plugin System v1）**：
  - **单文件即插即用与声明式配置表单**：支持直接导入单个 `.js` / `.mjs` / `.cjs` 插件（ESM 与 CommonJS 双格式），通过 `configSchema` 声明 `global` 全局参数与 `perSymbol` 单标的覆写参数（支持 `number / boolean / string / select / secret`），自动在设置页与复盘控制台生成表单并校验持久化；覆盖更新同 ID 插件时自动迁移配置并继承已保存密钥。
  - **两阶段安全导入与子进程物理隔离**：导入时先纯文本静态预览元信息、SHA-256 指纹与完整源码（防 TOCTOU，动态构造 `id`/`version` 自动拦截二次确认），用户信任后再经一次性校验进程原子落盘；托管文件被外部编辑时自动标记「本地已修改（待确认）」并暂停加载；实盘常驻 `liveWorker` 与复盘按需 `--replay-worker` 物理隔离，配合独立看门狗防止插件崩溃或卡死影响主看盘界面；`secret` 凭据经 `safeStorage` 加密存于 `plugin-secrets.enc`，不传入 `evaluate` 与回放并在日志中自动脱敏为 `[REDACTED]`。
  - **实盘非阻塞调度、可视化扩展与多态告警**：支持在 `market_total` / `indices` / `watchlist` 范围执行同步评估与 `onAlert` / `onSchedule` 实盘异步钩子；插件输出统一接入 HUD 徽章与呼吸高亮、ECharts 分时双图稀疏叠加线与标记点、系统原生通知、提示音与异动事件流（`PLUGIN_SIGNAL`），并在 SQLite 新增 `installed_plugins` 表与 `alert_events.plugin_meta_json` 列。
  - **防未来函数复盘回放与插件管理中心**：在「复盘回放控制台」支持勾选参与回放的插件、实时查看触发次数与单帧均耗、临时试调非敏感全局/单标的覆写参数并一键「应用插件参数到实盘」；设置页新增「插件扩展」子页（导入、实盘/回放双开关、参数配置、脱敏日志、打开目录、确认重载、重启插件进程、卸载），全量卸载清理同步覆盖 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc`。
  - **官方开箱示例插件**：内置 4 个完整示例（[`examples/plugins/`](examples/plugins/README.md)）：`vwap-t-trade.js`（均价线做T偏离与支撑压力叠加）、`market-auction-pulse.js`（大盘/指数集合竞价动量脉冲）、`feishu-webhook-forwarder.js`（飞书 Webhook 实盘告警转发）与 `lifecycle-schedule-report.cjs`（CommonJS 生命周期与定时简报）。

### Changed
- **CI 工作流加固**：升级 GitHub Actions 相关 Action 至 Node.js 24 兼容版本，并将每日定时 POSIX 门禁从 `macos-latest` 调整为 `ubuntu-latest`，消除定时任务超时波动。

### 升级与回退说明
- **升级（从 `v0.3.0` 及更早版本升级）**：支持平滑无损原地升级。首次启动会自动幂等创建 `installed_plugins` 表并为 `alert_events` 补充 `plugin_meta_json` 列（旧版 `v0.2.2` 及更早版本同时执行 `alert_events` 迁移），完整保留历史分时、告警记录、自选股、配置与加密 API Key；自定义数据源与插件默认均为空/关闭状态。
- **回退至 `v0.3.0`**：可原地换回 `v0.3.0` 而无需删除数据库（新增的 `installed_plugins` 表与 `plugin_meta_json` 列不会被旧版查询触碰）；但若 `v0.4.0` 曾写入过插件告警（`PLUGIN_SIGNAL`），在 `v0.3.0` 异动事件流中会因无法识别该类型而降级展示为普通条目，且已导入插件与自定义源配置在旧版中不会生效。
- **回退至 `v0.2.2` 及更早版本**：仍存在 `alert_events` 可空列降级不兼容，请按下方 `v0.3.0` 的回退步骤彻底退出应用后清理本地 SQLite 文件（`ashare-volpulse.sqlite` 及 `-wal` / `-shm`）。

### Docs & Specs
- 新增终端用户使用指南 [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md)，精简并刷新 [`README.md`](README.md) 及界面截图。
- 新增自定义 HTTP 数据源接入文档 [`docs/CUSTOM_PROVIDER.md`](docs/CUSTOM_PROVIDER.md)、规格 [`docs/specs/custom-http-provider.md`](docs/specs/custom-http-provider.md) 与实施计划 [`docs/specs/custom-http-provider-plan.md`](docs/specs/custom-http-provider-plan.md)。
- 新增单文件 JS 插件使用与开发手册 [`docs/PLUGIN_GUIDE.md`](docs/PLUGIN_GUIDE.md)、唯一权威 TypeScript SDK 类型 [`docs/plugin-sdk/volpulse-plugin.d.ts`](docs/plugin-sdk/volpulse-plugin.d.ts)、规格 [`docs/specs/plugin-system.md`](docs/specs/plugin-system.md) 与实施计划 [`docs/specs/plugin-system-plan.md`](docs/specs/plugin-system-plan.md)，并统一登记至 [`docs/specs/README.md`](docs/specs/README.md)。

## [0.3.0] - 2026-12-25

### Added
- **能量对比基线可选（上一交易日 / 近 5 日同期均值）**：
  - 在「设置 → 行情与监控」与「复盘回放」支持切换对比基线为 `上一交易日`（默认）或 `近 5 日同期均值`，均值仅取本地 SQLite 最近 2–5 个完整 240 分钟交易日计算，不足 2 日自动回退上一交易日（两市均值要求 `000001.SH` 与 `399106.SZ` 双边完整，`399006.SZ` 仅限同口径组历史日；不覆写昨日真实价格参照，全天预测沿用多日占比模板）。
  - HUD、详情指标卡、分时双图、系统托盘提示、原生通知、异动事件流与离线回放校验（`npm run verify:replay`）全面同步基线口径与历史触发标签。
- **量价四象限徽章**：
  - 基于实时放缩量状态与涨跌幅判定「放量上涨 / 放量下跌 / 缩量上涨 / 缩量下跌」（含平盘浮点精度边界保护），统一展示于 HUD（含窄列适配）、详情浮层、ECharts 分时双图 Tooltip 与复盘回放视图。
- **阈值提醒（两市成交额 / 全天预测 + 指数与自选股点位/涨跌幅）**：
  - 支持在「设置 → 阈值提醒」配置两市累计成交额多档里程碑、两市全天预测成交额上下限（`10:00` 后解禁判定）及 8 只核心/扩展指数的点位上破/下破与涨跌幅提醒；支持在「自选股管理 → 阈值」配置个股/场内 ETF 价格（最高 4 位小数）与涨跌幅提醒。
  - 仅在连续竞价观测到穿越时触发，当日每条规则最多提醒一次，首次观测已满足自动标记当日已达成不补发；统一接入 HUD 呼吸高亮、提示音、系统原生通知与异动事件流。
- **设置页面子页面拆分与响应式侧边导航**：
  - 将原单页长卷轴设置拆分为「行情与监控」「阈值提醒」「外观与窗口」「数据与系统」4 个子页面，采用左侧固定子导航 + 右侧独立滚动布局（窄窗或 `125%–150%` 高缩放倍率下自动折叠为顶部横向导航）。
  - 支持会话内切页记忆、键盘方向键 / `Home` / `End` 切换、监控与阈值未保存草稿跨子页保留（API Key 明文框切离自动清空）、草稿/老板键冲突/新版本导航提示点，以及托盘「全量清理并退出」跨页直达确认弹窗。

### Changed
- **模块拆分与真实交易日回放回归基线**：按领域职责拆分主进程 IPC、行情轮询调度器（`PollingScheduler`）与设置面板分组组件，新增真实交易日脱敏回放夹具与端到端回放回归测试。

### Fixed
- **设置表单草稿保护与数据库迁移加固**：修复重复 IPC 配置推送冲刷设置表单草稿与阈值保存竞态问题；修正未配置规则指数的默认勾选状态与窄屏对齐排版；`alert_events` 表迁移保留 `sqlite_sequence` 高水位，避免历史记录清理后复用意料外的告警 ID。

### 升级与回退说明
- **升级（从 `v0.2.2` 及更早版本升级）**：支持平滑无损原地升级。首次启动会自动在事务内幂等迁移本地 SQLite `alert_events` 表结构，完整保留既有历史分时、告警记录、自选股、参数配置与软件内加密 API Key，无需手动操作。
- **回退（从 `v0.3.0` 降级回 `v0.2.2` 或更早版本）**：**存在降级不兼容**。因本版本新增阈值提醒并放宽了 `alert_events` 表的 `direction / slope / window_multiple / cum_ratio` 为可空（`NULL`），一旦新版触发并写入过阈值提醒，直接换回旧版打开「异动事件流」将因空值引发界面异常。若确需回退，请按以下步骤操作：
  1. 从系统托盘**彻底退出应用**（确认无残留后台进程）。
  2. 打开本地用户数据目录：Windows 为 `%APPDATA%\ashare-volpulse\`，macOS 为 `~/Library/Application Support/ashare-volpulse/`。
  3. 删除以下 3 个 SQLite 文件（存在几个删几个，务必连同 WAL 伴随文件一并删除）：`ashare-volpulse.sqlite`、`ashare-volpulse.sqlite-wal`、`ashare-volpulse.sqlite-shm`。
  4. 替换回旧版程序并启动，旧版会自动重建兼容空库。
- **回退数据影响**：上述操作会清空本地历史分时、告警记录、自选股列表及窗口/监控参数设置；**不会删除**软件内加密保存的同花顺 API Key 与独立维护的全局 `credentials.env`（若使用应用内「全量清理并退出」，则会连同软件内加密 API Key 及开机自启/快捷方式一并清理）。

### Docs & Specs
- 新增技术债与 v0.3 特性规范：[`docs/specs/tech-debt-module-split-and-replay-fixtures.md`](docs/specs/tech-debt-module-split-and-replay-fixtures.md)、[`docs/specs/multi-day-baseline.md`](docs/specs/multi-day-baseline.md)、[`docs/specs/volume-price-quadrant.md`](docs/specs/volume-price-quadrant.md)、[`docs/specs/threshold-alerts.md`](docs/specs/threshold-alerts.md)、[`docs/specs/settings-subpages.md`](docs/specs/settings-subpages.md)，并统一登记至 [`docs/specs/README.md`](docs/specs/README.md)。
- 在 [`AGENTS.md`](AGENTS.md) 补充独立特性分支开发、本地及时提交与发版同步约束。

## [0.2.2] - 2026-12-10

### Fixed
- **告警总闸门与自选股阈值安全清洗**：修复关闭「启用全局告警」（或复盘回放关闭「开启急缩放推演」）后单股提醒开启的自选股仍继续触发告警的问题，现将全局开关作为独立前置总闸门；实盘调度器与复盘回放统一复用 `parseWatchlistAlertOverride` 清洗 `custom_thresholds_json`，自动忽略 `null`、非法类型、未开放字段并钳制越界数值。
- **快照源故障转移快速恢复**：修复切入故障转移链末端源（同花顺或新浪）后连续失败或遇限流被 5 分钟主源探测冷却锁死的问题，支持末端失效回切主公开源；用户在运行期清除同花顺 API Key 后，若当前滞留在同花顺兜底且无其他可用凭据，立即切回主公开源并刷新状态。
- **跨缺口与中途启动 1 分钟增量柱防伪造**：盘中分钟闭合落盘、腾讯分时解析及图表增量构建统一校验紧邻上一分钟与 `09:25` 集合竞价锚点，缺失前序锚点时保持 `null` 而不再将跨多分钟乃至半天累计成交额伪造进单根 1m 增量柱（含既有 SQLite 数据库 `intraday_bars.bar_turnover` 幂等迁可空）；东方财富分时改为先按分钟升序排列后再累加累计成交量与成交额。
- **原生通知点击跳转稳定性**：`AlertDispatcher` 维护活跃 Electron `Notification` 实例强引用并在 `click` / `close` / `failed`、超时兜底或应用退出时释放，避免 V8 垃圾回收导致通知弹出数秒后点击失效。
- **同花顺场内 ETF/LOF 兜底与三方搜索过滤**：同花顺紧急兜底快照将沪深场内 ETF/LOF 拆出并逐标调用 `GET /api/fund/market/snapshot`（兼容 `open_price` / `prev_price` 字段），单只基金不支持或失败时不阻断同批次指数与普通 A 股快照；同花顺检索显式限定 `asset_type=a-share,a-share-index,fund-etf,fund-lof`，且同花顺、东方财富与腾讯三方搜索统一过滤外币沪深 B 股（`900xxx.SH` / `200xxx.SZ`）及债券/逆回购代码。
- **自动更新安装前二次完整性复验**：Windows 解压替换与 macOS 打开 `.dmg` 执行 `applyInstall` 前，强制核对文件体积、`SHA256SUMS.txt` 清单并重新计算本地文件 SHA-256，防止跨重启缓存被篡改或损坏（TOCTOU），校验失败时拦截安装、清理损坏缓存并进入错误提示态。
- **分时双图收盘标注与纯散点 Tooltip 修正**：统一分时双图槽位 `240` 在 X 轴刻度、十字准星与 Tooltip 标题中的 `15:00` 展示；修复图例隐藏折线/柱状图仅保留异动散点时 Tooltip 错位展示 `09:25` 的问题。
- **工程配置与测试稳定性**：同步对齐 `package.json` 版本号与发版记录，在 `vitest.config.mts` 补齐 `@renderer` 路径别名，并加固 Windows 更新测试超时与异步时序稳定性。

### Changed
- 新增跨平台启动前置检查脚本 [`scripts/ensure-electron.mjs`](scripts/ensure-electron.mjs) 与 `npm run ensure:electron` / `predev` / `prepreview` 钩子：新环境本地启动时若缺少 Electron 二进制自动通过国内镜像补全（失败自动回退官方源，CI 保持官方直连），解决 `Error: Electron uninstall` 报错。

### Docs & Specs
- 新增全量审查报告 [`docs/AUDIT_REPORT.md`](docs/AUDIT_REPORT.md) 与缺陷修复规范 [`docs/specs/audit-bugfixes-and-hardening.md`](docs/specs/audit-bugfixes-and-hardening.md) 并登记至 [`docs/specs/README.md`](docs/specs/README.md)。
- 在 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 与 [`README.md`](README.md) 补充新环境镜像安装指引与 `Error: Electron uninstall` 排障说明。

## [0.2.1] - 2026-12-04

### Added
- 新增全局界面缩放能力（`85%–150%`，步进 `5%`，默认 `100%`），基于 Electron 原生缩放同步高清放大悬浮窗 HUD、详情浮层与 ECharts 分时能量双图（Issue #5）：
  - **多入口实时调节**：详情浮层「设置」页新增「界面缩放」区域，支持常用档位（`90% / 100% / 115% / 125% / 140% / 150%`）、基于物理屏幕坐标（`screenX`）驱动的无漂移实时滑块及一键「恢复默认 100%」；系统托盘右键菜单同步新增「界面缩放」子菜单。
  - **窗口内快捷热键与轻提示**：焦点位于 HUD 或详情浮层时，支持 `Ctrl/Cmd + + / - / 0` 实时放大、缩小与重置，并拦截原生默认缩放防止状态脱节（含 macOS 自定义应用菜单适配与 Windows `Ctrl+Insert` 防误判），触发后在当前窗口角落展示短暂缩放轻提示。
  - **窗口边界最小干预与防裁切联动**：极简模式 HUD 按当前倍率等比联动尺寸（`round(320 × scale) × round(212 × scale)`，受显示器工作区钳制）并保持贴边对齐，确保 3 条自选股完整可见且不污染标准模式自定义尺寸；标准模式 HUD 尊重用户当前窗体尺寸，仅在倍率升高导致小于新最小尺寸时自动最小干预扩窗；详情浮层保持用户当前窗体大小，顶栏支持高倍率流式折行。
  - **ECharts 图表高清同步与持久化**：倍率变更引起 `devicePixelRatio` 变化时自动刷新/重建「分时能量」与「复盘回放」中的 ECharts 双图画布，保证折线与刻度锐利清晰；缩放配置持久化至本地 SQLite 并在重启后自动恢复。

### Docs & Specs
- 新增全局界面缩放轻量规范 [`docs/specs/ui-zoom-scaling.md`](docs/specs/ui-zoom-scaling.md) 并登记至 [`docs/specs/README.md`](docs/specs/README.md)。
- 在 [`README.md`](README.md) 与 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 补充全局界面缩放功能与 `Ctrl / Cmd + + / - / 0` 快捷键说明。

## [0.2.0] - 2026-12-02

### Added
- 新增跨平台（Windows / macOS）应用内自动更新能力（基于 GitHub Release 检查、断点续传下载与 SHA-256 完整性校验）：
  - **静默检查与设置控制**：应用启动后默认后台静默检查最新正式 GitHub Release（不弹窗、不发系统通知），设置页新增「应用更新」区块，支持开关「启动时自动检查更新」与手动「检查更新」。
  - **非打扰更新提示条与 Changelog 弹窗**：检测到新版本后仅在详情浮层「分时能量」主视图与「设置」页顶部展示紧凑更新提示条，支持弹窗安全渲染该版本 Release Notes（支持 `Esc` 仅关闭弹窗与 `https://` 外链系统浏览器打开）。
  - **断点续传下载与校验**：按平台与架构匹配 `win-x64.zip` / `mac-arm64.dmg` / `mac-x64.dmg` 资产，支持暂停、断网恢复及重启应用后通过 HTTP `Range` / `If-Range` 续传，下载完成后自动比对同版本 `SHA256SUMS.txt`，校验失败自动清理并报错。
  - **平台安装闭环**：Windows 支持退出前预解压校验核心文件与目录权限，退出后由独立脚本备份替换并自动拉起新版（替换中途失败自动回滚，绝不触碰 SQLite/配置等用户数据）；macOS 支持下载校验后一键打开对应 `.dmg` 引导拖入 `/Applications` 覆盖安装。
- 新增全分支 CI 单测门禁工作流 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：覆盖所有分支 `push` 与合入 `main` 的 `pull_request`，在 `windows-latest` 与 `macos-latest` 双端执行 `typecheck` + `test` + `build`，并通过统一汇总 Job `Unit Test Gate` 支撑 `main` 分支保护拒绝合并策略。
- 增强 GitHub Issue Bot CLI（[`scripts/github-issue-bot.mjs`](scripts/github-issue-bot.mjs)）：新增 `close`（支持 `--reason completed|not_planned`、`--dry-run`）与 `reopen` 子命令及对应单元测试。

### Docs & Specs
- 新增应用内自动更新轻量规范 [`docs/specs/app-auto-update.md`](docs/specs/app-auto-update.md) 并登记至 [`docs/specs/README.md`](docs/specs/README.md)。
- 在 [`docs/GITHUB_ISSUE_BOT.md`](docs/GITHUB_ISSUE_BOT.md) 补充 `close` / `reopen` 命令用法与 Windows PowerShell 参数传递提示。

## [0.1.8] - 2026-12-01

### Added
- 新增跨平台（Windows / macOS）应用内「全量卸载清理」能力（无需安装器），提供详情浮层「设置 → 卸载与全量清理」与系统托盘右键「卸载清理…」双入口，统一进入含实时路径清单、开发态警示与安全保留说明的二次确认弹窗：
  - **Windows**：校验归属并清理 Electron 45 通知激活器自动创建的开始菜单快捷方式、精准三重匹配删除本应用 `HKCU\Software\Classes\CLSID` 激活器与 `AppUserModelId` / 开机自启注册表残留（绝不误删其他 Electron 应用）、清理本地 SQLite（含 `-wal` / `-shm`）与加密 API Key，并在退出释放文件锁后自动清空 `%APPDATA%\ashare-volpulse\`。
  - **macOS**：关闭登录自启、清理本地 SQLite 与加密 API Key，并在退出后自动清空 `~/Library/Application Support/ashare-volpulse/`。
  - 严格保护程序本体目录及独立维护的全局同花顺凭据文件（`hithink-finance/credentials.env`），采用两阶段清理策略（外部清理失败可回滚且绝不误关库或强删运行中目录）。
- 优化 Windows 下详情浮层（含分时能量、复盘回放、自选股、异动事件流、设置等全部页签）窗口行为：打开时在 Windows 任务栏驻留显示并支持最小化/还原与聚焦切换（随包解包 `icon.ico` 保障图标显示）；收起、按 `Esc` 或触发老板键后同步隐藏任务栏项，紧凑 HUD 仍保持不占任务栏。

### Docs & Specs
- 在 [README.md](README.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 中补充 Windows 下 Electron 45 原生通知激活器自动创建开始菜单快捷方式与 `HKCU` 注册表项的行为说明，以及双端彻底清理/卸载指引。
- 新增轻量规范 [docs/specs/uninstall-cleanup-and-detail-taskbar.md](docs/specs/uninstall-cleanup-and-detail-taskbar.md) 并登记至 [docs/specs/README.md](docs/specs/README.md)。

## [0.1.7] - 2026-11-28

### Added
- 新增独立「复盘回放」控制台（详情浮层独立页签），与后台实盘轮询、HUD 实时看板及实盘告警通道完全隔离：
  - 支持选择本地 SQLite 近 30 个已录制交易日（常规分时补齐同步落盘腾讯/东财近 5 日数据，新下载开箱即用），选中后默认一次性推演至 `15:00` 并立即可见全天急放/急缩三角与回放异动流。
  - 提供完整播控条：从头播放（`09:25 → 15:00`）、播放/暂停、倍速切换（`1x / 2x / 4x / 8x`）、时间轴拖拽定位（Seek）、单步前后退（`-1m / +1m`）、键盘快捷键（`Space / ← / →`）及点击异动记录自动定位对应标的与分钟。
  - 提供独立临时参数调优区（默认继承实盘配置），支持在不影响实盘的情况下调参重演、一键重置及「应用为实盘配置」持久化热生效。
  - 回放告警严格仅存内存并带有 `[回放]` 前缀，绝不写入 `alert_events` 或弹出系统通知；新增独立的回放提示音开关（默认静音，开启后仅在动态播放推进触发时发声）。
- 普通「分时能量」页签在盘后/休市静态复盘（非午休）且当日无实盘告警记录时，新增引导横幅一键携带当前标的与日期跳转至「复盘回放」控制台。

### Fixed
- 将 [SecretStore](src/main/storage/secretStore.ts) 与主进程凭据初始化/IPC 链路全面迁移至 Electron 45+ 异步 `safeStorage` API（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync`），消除运行时同步接口废弃告警并支持自动重加密回写。
- 统一复用序列缺口守卫 `hasSeriesGap`，补齐回放引擎对历史分钟缺口（`SERIES_GAP` / `SERIES_INCOMPLETE`）与残缺基线日（`PREV_SERIES_INCOMPLETE`）的显式降级标识，以及日历缓存滞后时的本地基线日解析。
- 后台异步补齐自选股或新分钟线落盘后按需自动刷新回放缓存，确保切换页签重挂载与播放期间参数草稿编辑互不覆盖。

### Docs & CI
- 精简 [README.md](README.md) 为面向终端用户的简洁介绍，并将技术栈、算法口径、数据源策略及开发打包说明拆分至独立技术文档 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
- 新增轻量规范 [docs/specs/interactive-replay-console.md](docs/specs/interactive-replay-console.md) 并登记至 [docs/specs/README.md](docs/specs/README.md)。
- 配置 GitHub Release 构建工作流自动从 `CHANGELOG.md` 提取对应版本变更记录作为 Release Notes。

## [0.1.6] - 2026-11-26

### Fixed
- 加固系统托盘图标构建：移除 `nativeImage.addRepresentation` 中传入 PNG `Buffer` 时的冗余 `width`/`height` 参数，并新增 `isEmpty()` 多级兜底回退（`createFromBuffer` → `createFromDataURL`），防止空图进入缓存（Issue #1）。
- 加固 Windows 系统托盘生命周期管理：在 `TrayManager` 中增加托盘区域检测（`getBounds`）、有界退避自动重试与交互事件自动转正机制，并保留托盘实例以响应资源管理器重启后的 `TaskbarCreated` 自动恢复。
- 新增无托盘兜底操作入口：当系统托盘不可用时在 HUD 展示可忽略的提示横幅（提供「重试托盘」「设置」「退出」），并在详情设置页常驻「重建托盘图标」与「退出应用」按钮，避免托盘异常时无法设置或退出程序。

## [0.1.5] - 2026-11-26

### Added
- 标准模式桌面悬浮窗（HUD）支持拖动四边或四角自由缩放（尺寸范围 `340×360` 至 `720×960` 并自动受显示器工作区钳制），内容随窗口尺寸自适应（拉宽展示更长标的名称、拉高展示更多自选股行）。
- 标准模式自定义窗口尺寸与缩放后的坐标经防抖持久化写入本地 SQLite（退出或切入极简模式前自动刷盘），重启及在标准/极简模式间往返切换后自动恢复。
- 极简模式继续保持固定紧凑尺寸（`320×212`）且禁止缩放，不污染标准模式自定义尺寸。

### Docs & Specs
- 新增轻量规范 [`docs/specs/hud-resizable-standard-mode.md`](docs/specs/hud-resizable-standard-mode.md)，并登记至 `docs/specs/README.md`。

## [0.1.4] - 2026-11-26

### Fixed
- 修复未配置同花顺 API Key 时，自选股搜索降级至东方财富与腾讯公开接口后将沪深场内 ETF/LOF（如 `588170`、`510300`、`159915`、`161005`）全部过滤导致无法搜到与添加的问题，同时继续排除无盘中分时的场外开放式基金与非沪深标的。
- 修复场内 ETF/LOF 价格在 HUD、自选管理列表、详情头部与分时图 Tooltip/右轴被截断为 2 位小数的问题，现按沪深场内基金代码规则保留 3 位小数展示。
- 补全自选股搜索无匹配结果时的空态提示，并新增搜索结果「场内基金」标签标识。

### Docs & Specs
- 新增轻量规范 [`docs/specs/watchlist-etf-search-fallback.md`](docs/specs/watchlist-etf-search-fallback.md)，同步更新 `docs/specs/README.md` 与 `docs/DATA_SOURCES.md` 公开搜索过滤口径说明。

## [0.1.3] - 2026-11-25

### Changed
- 优化双端打包配置，Windows 发行产物切换为便携 `.zip`，CI 构建时自动同步 Git Tag 版本号，并新增自定义应用图标。

## [0.1.2] - 2026-11-25

### Fixed
- 修复 Tag 触发 GitHub Actions 构建时 `electron-builder` 隐式尝试发布导致的 CI 失败问题。

## [0.1.1] - 2026-11-25

### Fixed
- 修复 `TrayManager` 点击行为单测在 macOS CI 环境下的平台差异问题。

## [0.1.0] - 2026-11-25

### Added
- 首个完整版本发布：完成 Phase 0–6 核心能量看板、混合双源采集调度、Electron 暗色悬浮窗 HUD（含极简模式）、详情双图、系统托盘与老板键、盘后复盘与收盘集合竞价校准、Windows / macOS 双平台打包工作流及旧目录数据平滑迁移。
