# 技术架构与开发指南（ashare-volpulse）

本文档面向开发者与进阶用户，说明 `ashare-volpulse` 的技术栈、架构分工、金融计算口径、数据源与降级策略、安全凭据机制、本地开发测试以及双端打包发布流程。

---

## 1. 技术栈与运行时约束

| 层级 | 选型与核心约束 |
| --- | --- |
| **桌面外壳** | Electron 45（纯桌面双态窗口 + 系统托盘，无独立浏览器 Web 页面） |
| **语言与界面** | TypeScript + React 19 + ECharts 6（按需引入 + 单实例复用增量 `setOption`） |
| **本地持久化** | Electron 内置 `node:sqlite`（滚动保留近 30 个交易日，**零 MSVC / `node-gyp` C++ 编译依赖**） |
| **进程隔离** | `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；渲染进程通过 `src/preload/index.ts` 类型安全 `contextBridge` IPC 通信 |
| **凭据加密** | Electron 45 异步 `safeStorage` API（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync`）→ Windows DPAPI / macOS Keychain |

---

## 2. 进程分工与核心模块

- **纯领域引擎（`src/core/`，零 Electron / DOM / 网络依赖）**：
  - `tradingClock.ts`：A 股交易阶段识别、`11:30–13:00` 午休折叠、`minuteIndex` (`0..239`) 映射与时间标注。
  - `marketAggregator.ts`：沪深两市总成交额聚合、双边时间对齐与单边缺失显式降级。
  - `energyEngine.ts`：对比基线同期线性插值、多日分时占比 + 剩余时段贝叶斯收缩全天预测、滚动边际量比与 OLS 趋势斜率。
  - `baselineEngine.ts`：可选对比基线口径（`上一交易日` 默认 / `近 5 日同期均值`）构建与元信息/文案统一解析，严格排除残缺日、`399006.SZ` 跨源混算与单边缺失两市样本日，并保持 `prevSeries` 昨日真实价格不受覆盖。
  - `alertEngine.ts`：`09:30–09:34` 冷启动保护、全局与单股覆写阈值判定、按 `(symbol, direction)` 冷却去重。
  - `thresholdAlertEngine.ts`：两市累计成交额里程碑、两市全天预测高低（`10:00` 解禁，区分开盘前在线观察与 `10:00` 后中途启动/热改）、受管指数与自选股价格上破/下破（最多 4 位小数兼容 ETF/LOF）及涨跌幅阈值提醒；确定性 `ruleKey` 当日单次状态机（`UNSEEN → ARMED → TRIGGERED / SATISFIED`）、盘中重启水合与连续竞价守卫。
- **主进程（`src/main/`）**：
  - **行情调度（`scheduler/`）**：盘中高频批量快照与分时补齐、自适应指数退避、主备切源恢复探测、盘后收盘集合竞价（`15:00:15` 与 `15:02:00`）终态校准，以及新落盘通知。
  - **独立复盘回放（`replay/`）**：`DayReplayEngine` 负责逐帧推演并支持命令行 `--replay`；`InteractiveReplayController` 一次性预计算 `09:25 → 15:00` 全天 241 帧快照，支持毫秒级确定性 `Seek`、倍速播放、临时参数试调与一键应用至实盘，并支持防前视（anti-look-ahead）插件分钟级近似回测与 `computeGeneration` 竞态保护；与实盘轮询、HUD、实盘 `alert_events` 及系统通知完全隔离。
  - **单文件 JS 插件系统（`plugins/`、`storage/pluginSecretStore.ts`）**：采用 Electron `utilityProcess` 独立子进程（`out/main/pluginWorker.js`，懒启动）与 `PluginWorkerTransport` 抽象实现稳定性隔离（非安全沙箱），支持两阶段防 TOCTOU 源码预览确认导入、一次性短生命周期校验子进程、本地文件 SHA-256 篡改确认、单插件 150ms 连续 3 次熔断与 500ms 死循环看门狗自动重启摘除、实盘 0ms 非阻塞单飞评估、独立增量 `PLUGIN_OVERLAYS_UPDATED`（仅详情窗）/`PLUGIN_BADGES_UPDATED` 推送，以及 `plugin-secrets.enc` 独立 `safeStorage` 加密与日志 `[REDACTED]` 脱敏（协议见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts) 与 [`docs/PLUGIN_GUIDE.md`](PLUGIN_GUIDE.md)）。
  - **桌面窗口与托盘（`windows/`、`tray/`、`alerts/`、`cleanup/`）**：双态悬浮窗与全局界面缩放管理（支持 `85%–150%` 原生 `setZoomFactor` 全局缩放并联动窗口边界；标准模式按基准 `340×360`–`720×960` 随倍率动态调整边界并支持自由缩放与防抖持久化，极简模式按基准 `320×212` 随倍率等比联动防裁切；Windows 下详情浮层打开时驻留任务栏、收起或老板键隐藏后不残留，HUD 保持不占任务栏）、系统托盘生命周期加固（`TaskbarCreated` 自动恢复与无托盘兜底）、全局老板键、多通道告警派发，以及跨平台应用内全量卸载清理。
