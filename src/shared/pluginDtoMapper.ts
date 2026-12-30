import { resolvePrevClose } from '../core/volumePriceQuadrant';
import { pluginMinuteIndexToLabel } from './pluginHelpers';
import type {
  PluginBarPoint,
  PluginEnergyMetricsView,
  PluginMarketSummary,
  PluginMarketTotalBarPoint,
  PluginMarketTotalView,
  PluginQuoteView,
  PluginSymbolView,
} from './pluginTypes';
import type {
  IntradayBarRow,
  MarketDashboardState,
  MarketTotalBarPoint,
  MarketTotalState,
  QuoteSnapshot,
  SymbolEnergyMetricsView,
  SymbolEnergySnapshot,
} from './types';

function isPositiveFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/** 将内部 IntradayBarRow 映射为独立 ABI DTO（剔除 symbol / tradeDate / source 等内部字段） */
export function mapBarToPluginBarPoint(bar: IntradayBarRow): PluginBarPoint {
  return {
    minuteIndex: bar.minuteIndex,
    minuteLabel: pluginMinuteIndexToLabel(bar.minuteIndex) || bar.minuteStr,
    price: bar.price,
    cumVolumeShares: bar.cumVolume,
    cumTurnoverCny: bar.cumTurnover,
    barTurnoverCny: bar.barTurnover,
  };
}

/** 将内部 MarketTotalBarPoint 映射为独立 ABI DTO */
export function mapMarketTotalBarToPluginPoint(
  bar: MarketTotalBarPoint
): PluginMarketTotalBarPoint {
  return {
    minuteIndex: bar.minuteIndex,
    cumTurnoverCny: bar.cumTurnover,
    barTurnoverCny: bar.barTurnover,
  };
}

/** 将内部 QuoteSnapshot 映射为独立 ABI DTO（剔除 source 等内部字段，统一单位后缀） */
export function mapQuoteToPluginQuoteView(quote: QuoteSnapshot): PluginQuoteView {
  return {
    price: quote.price,
    prevClose: quote.prevClose,
    open: quote.open,
    high: quote.high,
    low: quote.low,
    changeAmt: quote.changeAmt,
    changePct: quote.changePct,
    volumeShares: quote.volumeShares,
    turnoverCny: quote.turnover,
    tradeDate: quote.tradeDate,
    timestampMs: quote.timestampMs,
  };
}

/** 将内部 SymbolEnergyMetricsView 映射为独立 ABI DTO */
export function mapMetricsToPluginEnergyMetricsView(
  metrics: SymbolEnergyMetricsView
): PluginEnergyMetricsView {
  return {
    minuteIndex: metrics.minuteIndex,
    elapsedSeconds: metrics.elapsedSeconds,
    todayCumTurnoverCny: metrics.todayCumTurnover,
    baselineAlignedCumTurnoverCny: metrics.prevAlignedCumTurnover,
    cumDiffCny: metrics.cumDiff,
    cumRatio: metrics.cumRatio,
    cumRatioPct: metrics.cumRatioPct,
    predictedFullDayTurnoverCny: metrics.predictedFullDayTurnover,
    volumeState: metrics.volumeState,
    slope: metrics.slope,
    windowMultiple: metrics.windowMultiple,
    windowDeviationPct: metrics.windowDeviationPct,
    slopeWindow: metrics.slopeWindow,
  };
}

/** 将内部 SymbolEnergySnapshot 映射为独立 ABI DTO（剔除 degradedReason / baselineMeta / scope 等内部字段） */
export function mapSymbolSnapshotToPluginView(snap: SymbolEnergySnapshot): PluginSymbolView {
  return {
    symbol: snap.symbol,
    name: snap.name,
    isIndex: snap.isIndex,
    quote: snap.quote ? mapQuoteToPluginQuoteView(snap.quote) : null,
    metrics: snap.metrics ? mapMetricsToPluginEnergyMetricsView(snap.metrics) : null,
    auctionTurnoverCny: snap.auctionTurnover,
    prevAuctionTurnoverCny: snap.prevAuctionTurnover,
    prevFullDayTurnoverCny: snap.prevFullDayTurnover,
    todaySeries: snap.todaySeries.map(mapBarToPluginBarPoint),
    prevSeries: snap.prevSeries.map(mapBarToPluginBarPoint),
    degraded: snap.degraded,
  };
}

