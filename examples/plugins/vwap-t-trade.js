/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.vwap-t-trade',
  name: '分时均价线做T提醒',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description:
    '在自选股分时图叠加分时均价线（VWAP）、上下乖离轨与持仓成本线，触及低吸/高抛偏离阈值时标点提醒。',
  scope: ['watchlist'],
  supportsReplay: true,
  subscribeAlerts: 'none',

  configSchema: {
    global: [
      {
        key: 'buyDevPct',
        label: '低吸偏离阈值 (%)',
        type: 'number',
        default: -1.5,
        min: -9,
        max: -0.2,
        step: 0.1,
      },
      {
        key: 'sellDevPct',
        label: '高抛偏离阈值 (%)',
        type: 'number',
        default: 1.8,
        min: 0.2,
        max: 9,
        step: 0.1,
      },
      {
        key: 'cooldownMinutes',
        label: '同方向冷却 (分钟)',
        type: 'number',
        default: 15,
        min: 1,
        max: 120,
        step: 1,
      },
      { key: 'showBands', label: '分时图显示上下偏离轨', type: 'boolean', default: true },
    ],
    perSymbol: [
      { key: 'enabled', label: '启用此股做T', type: 'boolean', default: true },
      {
        key: 'costPrice',
        label: '持仓成本价 (可选)',
        type: 'number',
        default: null,
        min: 0,
        step: 0.001,
        nullable: true,
      },
    ],
  },

  evaluate(ctx) {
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

      const lines = [
        {
          id: 'vwap',
          name: '分时均价',
          axis: 'price',
          color: '#f59e0b',
          width: 1.4,
          style: 'solid',
          data: vwap,
        },
      ];
      if (showBands) {
        lines.push(
          {
            id: 'vwap_sell',
            name: '高抛参考轨',
            axis: 'price',
            color: 'rgba(248, 81, 73, 0.45)',
            width: 1,
            style: 'dashed',
            data: vwap.map((v) => (v !== null ? v * (1 + Number(sellDevPct) / 100) : null)),
          },
          {
            id: 'vwap_buy',
            name: '低吸参考轨',
            axis: 'price',
            color: 'rgba(63, 185, 80, 0.45)',
            width: 1,
            style: 'dashed',
            data: vwap.map((v) => (v !== null ? v * (1 + Number(buyDevPct) / 100) : null)),
          }
        );
      }

      const priceLines = [];
      if (typeof symCfg?.costPrice === 'number' && symCfg.costPrice > 0) {
        priceLines.push({
          id: 'cost',
          label: `成本 ${symCfg.costPrice}`,
          value: symCfg.costPrice,
          axis: 'price',
          color: '#58a6ff',
          style: 'dotted',
        });
      }

      if (ctx.isContinuousTrading && ctx.minuteIndex !== null && ctx.minuteIndex >= 5) {
        if (devPct <= Number(buyDevPct)) {
          signals.push({
            symbol: stock.symbol,
            signalKey: 'VWAP_BUY',
            tone: 'up',
            tag: '做T低吸',
            message: `${stock.name} 现价 ${price.toFixed(2)} 低于分时均价 ${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T买', shape: 'triangleUp', color: '#f85149' },
          });
        } else if (devPct >= Number(sellDevPct)) {
          signals.push({
            symbol: stock.symbol,
            signalKey: 'VWAP_SELL',
            tone: 'down',
            tag: '做T高抛',
            message: `${stock.name} 现价 ${price.toFixed(2)} 高于分时均价 +${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T卖', shape: 'triangleDown', color: '#3fb950' },
          });
        }
      }

      overlays[stock.symbol] = { lines, priceLines };
      // 胶囊色调严格遵循红涨绿跌：正偏离显示红(up)，负偏离显示绿(down)，接近平轴显示灰(neutral)
      const badgeTone =
        devPct >= Number(sellDevPct) ? 'up' : devPct <= Number(buyDevPct) ? 'down' : 'neutral';
      badges[stock.symbol] = [
        {
          text: `均线 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(1)}%`,
          tone: badgeTone,
          tooltip: `分时均价 ${curVwap.toFixed(2)}，当前偏离 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(2)}%`,
        },
      ];
    }

    return { signals, overlays, badges };
  },
};