- **渲染进程（`src/renderer/`）**：
  - `hud/`：暗色半透明紧凑 HUD（标准模式 / 极简模式），遵循 A 股红涨绿跌视觉规范。
  - `detail/`：详情浮层窗口，包含「分时能量」双图（含插件叠加线/参考线/点位标注）、`ReplayConsolePanel` 独立「复盘回放」控制台（含可折叠「插件回放」调参面板）、「自选股」管理（含单股急缩放覆写与价格/涨跌幅阈值配置）、「异动事件流」（多态急缩放/阈值/插件信号筛选与已读未读管理）与「设置」页（含独立「阈值提醒」与「插件扩展」管理子页）。
  - `audio/`：基于 Web Audio 的急放 / 急缩 / 阈值提醒区分短提示音（支持实盘静音与回放独立静音开关）。

---

## 3. 大盘口径与核心算法

### 3.1 大盘成交额防重复累加口径

| 展示对象 | 标准代码 (`thscode`) | UI 口径角标 | 说明 |
| --- | --- | --- | --- |
| **沪深两市总成交额** | `000001.SH` + `399106.SZ` | `两市全市场` | 沪市全市场（含科创板）+ 深市全市场（含创业板），**不含北证**，绝不直接叠加各指数 |
| 上证指数 *(默认开启，可关闭)* | `000001.SH` | `全市场` | 沪市全市场成交额（关闭展示不影响顶部两市总成交额聚合） |
| 深证成指 *(默认开启，可关闭)* | `399001.SZ` | `全市场` | 实测四源均返回深市全市场成交额（同 `399106.SZ`） |
| 创业板指 *(默认开启，可关闭)* | `399006.SZ` | `全市场` | 腾讯/新浪口径等于创业板全市场（同 `399102.SZ`） |
| 科创综指 *(默认开启，可关闭)* | `000680.SH` | `全市场` | 实测四源均返回科创板全市场成交额 |
| 上证50 / 沪深300 / 中证1000 / 科创50 *(默认关闭，可开启)* | `000016.SH` / `000300.SH` / `000852.SH` / `000688.SH` | `成分股` | 各宽基成分股成交额，按需开启，不参与两市总成交额累加 |

### 3.2 核心量能与告警公式

大盘聚合、指数与所有自选股（含沪深场内 ETF/LOF）共用 `src/core/` 下的同一套纯领域引擎：

- **同分钟累计对比（支持「上一交易日」默认 / 「近 5 日同期均值」可选）**：
  - 默认沿用**上一交易日同一分钟**（`prev_day`），保持既有文案、告警格式与回放基线完全不变；
  - 切换为**近 5 日同期均值**（`avg_5d`）后，仅读取本地 SQLite 最近最多 `5` 个完整 `240` 分钟历史交易日（不新增网络请求、不对残缺日补零或插值；`09:25` 竞价均值锚点仅在全部样本日均存在有效竞价时计算且不超过首分钟均值，否则置 `null`；两市均值要求 `000001.SH` 与 `399106.SZ` 双边完整；`399006.SZ` 严格按当前生效行情所属口径组 `tx_sina` / `em_hithink` 过滤同源历史日）；
  - 可用完整日为 `2–4` 日时按实际天数 $N$ 求平均并统一标注「较近 $N$ 日同期」（满 5 日标注「较近 5 日同期」）；不足 `2` 日时该标的自动回退上一交易日并显式标注「基线回退：上一交易日」；有效均值基线 $\ge 2$ 日时即使上一交易日残缺或缺失亦不误降级或阻断告警；
  - 均值基线经独立 `baselineSeries` / `baselineMeta` 字段传递，严禁覆盖 `prevSeries` 中的昨日真实分时价格（保障复盘昨收推导与量价四象限准确）；盘中未闭合分钟仍按已过秒数 $s/60$ 线性插值对齐，同比偏离默认 $\ge +5\%$ 判放量、$\le -5\%$ 判缩量。
