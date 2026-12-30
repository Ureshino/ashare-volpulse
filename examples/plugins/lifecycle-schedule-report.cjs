const fs = require('node:fs/promises');
const path = require('node:path');

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
module.exports = {
  apiVersion: 1,
  id: 'community.lifecycle-schedule-report',
  name: '盘中量能定时简报(CJS)',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description:
    'CommonJS 格式与完整实盘生命周期示范：按固定周期将两市量能摘要追加写入插件私有数据目录（JSONL），演示 ctx.state 与 ctx.store 隔离。',
  scope: ['market_total'],
  supportsReplay: false,
  subscribeAlerts: 'none',
  scheduleIntervalSec: 60,

  configSchema: {
    global: [
      {
        key: 'reportPrefix',
        label: '简报文件名前缀',
        type: 'string',
        default: 'pulse',
        placeholder: '如：pulse',
        maxLength: 24,
      },
      {
        key: 'writeJsonl',
        label: '定时写入 JSONL 到插件数据目录',
        type: 'boolean',
        default: true,
      },
      {
        key: 'onlyContinuousTrading',
        label: '仅连续竞价时段记录',
        type: 'boolean',
        default: true,
      },
    ],
  },

  onInit(ctx) {
    // ctx.store 跨交易日持久保存，直到插件停用/重载/进程重启
    ctx.store.startedAt = Date.now();
    ctx.store.daysObserved = 0;
    ctx.store.totalWritten = 0;
    ctx.log.info(`定时简报插件已初始化，数据目录：${ctx.dataDir}`);
  },

  onDayStart(ctx) {
    // 每次跨交易日宿主自动清空 ctx.state，同时保留 ctx.store
    ctx.store.daysObserved = Number(ctx.store.daysObserved || 0) + 1;
    ctx.state.todayWritten = 0;
    ctx.log.info(`进入交易日 ${ctx.tradeDate}（累计观察第 ${ctx.store.daysObserved} 个交易日）`);
  },

  onConfigChange(ctx) {
    ctx.log.info(
      `配置已热更新：prefix=${String(ctx.config.global.reportPrefix)} writeJsonl=${Boolean(ctx.config.global.writeJsonl)}`
    );
  },

  async onSchedule(ctx) {
    const summary = ctx.marketSummary;
    const onlyContinuous = Boolean(ctx.config.global.onlyContinuousTrading ?? true);
    const isContinuous =
      summary.phase === 'MORNING_SESSION' || summary.phase === 'AFTERNOON_SESSION';
    if (onlyContinuous && !isContinuous) {
      return;
    }

    const tradeDate = summary.tradeDate || 'unknown-date';
    const rawPrefix = String(ctx.config.global.reportPrefix ?? 'pulse').trim() || 'pulse';
    const safePrefix = rawPrefix.replace(/[^a-zA-Z0-9._-]/g, '_');

    const record = {
      timestampMs: ctx.timestampMs,
      tradeDate,
      phase: summary.phase,
      stale: summary.stale,
      marketTotalCumTurnoverCny: summary.marketTotalCumTurnoverCny,
      marketTotalFormatted: ctx.helpers.formatTurnover(summary.marketTotalCumTurnoverCny),
      monitoredSymbolCount: summary.symbols.length,
    };

    if (ctx.config.global.writeJsonl) {
      const targetFile = path.join(ctx.dataDir, `${safePrefix}-${tradeDate}.jsonl`);
      await fs.appendFile(targetFile, `${JSON.stringify(record)}\n`, 'utf8');
      ctx.state.todayWritten = Number(ctx.state.todayWritten || 0) + 1;
      ctx.store.totalWritten = Number(ctx.store.totalWritten || 0) + 1;
    }
  },

  onDispose(ctx) {
    ctx.log.info(
      `定时简报插件已停用，本次会话累计写入 ${Number(ctx.store.totalWritten || 0)} 条简报。`
    );
  },
};