/** 将内部 MarketTotalState 映射为独立 ABI DTO（剔除 shReference / baselineMeta / degradedReason） */
export function mapMarketTotalToPluginView(total: MarketTotalState): PluginMarketTotalView {
  return {
    symbol: 'MARKET_TOTAL',
    name: total.name,
    tradeDate: total.tradeDate,
    prevTradeDate: total.prevTradeDate,
    cumTurnoverCny: total.cumTurnover,
    shTurnoverCny: total.shTurnover,
    szTurnoverCny: total.szTurnover,
    auctionTurnoverCny: total.auctionTurnover,
    prevAuctionTurnoverCny: total.prevAuctionTurnover,
    prevFullDayTurnoverCny: total.prevFullDayTurnover,
    metrics: total.metrics ? mapMetricsToPluginEnergyMetricsView(total.metrics) : null,
    todaySeries: total.todaySeries.map(mapMarketTotalBarToPluginPoint),
    prevSeries: total.prevSeries.map(mapMarketTotalBarToPluginPoint),
    degraded: total.degraded,
  };
}

/** 构造轻量行情摘要（供 onSchedule 定时任务使用，不含 240 根全量序列） */
export function mapDashboardToPluginMarketSummary(
  state: MarketDashboardState
): PluginMarketSummary {
  const symbols = [...state.indices, ...state.watchlist].map((item) => ({
    symbol: item.symbol,
    name: item.name,
    isIndex: item.isIndex,
    price: item.quote?.price ?? null,
    changePct: item.quote?.changePct ?? null,
    turnoverCny: item.quote?.turnover ?? null,
  }));

  return {
    phase: state.status.phase,
    tradeDate: state.status.tradeDate,
    stale: state.status.stale,
    marketTotalCumTurnoverCny: state.marketTotal.cumTurnover,
    symbols,
  };
}

export interface BuildTruncatedReplaySymbolViewInput {
  readonly symbol: string;
  readonly name: string;
  readonly isIndex: boolean;
  readonly tradeDate: string;
  readonly timestampMs: number;
  readonly allTodayBars: readonly IntradayBarRow[];
  readonly todayAuction: { readonly openPrice: number; readonly auctionTurnover: number } | null;
  readonly prevBars: readonly IntradayBarRow[];
  readonly prevAuctionTurnover: number | null;
  readonly prevFullDayTurnover: number | null;
  readonly prevClose?: number | null;
  readonly metrics: SymbolEnergyMetricsView | null;
  readonly degraded: boolean;
  /** 回放帧序号：0 = 09:25 集合竞价，1..240 = minuteIndex 0..239 */
  readonly stepIndex: number;
}

/**
 * 复盘回放防前视（Anti-Look-ahead）单标的 DTO 构造器：
 * - stepIndex === 0（09:25 竞价）：todaySeries 恒为空数组 []，quote 仅来自 todayAuction
 * - stepIndex >= 1：todaySeries 严格截断至 minuteIndex <= stepIndex - 1
 * - quote（含 price / open / high / low / volumeShares / turnoverCny）严格由截至该帧的数据推导，
 *   绝不泄露未来任意分钟的最高价、最低价、成交额或收盘价
 */