- **全天预测成交额（多日分时占比 + 剩余时段贝叶斯收缩）**：
  - 继续独立使用本地 SQLite 最近最多 `10` 个历史完整交易日计算平均分钟累计占比 $\bar{w}(t)$（不足时自动回退已有天数 / 昨日），**不受对比基线开关影响**；
  - 将全天拆分为「已成交部分 + 剩余时段预测」，按置信权重 $\alpha(t)=\frac{\bar{w}(t)}{\bar{w}(t)+\lambda}$（默认 $\lambda=0.12$）平滑收缩剩余时段倍率，消除开盘前几分钟高/低开带来的预测剧烈失真，同时保证平量无偏、收盘零误差。
- **滚动边际量比与趋势斜率**：
  - 计算最近 $W$ 分钟（`3 / 5 / 10` 可选）边际成交额相对当前对比基线同一 $W$ 分钟的区间倍数 $M_W(t)$ 与偏离 $D_W(t)=(M_W(t)-1)\times 100\%$（自动剔除 `09:25` 集合竞价干扰，早盘与尾盘量纲完全一致，消除午后大基数钝化）；
  - 对最近 $W$ 个连续时刻的 $D_W(k)$ 做 OLS 线性回归得到边际趋势斜率 $S_W(t)$（单位：百分点/分钟）；
  - `09:30–09:34` 冷启动保护不触发斜率告警；默认急放 $S_W \ge +3.0\%/\text{分}$ 且 $M_W \ge 1.5\text{x}$，急缩 $S_W \le -3.0\%/\text{分}$ 且 $M_W \le 0.65\text{x}$，同标的同方向默认 `5` 分钟冷却防刷屏。
- **阈值提醒与多态告警通道**：
  - 支持沪深两市累计成交额里程碑（最多 20 档，亿元输入、内部换算人民币元比较）、两市全天预测高低阈值（`10:00` 解禁），以及受管指数与自选股价格上破/下破（保留 4 位小数兼容场内 ETF）与涨跌幅提醒；每条 `ruleKey` 每日最多触发一次，主进程启动与切日时从 `alert_events` 水合已触发规则；
  - 严格独立于顶层 `status.degraded`（避免无同花顺 API Key 触发 `calendarDegraded` 时阻断提醒），仅依据 `!status.stale` 与目标标的自身快照有效性在连续竞价时段判定；
  - 阈值事件写入多态 `alert_events`（参与 30 交易日滚动清理），同步驱动系统原生通知、HUD 方向分色呼吸高亮、区分音色提示音与事件流筛选；分时图下图的边际量比异动散点仅渲染急放/急缩（`VOLUME_SLOPE`）事件。
- **真实数据完整性**：上游缺失、跨源口径冲突或分钟序列存在缺口时，界面显式标注降级/陈旧标识，绝不对缺失成交额补零，绝不用模拟数据冒充实盘行情。

---

## 4. 数据源策略与安全卫生

### 4.1 各数据源职责总览

| 数据源 | 适配器 | 核心职责 | 特点与边界 |
| --- | --- | --- | --- |
| **腾讯财经** (`tencent`) | `tencentProvider.ts` | **主力快照源** + **主力 1 分钟分时源** + 搜索兜底 | 高频稳定、延迟低；与新浪在全标的（含 `399006.SZ`）成交额口径 100% 一致；`day/query` 单次返回近 5 个交易日 1 分钟数据 |
| **新浪财经** (`sina`) | `sinaProvider.ts` | **快照第一备源** + 交易日历降级开市探测 | 高频稳定且与腾讯口径完全一致，支持无缝热切换；公开接口无 1 分钟成交额分时，不参与分时补齐 |
| **东方财富** (`eastmoney`) | `eastmoneyProvider.ts` | **1 分钟分时第一备源** + 搜索第一备源 + `399006.SZ` 口径对齐 | `push2his` 支持近 5 日 1 分钟增量成交额；公开搜索支持沪深个股与场内 ETF/LOF；因 `push2` 高频快照会断连，**不接入**实时快照轮询 |
| **同花顺 Fuyao** (`hithink`) | `hithinkProvider.ts` | **权威交易日历** + **权威标的搜索** + **快照紧急低频兜底** | 需配置 API Key；受 `code=4001` 动态限流约束，严禁高频轮询；无历史分钟线接口；快照不返回中文名且 `399006.SZ` 口径与腾讯/新浪存在差异 |
| **自定义 HTTP 数据源** (`custom`) | `customHttpProvider.ts` | **按能力可插拔主源**（快照 / 分时 / 日历 / 搜索） | 默认关闭；对接用户自建 HTTP JSON 服务（协议见 [`docs/CUSTOM_PROVIDER.md`](CUSTOM_PROVIDER.md)），Bearer Token 走 `safeStorage` 加密；异常时自动退避并平滑回退内置源 |

