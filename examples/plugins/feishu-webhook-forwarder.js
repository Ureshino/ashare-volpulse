import fs from 'node:fs/promises';
import path from 'node:path';

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.feishu-webhook',
  name: '飞书告警转发',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description:
    '将实盘触发的急放/急缩、阈值提醒与插件信号推送到飞书机器人，并可选落盘为本地每日文本日志。',
  supportsReplay: false,
  subscribeAlerts: 'all',

  configSchema: {
    global: [
      // 提醒：Webhook 地址含私有签名，务必通过 secret 字段在设置页加密保存，严禁硬编码到待分享源码中
      {
        key: 'webhookUrl',
        label: '飞书 Webhook URL',
        type: 'secret',
        default: '',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
      },
      {
        key: 'onlyPluginSignals',
        label: '仅转发插件信号（忽略内置告警）',
        type: 'boolean',
        default: false,
      },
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
      const logFile = path.join(ctx.dataDir, `alerts-${event.tradeDate}.log`);
      await fs.appendFile(logFile, `${line}\n`, 'utf8');
    }

    if (typeof webhookUrl === 'string' && webhookUrl.trim()) {
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text: line } }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        ctx.log.warn(`飞书推送失败：HTTP ${res.status}`);
      }
    }
  },
};