export function buildTruncatedReplaySymbolView(
  input: BuildTruncatedReplaySymbolViewInput
): PluginSymbolView {
  const maxMinuteIndex = input.stepIndex - 1;
  const truncatedBars =
    maxMinuteIndex < 0
      ? []
      : input.allTodayBars
          .filter((bar) => bar.minuteIndex >= 0 && bar.minuteIndex <= maxMinuteIndex)
          .slice()
          .sort((a, b) => a.minuteIndex - b.minuteIndex);

  const resolvedPrevClose =
    resolvePrevClose({
      quotePrevClose: input.prevClose,
      prevSeries: input.prevBars,
    }) ?? 0;

  let quote: PluginQuoteView | null = null;

  if (truncatedBars.length === 0) {
    if (input.todayAuction && isPositiveFinite(input.todayAuction.openPrice)) {
      const price = input.todayAuction.openPrice;
      const changeAmt = resolvedPrevClose > 0 ? price - resolvedPrevClose : 0;
      const changePct = resolvedPrevClose > 0 ? (changeAmt / resolvedPrevClose) * 100 : 0;
      quote = {
        price,
        prevClose: resolvedPrevClose,
        open: price,
        high: price,
        low: price,
        changeAmt,
        changePct,
        volumeShares: 0,
        turnoverCny: input.todayAuction.auctionTurnover,
        tradeDate: input.tradeDate,
        timestampMs: input.timestampMs,
      };
    }
  } else {
    const firstBar = truncatedBars[0];
    const lastBar = truncatedBars[truncatedBars.length - 1];
    const open =
      input.todayAuction && isPositiveFinite(input.todayAuction.openPrice)
        ? input.todayAuction.openPrice
        : firstBar.price;
    let high = isPositiveFinite(open) ? open : lastBar.price;
    let low = isPositiveFinite(open) ? open : lastBar.price;
    for (const bar of truncatedBars) {
      if (isPositiveFinite(bar.price)) {
        if (bar.price > high) high = bar.price;
        if (bar.price < low) low = bar.price;
      }
    }
    const price = lastBar.price;
    const changeAmt = resolvedPrevClose > 0 ? price - resolvedPrevClose : 0;
    const changePct = resolvedPrevClose > 0 ? (changeAmt / resolvedPrevClose) * 100 : 0;
    quote = {
      price,
      prevClose: resolvedPrevClose,
      open,
      high,
      low,
      changeAmt,
      changePct,
      volumeShares: lastBar.cumVolume,
      turnoverCny: lastBar.cumTurnover,
      tradeDate: input.tradeDate,
      timestampMs: input.timestampMs,
    };
  }

  return {
    symbol: input.symbol,
    name: input.name,
    isIndex: input.isIndex,
    quote,
    metrics: input.metrics ? mapMetricsToPluginEnergyMetricsView(input.metrics) : null,
    auctionTurnoverCny: input.todayAuction?.auctionTurnover ?? null,
    prevAuctionTurnoverCny: input.prevAuctionTurnover,
    prevFullDayTurnoverCny: input.prevFullDayTurnover,
    todaySeries: truncatedBars.map(mapBarToPluginBarPoint),
    prevSeries: input.prevBars.map(mapBarToPluginBarPoint),
    degraded: input.degraded,
  };
}

/**
 * 复盘回放防前视两市总成交额 DTO 构造器：
 * 严格截断 todaySeries 至 minuteIndex <= stepIndex - 1（stepIndex === 0 时为空数组）
 */
export function buildTruncatedReplayMarketTotalView(
  total: MarketTotalState,
  stepIndex: number
): PluginMarketTotalView {
  const maxMinuteIndex = stepIndex - 1;
  const truncatedTodaySeries =
    maxMinuteIndex < 0
      ? []
      : total.todaySeries
          .filter((bar) => bar.minuteIndex >= 0 && bar.minuteIndex <= maxMinuteIndex)
          .map(mapMarketTotalBarToPluginPoint);

  return {
    symbol: 'MARKET_TOTAL',
    name: total.name,
    tradeDate: total.tradeDate,
    prevTradeDate: total.prevTradeDate,
    cumTurnoverCny: total.cumTurnover,
    shTurnoverCny: total.shTurnover,
    szTurnoverCny: total.szTurnover,
    auctionTurnoverCny: total.auctionTurnover,
    prevAuctionTurnoverCny: total.prevAuctionTurnover,
    prevFullDayTurnoverCny: total.prevFullDayTurnover,
    metrics: total.metrics ? mapMetricsToPluginEnergyMetricsView(total.metrics) : null,
    todaySeries: truncatedTodaySeries,
    prevSeries: total.prevSeries.map(mapMarketTotalBarToPluginPoint),
    degraded: total.degraded,
  };
}