### 4.2 优先级与降级链路

| 业务职责 | 优先级与降级链路 | 触发条件与恢复策略 |
| --- | --- | --- |
| **盘中高频批量实时快照**<br>（默认 3s，可配 3–15s） | **腾讯财经** `qt.gtimg.cn`<br>→ **新浪财经** `hq.sinajs.cn`<br>→ **同花顺 Fuyao**（仅配置 Key 时，强制降频 ≥ 15s） | 遇限流（429/403）**立即切源**，或连续失败 **3 次**切源；失败期间指数退避翻倍（上限 30s），切源后立即补拉一次。切离主源后每 **5 分钟**探测腾讯健康状态，恢复即切回；滞留同花顺时同步探测新浪。若切至同花顺，对 `399006.SZ` 禁止混写跨口径快照并尝试通过东财分时重拉对齐。 |
| **近 5 日 1 分钟分时补齐**<br>（启动 / 盘前 / 缺口 / 新增自选） | **本地 SQLite 缓存**<br>→ **腾讯财经** `day/query`（近 5 日）<br>→ **东方财富** `push2his trends2`（近 5 日） | 优先读取本地缓存；仅在昨日不足 240 根、今日有缺口或缺少竞价锚点时联网补齐（并发度 2、间隔 150ms、单标重试冷却 120s），并将同次返回的近 5 日完整落盘（零额外请求）。双源均失败时标注降级，绝不补零。 |
| **交易日历**<br>（开市判定与上一交易日） | **SQLite 当日缓存**<br>→ **同花顺 Fuyao** `/api/a-share/calendar/trading-days`<br>→ **SQLite 旧缓存**<br>→ **公开源降级推断** | 每日首次启动同步 1 次并缓存。无 Key 或日历异常时，由公开分时日期与工作日 `09:15–15:10` 快照探测自动判断休市/开市，界面同步标注日历降级态。 |
| **自选股搜索与代码消歧** | **同花顺 Fuyao** `/api/meta/tickers/search`<br>→ **东方财富** `searchapi` 联想<br>→ **腾讯财经** `smartbox` | 未配置 Key、请求异常或返回为空时自动顺次降级；公开联想同时覆盖沪深 A 股、指数与沪深场内 ETF/LOF（排除无盘中分时的场外基金）。 |

### 4.3 不配置同花顺 API Key 时的运行说明

- **同花顺 API Key 为完全可选配置**：不配置 Key 时仍可正常完成盘中 3 秒实时快照（腾讯 + 新浪热备）、近 5 日 1 分钟分时补齐（腾讯 + 东财热备）、两市总成交额聚合、放缩量/斜率/预测计算、桌面告警、独立复盘回放与自选股管理。
- **差异仅在于两项**：交易日历自动改走公开分时与开盘窗快照探测推断（状态栏提示 `inferred_degraded`）；极端情况下若腾讯与新浪快照同时不可用，无第三层同花顺 15s 紧急兜底。

### 4.4 同花顺 Fuyao API 接入与安全卫生

