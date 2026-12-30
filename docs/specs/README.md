# Phase Specs

由 [`docs/PLAN.md`](../PLAN.md) 拆分出的分阶段轻量 Spec。按顺序实施，每个阶段的 Acceptance Criteria 全部通过后再进入下一阶段。公式、代码口径、表结构以 `PLAN.md` 为准；数据源细节以 `docs/DATA_SOURCES.md`（Phase 0 产出）为准。

| 阶段 | Spec | 依赖 |
| --- | --- | --- |
| 0 | [数据源实测与运行时可行性探针](phase-0-data-source-spike.md) | — |
| 1 | [工程脚手架、本地持久化与凭据层](phase-1-scaffold-storage-secrets.md) | 0 |
| 2 | [纯 TypeScript 核心领域引擎](phase-2-core-engine.md) | 1 |
| 3 | [混合双源采集与自适应调度](phase-3-collector-scheduler.md) | 0、1、2 |
| 4 | [Electron 桌面外壳与告警通道](phase-4-desktop-shell.md) | 3 |
| 5 | [HUD 与详情看板界面](phase-5-dashboard-ui.md) | 4 |
| 6 | [全天回放验证与 Windows 便携版打包](phase-6-replay-packaging.md) | 5 |

## Feature Specs

| 功能 | Spec | 状态 |
| --- | --- | --- |
| 桌面悬浮窗极简模式 | [桌面悬浮窗极简模式](hud-minimal-mode.md) | 已确认 |
| 无 API Key 搜索添加场内 ETF/LOF | [无同花顺 API Key 时支持搜索并添加沪深场内 ETF/LOF](watchlist-etf-search-fallback.md) | 已确认 |
| 标准模式悬浮窗拖动缩放 | [标准模式悬浮窗拖动缩放与窗口自适应](hud-resizable-standard-mode.md) | 已确认 |
| 独立复盘回放控制台 | [独立复盘回放控制台](interactive-replay-console.md) | 已确认 |
| 应用内全量卸载清理与详情窗任务栏驻留 | [应用内全量卸载清理、文档说明与 Windows 详情窗任务栏驻留](uninstall-cleanup-and-detail-taskbar.md) | 已确认 |
| 应用内自动更新 | [应用内自动更新（GitHub Release 检查、断点续传与平台更新）](app-auto-update.md) | 已确认 |
| 全局界面缩放（方案 A） | [界面缩放（方案 A：原生整体缩放与窗体边界联动）](ui-zoom-scaling.md) | 已确认 |
| 全量审查缺陷修复与加固 | [全量审查缺陷修复与稳定性加固](audit-bugfixes-and-hardening.md) | 已确认 |
| 技术债治理：大模块拆分与回放回归基线 | [大模块拆分与真实交易日回放回归基线](tech-debt-module-split-and-replay-fixtures.md) | 已确认 |
| v0.3 对比基线可选 | [能量对比基线可选：上一交易日 / 近 5 日同期均值](multi-day-baseline.md) | 已确认 |
| v0.3 量价四象限 | [量价四象限徽章](volume-price-quadrant.md) | 已确认 |
| v0.3 阈值提醒 | [阈值提醒：两市成交额里程碑与个股价格/涨跌幅提醒](threshold-alerts.md) | 已确认 |
| 设置页面子页面拆分 | [设置页面子页面拆分](settings-subpages.md) | 已确认 |
| 自定义 HTTP 数据源 | [自定义 HTTP 数据源](custom-http-provider.md)（[接入文档](../CUSTOM_PROVIDER.md) · [实施计划](custom-http-provider-plan.md)） | 已实现 |
| 单文件 JS 插件系统 | [单文件 JS 插件系统](plugin-system.md)（[协议类型](../plugin-sdk/volpulse-plugin.d.ts) · [开发指南](../PLUGIN_GUIDE.md) · [实施计划](plugin-system-plan.md)） | 已实现 |
