# 自定义 HTTP 数据源（Custom HTTP Provider）

## Goal

当前 `ashare-volpulse` 内置了免费公开行情源（腾讯、新浪、东财）与同花顺 Fuyao 辅助源，能够满足开箱即用的看盘需求；但部分具备自有行情通道（如券商本地网关桥接、量化终端数据服务、自建行情库或私有代理）的用户希望无缝接入自有数据源，同时不修改开源客户端源码、不维护分叉分支。

完成后，应用将在开源版本中原生提供**标准化的自定义 HTTP 数据源（Custom HTTP Provider）**能力（默认关闭，对未启用用户零影响）：
- 对外提供清晰、跨语言的 HTTP JSON 协议规范（[`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md)），覆盖**实时快照、多日 1 分钟分时基线、交易日历与标的搜索**四类核心能力；
- 在「设置 → 数据与系统」子页公开提供自定义数据源配置卡片、加密认证 Token 管理、一键连接与协议探测、以及协议文档直达入口；
- 支持运行时保存后**无需重启热生效**，按能力声明接管主源，并在自定义源异常时自动平滑降级到内置公开源，兼顾专业用户扩展性与开源版默认稳定性。

## Behavior

**设置页公开配置入口（「设置 → 数据与系统」）**
- 在「设置 → 数据与系统」子页新增「自定义 HTTP 数据源」配置卡片（默认关闭，位于「同花顺 Fuyao API Key」卡片下方或上方，并附带「查看协议文档」外部链接）。
- 配置表单包含以下项目：
  - **启用开关**：开启 / 关闭自定义 HTTP 数据源（默认关闭）；
  - **显示名称**：可选简称（最多 24 字符，默认 `自定义源`），用于 HUD 与详情页状态条展示；
  - **服务地址（Base URL）**：仅允许 `http://` 或 `https://` 协议，保存时自动去除尾部 `/` 与首尾空白；
  - **请求超时（ms）**：默认 `5000`，允许范围 `1000–30000`；
  - **能力启用勾选**：`实时快照 (snapshots)`、`1 分钟分时基线 (intraday)`、`交易日历 (calendar)`、`标的搜索 (search)`；连接测试成功后支持一键按服务端 `/v1/health` 返回的 `capabilities` 同步勾选状态；
  - **创业板指 (`399006.SZ`) 口径组**：默认 `独立口径 (custom)`，可选 `与腾讯/新浪一致 (tx_sina)` 或 `与东财/同花顺一致 (em_hithink)`，连接测试时可展示服务端声明值供参考；
  - **可选认证令牌（Bearer Token）**：独立密码输入框（通过 Electron `safeStorage` 加密落盘到独立凭据文件，状态区仅展示「已配置 / 未配置」，支持「保存令牌」「清除令牌」，绝不回显明文）。
- **未保存草稿与安全卫生**：
  - 遵循 [`docs/specs/settings-subpages.md`](settings-subpages.md) 规则：URL、显示名、超时、能力勾选与口径组等普通表单草稿在切换设置子页时完整保留，并点亮「数据与系统」子导航未保存提示点；
  - **认证 Token 明文输入框例外**：保存后立即清空，且切换设置子页或关闭设置页时立即清空，绝不跨页留存明文。

**连接测试与协议自检**
- 点击「连接测试」时，即使当前表单尚未点击「保存」，也允许使用表单中的草稿 `baseUrl`、`timeoutMs` 以及（新输入的或已保存的）Token 发起一次真实 `GET /v1/health` 探测。
- 测试结果区清晰展示：
  - 连通状态、延迟（ms）、服务端协议版本（须为 `"1"`）、服务端自报名称；
  - 服务端声明支持的 4 项能力徽标（`snapshots` / `intraday` / `calendar` / `search`）及 `cybScopeGroup`；
  - 失败时展示脱敏后的明确原因（如 URL 非法、连接被拒、超时、401 鉴权失败、协议版本不兼容），绝不泄露 Token 明文。

**按能力热切换与调度优先级**
- 保存配置并启用后，主进程即时热更新调度器，**无需重启应用**；关闭开关后立即切回默认内置数据源链路。
- 各能力的具体路由与降级链路如下（仅在开关为开启且对应能力已勾选时接管）：
  1. **批量实时快照（`snapshots`）**：
     - 启用：`CustomHttpProvider (primary)` → `TencentProvider (secondary)` → `HithinkProvider (emergency fallback)`；
     - 未启用：100% 维持既有 `Tencent → Sina → Hithink`。
  2. **多日 1 分钟分时基线（`intraday`）**：
     - 启用：`CustomHttpProvider (primary)` → `TencentProvider (secondary)`；
     - 未启用：100% 维持既有 `Tencent → Eastmoney`。
  3. **交易日历（`calendar`）**：
     - 优先级：SQLite 当日有效缓存 → **`CustomHttpProvider.fetchTradingDays()`（启用且勾选 `calendar` 时，标注 `calendarSource = 'custom'`）** → `HithinkProvider.fetchTradingDays()` → 旧缓存 / 公开分时与工作日探测推断；
     - 当用户新启用、修改 `baseUrl` 或变更 `calendar` 勾选并保存配置时，主动失效当日日历同步标记并触发一次即时日历重载，无需等待次日。
  4. **标的搜索（`search`）**：
     - 启用且勾选 `search` 时优先请求 `CustomHttpProvider.searchTickers()`，失败或抛出异常时自动回退至现有「同花顺 + 东财/腾讯兜底」搜索链路。

**领域一致性与故障保护**
- **今/昨同源保护**：强烈推荐并默认引导用户同时启用 `snapshots` 与 `intraday`，确保今日快照与历史分时同源。
- **创业板指 `399006.SZ` 防跨口径跳变**：
  - `resolveCybScopeGroup` 支持 `'custom'` 口径组（按用户配置或默认独立组 `'custom'`）；
  - 当 `399006.SZ` 的今日数据与昨日/近 5 日历史基线属于不同口径组时，沿用现有防跨口径保护与基线重对齐机制，杜绝凭空制造假放缩量。
- **严格边界校验**：`CustomHttpProvider` 对上游返回的 JSON 字段执行严格运行时校验（代码格式、有限数值、非负成交额、`minuteIndex ∈ [0, 239]`、日期格式、去重排序与缺失补算），非法响应转化为标准 `ProviderRequestError`，绝不污染内存态或 SQLite。
- **状态栏真实展示**：HUD 与详情页状态条在活跃源为 `'custom'` 时展示用户配置的 `displayName`（缺省 `自定义源`）；发生降级回内置源时即时切换为实际生效源名称（如 `腾讯财经`）。

**卸载与全量清理闭环**
- 自定义源的加密 Token 文件与 SQLite 中的配置项统一纳入「卸载与全量清理」的扫描预览与删除流程，确保全量清理后无残留凭据。

## Constraints

- **开源版零副作用**：默认配置 `enabled = false`；未启用时不得产生任何额外网络请求，不得改动内置 `Tencent / Sina / Eastmoney / Hithink` 的既有逻辑、口径或轮询预算。
- **协议纯中性**：开源代码、类型定义、文档、UI 文案与测试用例中**不得出现任何特定券商名称、专有 SDK 依赖或私有路径**。
- **纯领域引擎隔离**：`src/core/` 继续保持零 Electron、DOM、文件系统与网络 IO 依赖；仅扩展 `CybScopeGroup` 纯函数支持自定义口径组。
- **凭据安全卫生**：Token 必须经 `safeStorage` 加密落盘，严禁存入 SQLite、URL Query、日志、IPC 广播状态或错误消息；`sanitizeErrorText` 同步覆盖自定义 Token 脱敏。
- **零 MSVC 约束**：全部使用 Node.js / Electron 原生 `fetch` 与既有 `node:sqlite`，不引入任何原生 C++ 依赖。
- **严格符合协议规范**：客户端实现与错误语义必须与 [`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md) 逐条一致。

## Out of Scope

- 不在应用内启动、托管或执行用户配置的本地任意命令行进程（例如由 Electron 直接 `spawn` 外部 Python/Shell 脚本），避免引入命令注入风险与跨平台环境维护负担；桥接服务的进程启停由用户自行管理。
- v1 暂不提供 WebSocket / SSE 主动推流传输通道，统一采用标准 HTTP JSON 拉取协议（上游可在本地桥接内存中缓存推送快照供毫秒级 HTTP 读取）。
- 不支持配置多个自定义 HTTP 数据源同时轮询或复杂路由规则表（v1 仅支持单个自定义数据源配置）。
- 不把特定券商或第三方量化平台的桥接脚本放入本开源仓库。

## Acceptance Criteria

- **开源默认无感**：全新或升级安装后，自定义数据源默认关闭，所有既有单测与实盘/复盘链路零回归，不发出任何发往自定义源的请求。
- **协议文档完备**：[`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md) 完整定义 `health / snapshots / intraday / calendar / search` 五个端点的请求/响应契约、单位规范、分钟轴规范、错误处理与最小参考骨架，且设置页可直接跳转打开。
- **安全与清理闭环**：自定义认证 Token 仅经 `safeStorage` 加密存储，状态查询永不回传明文，错误文案自动脱敏，切换设置子页立即清空明文输入，且纳入卸载全量清理预览与删除。
- **能力接管与故障转移**：
  - 启用 `snapshots + intraday + calendar + search` 并对接本地 Mock HTTP 服务时，四类能力均正确命中自定义源，状态条显示自定义简称；
  - 模拟自定义源返回 `500` / `429` / 超时 / 非法 JSON 时，自动退避并无缝故障转移到内置源（快照切腾讯、分时切腾讯、日历切同花顺或推断、搜索切内置链路），恢复探测成功后平滑切回；
  - 模拟 `401/403` 时不重试并准确暴露鉴权错误。
- **热切换与创业板隔离**：在设置页启用、修改配置或关闭自定义源后，无需重启即可生效并按需触发日历/基线刷新；`399006.SZ` 的 `custom` 独立口径组在单测中验证能正确阻止与 `tx_sina` / `em_hithink` 历史基线跨口径混算。
- **验证门禁**：新增覆盖 `CustomHttpProvider` 契约解析/校验、Token 安全存储、调度器热切换与日历/快照/分时/搜索故障转移、创业板口径组以及设置页表单交互的 `vitest` 单元测试；`npm run typecheck`、`npm run test`、`npm run build` 全部通过。