- **官方仓库与后台**：[HiThink-Tech/Financial-API](https://github.com/HiThink-Tech/Financial-API) · [同花顺 Fuyao 管理后台](https://fuyao.aicubes.cn/admin)
- **API Key 读取优先级**（严禁写入代码、Git、URL 查询参数或日志）：
  1. 软件内设置页异步 `safeStorage` 加密存储（保存后立即清空输入框，永不回显明文；保存后即时重载权威交易日历）；
  2. 环境变量 `HITHINK_FINANCE_API_KEY`；
  3. 用户级 `credentials.env`：Windows `%APPDATA%\hithink-finance\credentials.env`、macOS `~/Library/Application Support/hithink-finance/credentials.env`。
- **本地留存**：使用 Electron 内置 `node:sqlite` 滚动保留近 **30 个交易日** 数据，存放在系统 `%APPDATA%\ashare-volpulse\`（Windows）或 `~/Library/Application Support/ashare-volpulse/`（macOS）目录。
- **Windows 原生通知激活器与开始菜单快捷方式机制**：Windows 端虽为免安装 `.zip` 分发且应用业务代码未主动创建快捷方式，但 Electron 45 底层 `windows_toast_activator` 在首次触发原生系统通知时，会自动在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\A股能量看板.lnk` 生成带 `AppUserModel.ID`（`com.asharevolpulse.app`）与 `ToastActivatorCLSID` 的快捷方式，并在 `HKCU\Software\Classes\CLSID\{...}` 注册 `Electron Notification Activator` COM 激活器（均位于当前用户态，无需管理员权限）。
- **应用内全量卸载清理（`src/main/cleanup/`）**：设置页与系统托盘右键菜单均提供二次确认全量清理入口。执行时先停止采集/回放并关闭 SQLite 连接，取消开机自启，在 Windows 下校验快捷方式归属并按三重条件精准删除本应用 CLSID / `AppUserModelId` / `Run` 注册表项（严禁误删其他 Electron 应用），删除 SQLite 主库（含 `-wal` / `-shm`）与 `hithink-key.enc`，再通过分离式短生命周期后台命令在进程退出释放文件锁后清空 `userData` 目录；全程严禁触碰全局 `hithink-finance/credentials.env` 与程序本体目录。

---

## 5. 目录结构

```text
ashare-volpulse/
├── docs/
│   ├── USER_GUIDE.md             # 面向终端用户的完整功能使用说明
│   ├── CUSTOM_PROVIDER.md        # 自定义 HTTP 数据源（v1）开发者接入文档
│   ├── PLUGIN_GUIDE.md           # 单文件 JS 插件系统（v1）开发者指南与示例
│   ├── plugin-sdk/               # 零依赖插件 TypeScript 类型定义（volpulse-plugin.d.ts）
│   ├── ARCHITECTURE.md           # 本文档（技术栈、算法口径、数据源与开发指南）
│   ├── PLAN.md                   # 权威实施计划、领域规范与数学公式
│   ├── DATA_SOURCES.md           # 数据源实测调研、口径核验与限流预算
│   ├── images/                   # 功能界面截图
│   └── specs/                    # 分阶段 Spec 与独立 Feature Spec
├── examples/
│   └── plugins/                  # 官方单文件 JS 示例插件（VWAP 做T、飞书告警转发）
├── scripts/
│   ├── ensure-electron.mjs       # 启动前自动校验并经镜像补全 Electron 二进制（防 Error: Electron uninstall）
│   ├── spike-data-sources.mjs    # 数据源可用性与限流探针脚本
│   ├── verify-replay.mjs         # 本地真实录制交易日离线回放校验脚本
│   ├── package-app.mjs           # Windows / macOS 双端打包脚本
│   └── extract-changelog.mjs     # 从 CHANGELOG.md 提取 Release 说明脚本
├── src/
│   ├── shared/                   # 共享类型、IPC 契约、常量、图表数据构建、序列守卫、插件协议/净化器/数学 helpers
│   ├── core/                     # 纯 TypeScript 领域引擎（时钟、聚合、量能预测、告警）
│   ├── main/                     # Electron 主进程
│   │   ├── providers/            # 腾讯 / 新浪 / 东财 / 同花顺 / 自定义 HTTP 适配器
│   │   ├── plugins/              # 独立插件子进程（实盘常驻 + 回放按需）、防 TOCTOU 导入、信号门控与看门狗宿主
│   │   ├── scheduler/            # 自适应分层轮询与非阻塞单飞插件调度器
│   │   ├── replay/               # 全天回放引擎（--replay）与独立回放控制器（InteractiveReplayController）
│   │   ├── storage/              # node:sqlite 持久层、配置/自选股服务、异步 safeStorage 密钥库与插件密钥库
│   │   ├── windows/              # HUD / 详情浮层几何定位与双态窗口管理
│   │   ├── tray/                 # 动态系统托盘（含容错重试）与全局老板键管理
│   │   ├── alerts/               # 多通道告警派发器（落库 + 系统通知 + IPC + 插件 onAlert 转发）
│   │   └── cleanup/              # 跨平台应用内全量卸载清理（快捷方式、注册表、SQLite、插件目录与 userData）
│   ├── preload/                  # contextBridge 类型安全桥接
│   └── renderer/                 # React + ECharts 渲染进程（HUD、详情双图、回放控制台、插件设置页、提示音）
├── tests/                        # Vitest 单元测试（core / providers / scheduler / storage / shell / replay / main / shared / renderer / scripts）
├── electron-builder.yml          # Windows / macOS 打包配置
└── package.json
```

---

## 6. 本地开发、测试与打包发布

### 6.1 环境要求
- Windows 10 / 11（x64）或 macOS 12+（Apple Silicon `arm64` / Intel `x64`）
- Node.js 22+（推荐 Node 24/26，无需安装 Visual Studio / MSVC）

### 6.2 常用命令

```bash
# 安装依赖（零本地 C++ 编译；国内网络建议附带 Electron 镜像加速首次安装）
# Windows PowerShell:
#   $env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'; npm install
# macOS / Linux:
#   ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
npm install

# 若新环境跳过 postinstall 或 Electron 二进制缺失，可手动执行补全（dev/preview 也会自动检查）
npm run ensure:electron

# 启动本地开发模式（含 HMR；自动检查并补全缺失的 Electron 二进制）
npm run dev

# TypeScript 严格类型检查（主进程 + 渲染进程）
npm run typecheck

# 运行全套 Vitest 单元测试
npm run test

# 构建 Electron 生产产物（out/）
npm run build

# 打包 Windows 便携解压版 .zip（自动同步最新 git tag 版本，输出至 release/）
npm run package:win

# 打包 macOS Apple Silicon + Intel 安装包 .dmg（需在 macOS 下执行）
npm run package:mac
```

> **新环境排障：`Error: Electron uninstall`**
>
> 该报错表示 `node_modules/electron/path.txt` 或 `node_modules/electron/dist/` 缺失（通常因为本机 npm 开启了 `ignore-scripts=true`，或首次 `npm install` 直连 GitHub 下载 Electron 二进制超时/中断）。
> - 项目已在 `npm run dev` / `npm run preview` 前挂载 [scripts/ensure-electron.mjs](../scripts/ensure-electron.mjs) 自动检测并通过国内镜像补全；
> - 如需单独修复，直接执行 `npm run ensure:electron`（或手动运行 `$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'; node node_modules/electron/install.js`）。
> - 为避免影响 npm 11 告警及海外 GitHub Actions CI 下载，仓库刻意不在 `.npmrc` 中硬编码 `electron_mirror`。

### 6.3 开发态命令行全天回放验证

除了桌面端详情浮层内置的「复盘回放」控制台，开发与测试阶段也可通过命令行离线或启动全窗口回放校验：

```bash
# 方式 1：只读离线全天回放校验脚本（默认读取 %APPDATA%\ashare-volpulse\ashare-volpulse.sqlite；支持 --baseline prev_day|avg_5d）
npm run verify:replay
node scripts/verify-replay.mjs --db <sqlite路径> --date 2026-11-24 --baseline avg_5d

# 方式 2：以命令行 --replay 模式启动 Electron 全窗口加速回放指定交易日
npm run build
npx electron . --replay 2026-11-24 --replay-step-ms=100
```

### 6.4 双平台自动发布（GitHub Release）

项目已配置 [.github/workflows/release.yml](../.github/workflows/release.yml)，更新 [CHANGELOG.md](../CHANGELOG.md) 后推送 `v*` 格式标签，即可并行构建 Windows（x64 免安装 `.zip`）与 macOS（`arm64` / `x64` `.dmg`），自动提取对应版本更新日志并附带 `SHA256SUMS.txt` 发布至 GitHub Release：

```bash
git tag v0.1.7
git push origin v0.1.7
```

---

## 7. 相关权威文档

- 终端用户完整功能说明：[docs/USER_GUIDE.md](USER_GUIDE.md)
- 自定义 HTTP 数据源接入指南（v1）：[docs/CUSTOM_PROVIDER.md](CUSTOM_PROVIDER.md)
- 权威实施计划与数学定义：[docs/PLAN.md](PLAN.md)
- 数据源实测调研与限流报告：[docs/DATA_SOURCES.md](DATA_SOURCES.md)
- 分阶段与 Feature 规格索引：[docs/specs/README.md](specs/README.md)
- 版本更新历史：[CHANGELOG.md](../CHANGELOG.md)
