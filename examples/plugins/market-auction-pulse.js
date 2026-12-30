/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.market-auction-pulse',
  name: '两市竞价与指数动量',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description:
    '监控沪深两市与受管指数的 09:25 集合竞价放量倍数及盘中边际量能均线，支持实盘与复盘回放。',
  scope: ['market_total', 'indices'],
  supportsReplay: true,
  subscribeAlerts: 'none',
  allowAuctionSignals: true,

  configSchema: {
    global: [
      {
        key: 'auctionRatioThreshold',
        label: '竞价放量倍数阈值 (x)',
        description: '09:25 竞价成交额 / 昨日竞价成交额达到该倍数时触发一次提醒',
        type: 'number',
        default: 1.3,
        min: 0.5,
        max: 5,
        step: 0.1,
      },
      {
        key: 'maWindow',
        label: '边际量比均线窗口 (分)',
        type: 'number',
        default: 5,
        min: 3,
        max: 30,
        step: 1,
      },
      {
        key: 'signalMode',
        label: '提醒触发模式',
        type: 'select',
        default: 'both',
        options: [
          { value: 'both', label: '09:25 竞价 + 盘中放量突破' },
          { value: 'auction_only', label: '仅 09:25 集合竞价' },
          { value: 'intraday_only', label: '仅盘中边际动量' },
        ],
      },
      {
        key: 'tagPrefix',
        label: '信号标签前缀',
        type: 'string',
        default: '竞价',
        placeholder: '如：竞价',
        maxLength: 6,
      },
      {
        key: 'showMarginalMa',
        label: '副图叠加两市边际量比均线',
        type: 'boolean',
        default: true,
      },
    ],
    perSymbol: [
      { key: 'enabled', label: '启用此指数监控', type: 'boolean', default: true },
      {
        key: 'customRatioThreshold',
        label: '独立竞价倍数阈值 (可选)',
        type: 'number',
        default: null,
        min: 0.5,
        max: 5,
        step: 0.1,
        nullable: true,
      },
    ],
  },

  evaluate(ctx) {
    const signals = [];
    const overlays = {};
    const badges = {};

    const threshold = Number(ctx.config.global.auctionRatioThreshold ?? 1.3);
    const maWindow = Math.max(3, Math.round(Number(ctx.config.global.maWindow ?? 5)));
    const signalMode = String(ctx.config.global.signalMode ?? 'both');
    const tagPrefix = String(ctx.config.global.tagPrefix ?? '竞价').trim() || '竞价';
    const showMarginalMa = Boolean(ctx.config.global.showMarginalMa ?? true);

    const allowAuction = signalMode !== 'intraday_only';
    const allowIntraday = signalMode !== 'auction_only';
    const isAuctionSlot =
      ctx.slotIndex === 0 &&
      (ctx.phase === 'OPEN_AUCTION' || ctx.phase === 'AUCTION_GAP');

    // 1. 沪深两市总成交额：09:25 竞价放量倍数 + 盘中边际量比均线叠加
    const mt = ctx.marketTotal;
    const mtBadges = [];
    if (
      mt.auctionTurnoverCny !== null &&
      mt.auctionTurnoverCny > 0 &&
      mt.prevAuctionTurnoverCny !== null &&
      mt.prevAuctionTurnoverCny > 0
    ) {
      const mtAuctionRatio = mt.auctionTurnoverCny / mt.prevAuctionTurnoverCny;
      mtBadges.push({
        text: `${tagPrefix}${mtAuctionRatio.toFixed(2)}x`.slice(0, 10),
        tone: mtAuctionRatio >= threshold ? 'up' : mtAuctionRatio <= 0.8 ? 'down' : 'neutral',
        tooltip: `两市 09:25 竞价 ${ctx.helpers.formatTurnover(mt.auctionTurnoverCny)}（昨 ${ctx.helpers.formatTurnover(mt.prevAuctionTurnoverCny)}，${mtAuctionRatio.toFixed(2)}x）`,
      });

      if (isAuctionSlot && allowAuction && mtAuctionRatio >= threshold) {
        signals.push({
          symbol: 'MARKET_TOTAL',
          signalKey: 'MT_AUCTION_SURGE',
          tone: 'up',
          tag: `${tagPrefix}放量`.slice(0, 12),
          oncePerDay: true,
          message: `沪深两市 09:25 竞价 ${ctx.helpers.formatTurnover(mt.auctionTurnoverCny)}，较昨日 ${ctx.helpers.formatTurnover(mt.prevAuctionTurnoverCny)} 放大 ${mtAuctionRatio.toFixed(2)}x`,
        });
      }
    }

    if (showMarginalMa && mt.todaySeries.length > 0 && mt.prevSeries.length > 0) {
      const prevMap = new Map(mt.prevSeries.map((b) => [b.minuteIndex, b.barTurnoverCny]));
      const rawDev = new Array(241).fill(null);
      for (const bar of mt.todaySeries) {
        const prevBar = prevMap.get(bar.minuteIndex);
        if (
          bar.barTurnoverCny !== null &&
          prevBar !== null &&
          prevBar !== undefined &&
          prevBar > 0
        ) {
          rawDev[bar.minuteIndex + 1] = ((bar.barTurnoverCny / prevBar) - 1) * 100;
        }
      }
      const maSeries = ctx.helpers.calcMa(rawDev, maWindow);
      overlays.MARKET_TOTAL = {
        lines: [
          {
            id: 'mt_marginal_ma',
            name: `量比${maWindow}m均`,
            axis: 'marginal',
            color: '#a371f7',
            width: 1.4,
            style: 'solid',
            data: maSeries,
          },
        ],
        priceLines: [
          {
            id: 'mt_zero_ref',
            label: '平量基准 0%',
            value: 0,
            axis: 'marginal',
            color: 'rgba(139, 148, 158, 0.5)',
            style: 'dotted',
          },
        ],
      };

      const curMa = maSeries[ctx.slotIndex];
      if (
        allowIntraday &&
        ctx.isContinuousTrading &&
        ctx.minuteIndex !== null &&
        ctx.minuteIndex >= maWindow &&
        curMa !== null &&
        curMa >= 35
      ) {
        signals.push({
          symbol: 'MARKET_TOTAL',
          signalKey: 'MT_MARGINAL_MA_SURGE',
          tone: 'up',
          tag: '两市放量均',
          cooldownMinutes: 20,
          message: `沪深两市边际量比 ${maWindow} 分钟均值升至 +${curMa.toFixed(1)}%（两市累计 ${ctx.helpers.formatTurnover(mt.cumTurnoverCny)}）`,
        });
      }
    }

    if (mtBadges.length > 0) {
      badges.MARKET_TOTAL = mtBadges;
    }

    // 2. 受管指数：09:25 竞价倍数 + 量价四象限紧凑胶囊
    const quadrantLabels = {
      EXPANDING_UP: { text: '放量涨', tone: 'up' },
      EXPANDING_DOWN: { text: '放量跌', tone: 'down' },
      SHRINKING_UP: { text: '缩量涨', tone: 'warn' },
      SHRINKING_DOWN: { text: '缩量跌', tone: 'neutral' },
    };

    for (const idx of ctx.indices) {
      const symCfg = ctx.config.perSymbol[idx.symbol];
      if (symCfg && symCfg.enabled === false) continue;

      const effectiveThreshold =
        typeof symCfg?.customRatioThreshold === 'number' && symCfg.customRatioThreshold > 0
          ? symCfg.customRatioThreshold
          : threshold;
      const idxBadges = [];

      if (
        idx.auctionTurnoverCny !== null &&
        idx.auctionTurnoverCny > 0 &&
        idx.prevAuctionTurnoverCny !== null &&
        idx.prevAuctionTurnoverCny > 0
      ) {
        const idxRatio = idx.auctionTurnoverCny / idx.prevAuctionTurnoverCny;
        if (isAuctionSlot && allowAuction && idxRatio >= effectiveThreshold) {
          signals.push({
            symbol: idx.symbol,
            signalKey: 'IDX_AUCTION_SURGE',
            tone: 'up',
            tag: `${tagPrefix}放量`.slice(0, 12),
            oncePerDay: true,
            message: `${idx.name} 09:25 竞价 ${ctx.helpers.formatTurnover(idx.auctionTurnoverCny)}（${idxRatio.toFixed(2)}x ≥ ${effectiveThreshold.toFixed(1)}x）`,
            // 09:25 竞价槽位连续分时价为 null，显式传入开盘价方可绘制主图标记
            ...(idx.quote?.open && idx.quote.open > 0
              ? {
                  chartMarker: {
                    label: '竞放',
                    shape: 'diamond',
                    color: '#f85149',
                    price: idx.quote.open,
                  },
                }
              : {}),
          });
        }
      }

      const q = ctx.helpers.calcVolumePriceQuadrant(idx);
      if (q && quadrantLabels[q]) {
        idxBadges.push({
          text: quadrantLabels[q].text,
          tone: quadrantLabels[q].tone,
          tooltip: `${idx.name} 当前量价象限：${quadrantLabels[q].text}`,
        });
      }

      if (idxBadges.length > 0) {
        badges[idx.symbol] = idxBadges;
      }
    }

    return { signals, overlays, badges };
  },
};
