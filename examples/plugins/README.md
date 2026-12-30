# 官方单文件 JS 插件示例集（`examples/plugins/`）

本目录收录 4 个开箱即用的单文件示例插件，完整覆盖 `ashare-volpulse` 插件系统 v1 的全部核心能力（ESM/CJS 双模块格式、5 种声明式配置控件、全局与单标的覆写、加密密钥、图表叠加与标注、HUD 胶囊、`09:25` 集合竞价信号、实盘告警外发、定时任务与复盘回放）。

> 完整协议与使用说明见 [`docs/PLUGIN_GUIDE.md`](../../docs/PLUGIN_GUIDE.md)，零依赖 TypeScript 类型定义见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../../docs/plugin-sdk/volpulse-plugin.d.ts)。

## 示例清单

| 文件 | 模块格式 | 实盘 | 复盘 | 演示重点 |
| --- | :---: | :---: | :---: | --- |
| [`vwap-t-trade.js`](vwap-t-trade.js) | ESM | ✅ | ✅ | 自选股分时均价线（VWAP）与上下偏离轨叠加、`perSymbol` 单股持仓成本参考线、做T低吸/高抛信号与主图 `chartMarker`、自选股 HUD 胶囊 |
| [`feishu-webhook-forwarder.js`](feishu-webhook-forwarder.js) | ESM | ✅ | ❌ | `onAlert` 订阅全系统实盘告警、`type: 'secret'` 加密保存飞书 Webhook URL、`fetch` 外发推送与 `node:fs` 写入每日本地日志 |
| [`market-auction-pulse.js`](market-auction-pulse.js) | ESM | ✅ | ✅ | `scope: ['market_total', 'indices']`、`09:25` 集合竞价信号（`allowAuctionSignals: true` + `oncePerDay: true`）、`select` / `string` / `number` / `boolean` 控件、`calcMa` 副图均线叠加与 `calcVolumePriceQuadrant` 指数胶囊 |
| [`lifecycle-schedule-report.cjs`](lifecycle-schedule-report.cjs) | CJS | ✅ | ❌ | CommonJS `module.exports` 写法、`onInit` / `onDayStart` / `onConfigChange` / `onSchedule` / `onDispose` 完整实盘生命周期、`ctx.state`（跨日重置）vs `ctx.store`（跨日保留）、定时写入 JSONL 简报到 `ctx.dataDir` |

## 3 步试用任意示例

1. 打开应用 **「详情浮层 → 设置 → 插件扩展」**，点击右上角 **「+ 导入 .js 插件」**。
2. 选择本目录下的任意 `.js` / `.cjs` 文件，在零执行静态预览弹窗中审阅源码与 SHA-256 指纹后点击 **「确认信任并安装」**。
3. 展开插件卡片中的 **「配置参数」** 按需调整参数或加密密钥（支持复盘的示例可先前往 **「复盘回放 → 插件回放」** 回测历史交易日效果，再用于盘中实盘）。

> 打包分发版中，本目录位于应用安装目录的 `resources/examples/plugins/` 下，可直接通过导入文件选择器选取。
