import { evaluateEnergySeries, type MinuteTurnoverPoint } from '../core/energyEngine';
import { isThresholdAlertEventType } from '../core/thresholdAlertEngine';
import { minuteIndexToLabel } from '../core/tradingClock';
import { evaluateVolumePriceQuadrant, resolvePrevClose } from '../core/volumePriceQuadrant';
import {
  MARKET_TOTAL_SYMBOL,
  PLUGIN_GLOBAL_MAX_LINES_PER_CHART,
  REPLAY_ALERT_PREFIX,
  SIMULATED_ALERT_PREFIX,
} from './constants';
import { isSafeColor } from './pluginSanitizers';
import type {
  PluginMarkerShape,
  SanitizedPluginOverlayLine,
  SanitizedPluginOverlayMarker,
  SanitizedPluginPriceLine,
  SanitizedPluginSymbolOverlay,
} from './pluginTypes';
import type {
  AlertDirection,
  AlertEventRow,
  BaselineMeta,
  IntradayBarRow,
  MarketDashboardState,
  SymbolEnergySnapshot,
  VolumePriceQuadrantType,
  VolumeStateType,
} from './types';

export const CHART_SLOT_COUNT = 241; // 0 = 09:25 竞价锚点，1..240 = minuteIndex 0..239
export const LUNCH_DIVIDER_SLOT = 121; // minuteIndex 120 (13:00) 对应槽位

export interface ChartAlertMarker {
  slotIndex: number;
  minuteIndex: number;
  minuteLabel: string;
  direction: AlertDirection;
  /** 散点落在下图右轴主趋势线上的纵坐标（滚动边际量比偏离 %） */
  marginalDevPct: number;
  slope: number;
  windowMultiple: number;
  cumRatio: number;
  message: string;
  isSimulated: boolean;
  isReplay: boolean;
}

export interface ChartPluginMarker {
  id: string;
  pluginId: string;
  pluginName: string;
  slotIndex: number;
  axis: 'price' | 'marginal';
  value: number | null;
  label: string;
  detail: string | null;
  shape: PluginMarkerShape;
  color: string;
  fromSignal: boolean;
}

export interface EnergyChartDataset {
  symbol: string;
  name: string;
  tradeDate: string | null;
  prevTradeDate: string | null;
  /** 241 个横轴标签：['09:25', '09:30', ..., '11:29', '13:00', ..., '15:00'] */
  xLabels: string[];
  /** 今日累计成交额（元），槽位 0 为 09:25 竞价锚点，缺失保持 null */
  todayCum: Array<number | null>;
  /** 昨日累计成交额（元），槽位 0 为昨日 09:25 竞价锚点，缺失保持 null */
  prevCum: Array<number | null>;
  /** 叠加在右轴的价格 / 点位曲线（大盘总成交额自动参照上证指数点位） */
  priceSeries: Array<number | null>;
  priceSeriesName: string;
  /** 今日 1 分钟增量成交额（元），槽位 0 固定为 null */
  todayBar: Array<number | null>;
  /** 昨日 1 分钟增量成交额（元），槽位 0 固定为 null */
  prevBar: Array<number | null>;
  /** 滚动 W 分钟边际量比偏离 D_W(t) = (M_W(t) - 1) * 100（%），下图右轴主趋势线 */
  marginalDevSeries: Array<number | null>;
  /** 边际量比趋势斜率 S_W(t)（百分点/分钟），与后端告警引擎 100% 同源 */
  slopeSeries: Array<number | null>;
  /** 逐槽位放缩量状态（槽位 0 固定为 UNAVAILABLE；连续分钟按配置阈值计算，实盘当前分钟以主进程插值覆写） */
  volumeStateSeries: VolumeStateType[];
  /** 逐槽位量价四象限（大盘两市、槽位 0 集合竞价、平量/平盘/降级/陈旧/缺信号均为 null） */
  quadrantSeries: Array<VolumePriceQuadrantType | null>;
  slopeWindow: number;
  /** 09:25 开盘集合竞价锚点 */
  todayAuctionTurnover: number | null;
  prevAuctionTurnover: number | null;
  /** 实际生效的对比基线元信息（默认 prev_day / 近 N 日均值 / 基线回退） */
  baselineMeta: BaselineMeta | null;
  /** 当日该标的异动散点 */
  alertMarkers: ChartAlertMarker[];
  /** 插件叠加折线（跨插件单图硬上限 12 条，缺失保持 null 绝不补零） */
  pluginLines: SanitizedPluginOverlayLine[];
  /** 插件水平参考线 */
  pluginPriceLines: SanitizedPluginPriceLine[];
  /** 插件主/副图点位标注（合并持久化 PLUGIN_SIGNAL 的 chartMarker 与实时 overlays.markers） */
  pluginMarkers: ChartPluginMarker[];
  /** 是否存在任意可绘制的有效数据 */
  hasData: boolean;
  degraded: boolean;
  degradedReason: string | null;
}

const CACHED_X_LABELS: readonly string[] = (() => {
  const labels: string[] = ['09:25'];
  for (let i = 0; i < 240; i++) {
    labels.push(i === 239 ? '15:00' : minuteIndexToLabel(i));
  }
  return labels;
})();

function isFinitePositiveOrZero(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function buildBarIncrements(
  cumArr: ReadonlyArray<number | null>,
  explicitBars: ReadonlyMap<number, number>
): Array<number | null> {
  const result = new Array<number | null>(CHART_SLOT_COUNT).fill(null);

  for (let m = 0; m < 240; m++) {
    const slot = m + 1;
    const explicit = explicitBars.get(m);
    const curCum = cumArr[slot];
    // 统一执行相邻性保护：m=0 需存在 09:25 竞价锚点（slot 0），m>0 需存在紧邻上一分钟（slot-1），
    // 防止旧库或跨缺口残缺数据把多分钟累计额伪造进单根 1m 增量柱
    const prevAnchorCum = cumArr[slot - 1];
    if (prevAnchorCum === null) {
      continue;
    }

    if (explicit !== undefined && isFinitePositiveOrZero(explicit)) {
      result[slot] = explicit;
    } else if (curCum !== null) {
      result[slot] = Math.max(0, curCum - prevAnchorCum);
    }
  }
  return result;
}

function fillPriceFromBars(
  bars: readonly IntradayBarRow[],
  liveMinuteIndex: number | null,
  livePrice: number | null
): Array<number | null> {
  const prices = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
  for (const b of bars) {
    if (b.minuteIndex >= 0 && b.minuteIndex <= 239 && Number.isFinite(b.price) && b.price > 0) {
      prices[b.minuteIndex + 1] = b.price;
    }
  }
  if (
    liveMinuteIndex !== null &&
    liveMinuteIndex >= 0 &&
    liveMinuteIndex <= 239 &&
    livePrice !== null &&
    Number.isFinite(livePrice) &&
    livePrice > 0
  ) {
    prices[liveMinuteIndex + 1] = livePrice;
  }
  return prices;
}

/**
 * 为单只指数/自选股构建逐连续交易分钟的量价四象限序列：
 * - 槽位 0（09:25 集合竞价）与 MARKET_TOTAL 恒为 null
 * - 标的降级或全局行情陈旧时全序列抑制为 null（纯 calendarDegraded 不阻断）
 * - 实盘未闭合当前分钟与 HUD/详情头部口径一致，其余历史分钟按该分钟收盘价相对昨收计算
 */
function buildQuadrantSeries(params: {
  symbol: string;
  target: SymbolEnergySnapshot | null;
  globalStale: boolean;
  liveMetricsMinute: number | null;
  volumeStateSeries: ReadonlyArray<VolumeStateType>;
  priceSeries: ReadonlyArray<number | null>;
}): Array<VolumePriceQuadrantType | null> {
  const result = new Array<VolumePriceQuadrantType | null>(CHART_SLOT_COUNT).fill(null);
  const { symbol, target, globalStale, liveMetricsMinute, volumeStateSeries, priceSeries } = params;
  if (symbol === MARKET_TOTAL_SYMBOL || !target || globalStale || target.degraded) {
    return result;
  }

  const resolvedPrevClose = resolvePrevClose({
    quotePrevClose: target.quote?.prevClose,
    prevSeries: target.prevSeries,
  });
  if (resolvedPrevClose === null) {
    return result;
  }

  for (let slot = 1; slot < CHART_SLOT_COUNT; slot++) {
    const isLiveSlot =
      liveMetricsMinute !== null && slot === liveMetricsMinute + 1 && target.quote !== null;
    result[slot] = evaluateVolumePriceQuadrant(
      isLiveSlot && target.quote
        ? {
            volumeState: volumeStateSeries[slot],
            changePct: target.quote.changePct,
            price: target.quote.price,
            prevClose: target.quote.prevClose,
            prevSeries: target.prevSeries,
            degraded: target.degraded,
            stale: globalStale,
          }
        : {
            volumeState: volumeStateSeries[slot],
            price: priceSeries[slot],
            prevClose: resolvedPrevClose,
            degraded: target.degraded,
            stale: globalStale,
          }
    );
  }
  return result;
}

/**
 * 为详情浮层 ECharts 双图联动构造完整折叠时间轴数据集：
 * - 严格折叠 11:30–13:00 午休，09:25 集合竞价独立位于槽位 0，不混入斜率窗口
 * - 复用 src/core/energyEngine.ts 的 evaluateEnergySeries 保证斜率与后端告警引擎同源一致
 * - 缺失数据一律保持 null，绝不补零
 */
export function buildEnergyChartDataset(params: {
  market: MarketDashboardState | null;
  symbol: string;
  alerts: readonly AlertEventRow[];
  pluginOverlay?: SanitizedPluginSymbolOverlay | null;
  slopeWindow?: number;
  expandThresholdPct?: number;
  shrinkThresholdPct?: number;
}): EnergyChartDataset {
  const { market, symbol, alerts, pluginOverlay } = params;
  const xLabels = [...CACHED_X_LABELS];
  const emptyCum = () => new Array<number | null>(CHART_SLOT_COUNT).fill(null);
  const emptyVolumeStates = () =>
    new Array<VolumeStateType>(CHART_SLOT_COUNT).fill('UNAVAILABLE');
  const emptyQuadrants = () =>
    new Array<VolumePriceQuadrantType | null>(CHART_SLOT_COUNT).fill(null);

  if (!market) {
    return {
      symbol,
      name: symbol === MARKET_TOTAL_SYMBOL ? '沪深两市总成交额' : symbol,
      tradeDate: null,
      prevTradeDate: null,
      xLabels,
      todayCum: emptyCum(),
      prevCum: emptyCum(),
      priceSeries: emptyCum(),
      priceSeriesName: '价格',
      todayBar: emptyCum(),
      prevBar: emptyCum(),
      marginalDevSeries: emptyCum(),
      slopeSeries: emptyCum(),
      volumeStateSeries: emptyVolumeStates(),
      quadrantSeries: emptyQuadrants(),
      slopeWindow: params.slopeWindow ?? 5,
      todayAuctionTurnover: null,
      prevAuctionTurnover: null,
      baselineMeta: null,
      alertMarkers: [],
      pluginLines: [],
      pluginPriceLines: [],
      pluginMarkers: [],
      hasData: false,
      degraded: true,
      degradedReason: '行情数据初始化中',
    };
  }

  const todayCum = emptyCum();
  const prevCum = emptyCum();
  const todayExplicitBars = new Map<number, number>();
  const prevExplicitBars = new Map<number, number>();
  const todayPoints: MinuteTurnoverPoint[] = [];
  const prevPoints: MinuteTurnoverPoint[] = [];
  const comparisonPoints: MinuteTurnoverPoint[] = [];

  let name = symbol;
  let todayAuctionTurnover: number | null = null;
  let prevAuctionTurnover: number | null = null;
  let rawPrevAuctionTurnover: number | null = null;
  let prevFullDayTurnover: number | null = null;
  let baselineMeta: BaselineMeta | null = null;
  let useMultiDayBaseline = false;
  let slopeWindow = params.slopeWindow ?? 5;
  let degraded = false;
  let degradedReason: string | null = null;
  let priceSeries = emptyCum();
  let priceSeriesName = '分时价';
  let liveMetricsMinute: number | null = null;
  let liveMetricsSlope: number | null = null;
  let liveMetricsDevPct: number | null = null;
  let liveMetricsVolumeState: VolumeStateType | null = null;
  let targetSnapshot: SymbolEnergySnapshot | null = null;

  if (symbol === MARKET_TOTAL_SYMBOL) {
    const total = market.marketTotal;
    name = '沪深两市总成交额';
    baselineMeta = total.baselineMeta ?? null;
    useMultiDayBaseline =
      baselineMeta?.effectiveMode === 'avg_5d' &&
      Boolean(total.baselineSeries && total.baselineSeries.length > 0);
    todayAuctionTurnover = total.auctionTurnover;
    rawPrevAuctionTurnover = total.prevAuctionTurnover;
    prevAuctionTurnover = useMultiDayBaseline
      ? (total.baselineAuctionTurnover ?? null)
      : total.prevAuctionTurnover;
    prevFullDayTurnover = total.prevFullDayTurnover;
    slopeWindow = params.slopeWindow ?? total.metrics?.slopeWindow ?? 5;
    degraded = total.degraded;
    degradedReason = total.degradedReason;

    if (isFinitePositiveOrZero(todayAuctionTurnover)) {
      todayCum[0] = todayAuctionTurnover;
    }
    if (isFinitePositiveOrZero(prevAuctionTurnover)) {
      prevCum[0] = prevAuctionTurnover;
    }

    for (const p of total.todaySeries) {
      if (p.minuteIndex >= 0 && p.minuteIndex <= 239 && isFinitePositiveOrZero(p.cumTurnover)) {
        todayCum[p.minuteIndex + 1] = p.cumTurnover;
        todayPoints.push({ minuteIndex: p.minuteIndex, cumTurnover: p.cumTurnover });
        if (isFinitePositiveOrZero(p.barTurnover)) {
          todayExplicitBars.set(p.minuteIndex, p.barTurnover);
        }
      }
    }

    for (const p of total.prevSeries) {
      if (p.minuteIndex >= 0 && p.minuteIndex <= 239 && isFinitePositiveOrZero(p.cumTurnover)) {
        prevPoints.push({ minuteIndex: p.minuteIndex, cumTurnover: p.cumTurnover });
      }
    }

    const activeBaselineBars = useMultiDayBaseline ? total.baselineSeries! : total.prevSeries;
    for (const p of activeBaselineBars) {
      if (p.minuteIndex >= 0 && p.minuteIndex <= 239 && isFinitePositiveOrZero(p.cumTurnover)) {
        prevCum[p.minuteIndex + 1] = p.cumTurnover;
        comparisonPoints.push({ minuteIndex: p.minuteIndex, cumTurnover: p.cumTurnover });
        if (isFinitePositiveOrZero(p.barTurnover)) {
          prevExplicitBars.set(p.minuteIndex, p.barTurnover);
        }
      }
    }

    // 盘中实时未闭合分钟点平滑追加
    if (
      total.metrics &&
      total.metrics.minuteIndex >= 0 &&
      total.metrics.minuteIndex <= 239 &&
      isFinitePositiveOrZero(total.metrics.todayCumTurnover)
    ) {
      const m = total.metrics.minuteIndex;
      todayCum[m + 1] = total.metrics.todayCumTurnover;
      liveMetricsMinute = m;
      liveMetricsSlope = total.metrics.slope;
      liveMetricsVolumeState = total.metrics.volumeState;
      liveMetricsDevPct =
        total.metrics.windowDeviationPct ??
        (total.metrics.windowMultiple !== null ? (total.metrics.windowMultiple - 1) * 100 : null);
      const existingIdx = todayPoints.findIndex((p) => p.minuteIndex === m);
      if (existingIdx >= 0) {
        todayPoints[existingIdx] = { minuteIndex: m, cumTurnover: total.metrics.todayCumTurnover };
      } else {
        todayPoints.push({ minuteIndex: m, cumTurnover: total.metrics.todayCumTurnover });
      }
    }

    // 大盘总成交额右轴叠加「上证指数点位」作为大盘价格走势参照（即使上证指数卡片被隐藏仍保留）
    const shIndex = market.indices.find((i) => i.symbol === '000001.SH');
    if (shIndex) {
      priceSeriesName = '上证点位';
      priceSeries = fillPriceFromBars(
        shIndex.todaySeries,
        shIndex.metrics?.minuteIndex ?? null,
        shIndex.quote?.price ?? null
      );
    } else if (total.shReference) {
      priceSeriesName = '上证点位';
      priceSeries = fillPriceFromBars(
        total.shReference.todaySeries,
        total.shReference.minuteIndex,
        total.shReference.livePrice
      );
    }
  } else {
    const target: SymbolEnergySnapshot | undefined =
      market.indices.find((i) => i.symbol === symbol) ??
      market.watchlist.find((w) => w.symbol === symbol);

    if (!target) {
      degraded = true;
      degradedReason = `未找到标的 ${symbol} 的行情数据`;
    } else {
      targetSnapshot = target;
      name = target.name;
      baselineMeta = target.baselineMeta ?? null;
      useMultiDayBaseline =
        baselineMeta?.effectiveMode === 'avg_5d' &&
        Boolean(target.baselineSeries && target.baselineSeries.length > 0);
      todayAuctionTurnover = target.auctionTurnover;
      rawPrevAuctionTurnover = target.prevAuctionTurnover;
      prevAuctionTurnover = useMultiDayBaseline
        ? (target.baselineAuctionTurnover ?? null)
        : target.prevAuctionTurnover;
      prevFullDayTurnover = target.prevFullDayTurnover;
      slopeWindow = params.slopeWindow ?? target.metrics?.slopeWindow ?? 5;
      degraded = target.degraded;
      degradedReason = target.degradedReason;
      priceSeriesName = target.isIndex ? `${target.name}点位` : '分时价';

      if (isFinitePositiveOrZero(todayAuctionTurnover)) {
        todayCum[0] = todayAuctionTurnover;
      }
      if (isFinitePositiveOrZero(prevAuctionTurnover)) {
        prevCum[0] = prevAuctionTurnover;
      }

      for (const b of target.todaySeries) {
        if (b.minuteIndex >= 0 && b.minuteIndex <= 239 && isFinitePositiveOrZero(b.cumTurnover)) {
          todayCum[b.minuteIndex + 1] = b.cumTurnover;
          todayPoints.push({ minuteIndex: b.minuteIndex, cumTurnover: b.cumTurnover });
          if (isFinitePositiveOrZero(b.barTurnover)) {
            todayExplicitBars.set(b.minuteIndex, b.barTurnover);
          }
        }
      }

      for (const b of target.prevSeries) {
        if (b.minuteIndex >= 0 && b.minuteIndex <= 239 && isFinitePositiveOrZero(b.cumTurnover)) {
          prevPoints.push({ minuteIndex: b.minuteIndex, cumTurnover: b.cumTurnover });
        }
      }

      const activeBaselineBars = useMultiDayBaseline ? target.baselineSeries! : target.prevSeries;
      for (const b of activeBaselineBars) {
        if (b.minuteIndex >= 0 && b.minuteIndex <= 239 && isFinitePositiveOrZero(b.cumTurnover)) {
          prevCum[b.minuteIndex + 1] = b.cumTurnover;
          comparisonPoints.push({ minuteIndex: b.minuteIndex, cumTurnover: b.cumTurnover });
          if (isFinitePositiveOrZero(b.barTurnover)) {
            prevExplicitBars.set(b.minuteIndex, b.barTurnover);
          }
        }
      }

      if (
        target.metrics &&
        target.metrics.minuteIndex >= 0 &&
        target.metrics.minuteIndex <= 239 &&
        isFinitePositiveOrZero(target.metrics.todayCumTurnover)
      ) {
        const m = target.metrics.minuteIndex;
        todayCum[m + 1] = target.metrics.todayCumTurnover;
        liveMetricsMinute = m;
        liveMetricsSlope = target.metrics.slope;
        liveMetricsVolumeState = target.metrics.volumeState;
        liveMetricsDevPct =
          target.metrics.windowDeviationPct ??
          (target.metrics.windowMultiple !== null
            ? (target.metrics.windowMultiple - 1) * 100
            : null);
        const existingIdx = todayPoints.findIndex((p) => p.minuteIndex === m);
        if (existingIdx >= 0) {
          todayPoints[existingIdx] = {
            minuteIndex: m,
            cumTurnover: target.metrics.todayCumTurnover,
          };
        } else {
          todayPoints.push({ minuteIndex: m, cumTurnover: target.metrics.todayCumTurnover });
        }
      }

      priceSeries = fillPriceFromBars(
        target.todaySeries,
        target.metrics?.minuteIndex ?? null,
        target.quote?.price ?? null
      );
    }
  }

  // 逐分钟增量柱（仅连续交易分钟 1..240，槽位 0 留空）
  const todayBar = buildBarIncrements(todayCum, todayExplicitBars);
  const prevBar = buildBarIncrements(prevCum, prevExplicitBars);

  // 复用纯核心引擎计算逐分钟放缩量状态、滚动边际量比偏离 D_W(t) 与边际斜率 S_W(t)（与后端配置阈值 100% 同源）
  const marginalDevSeries = emptyCum();
  const slopeSeries = emptyCum();
  const volumeStateSeries = emptyVolumeStates();
  if (todayPoints.length > 0 && comparisonPoints.length > 0) {
    const metricsList = evaluateEnergySeries({
      todaySeries: todayPoints,
      prevSeries: prevPoints,
      baselineSeries: useMultiDayBaseline ? comparisonPoints : undefined,
      baselineAuctionTurnover: useMultiDayBaseline ? prevAuctionTurnover : undefined,
      prevFullDayTurnover,
      prevAuctionTurnover: rawPrevAuctionTurnover,
      config: {
        slopeWindow,
        ...(params.expandThresholdPct !== undefined
          ? { expandThresholdPct: params.expandThresholdPct }
          : {}),
        ...(params.shrinkThresholdPct !== undefined
          ? { shrinkThresholdPct: params.shrinkThresholdPct }
          : {}),
      },
    });
    for (const m of metricsList) {
      volumeStateSeries[m.minuteIndex + 1] = m.volumeState;
      if (m.windowDeviationPct !== null && Number.isFinite(m.windowDeviationPct)) {
        marginalDevSeries[m.minuteIndex + 1] = Math.round(m.windowDeviationPct * 100) / 100;
      }
      if (m.slope !== null && Number.isFinite(m.slope)) {
        slopeSeries[m.minuteIndex + 1] = Math.round(m.slope * 1000) / 1000;
      }
    }
  }
  // 实时未闭合分钟无条件以后端线性插值结果覆写（含 null 与 volumeState），保证图表与 HUD/详情头部一致
  if (liveMetricsMinute !== null) {
    marginalDevSeries[liveMetricsMinute + 1] =
      liveMetricsDevPct !== null && Number.isFinite(liveMetricsDevPct)
        ? Math.round(liveMetricsDevPct * 100) / 100
        : null;
    slopeSeries[liveMetricsMinute + 1] =
      liveMetricsSlope !== null && Number.isFinite(liveMetricsSlope)
        ? Math.round(liveMetricsSlope * 1000) / 1000
        : null;
    if (liveMetricsVolumeState !== null) {
      volumeStateSeries[liveMetricsMinute + 1] = liveMetricsVolumeState;
    }
  }

  const quadrantSeries = buildQuadrantSeries({
    symbol,
    target: targetSnapshot,
    globalStale: Boolean(market.status.stale),
    liveMetricsMinute,
    volumeStateSeries,
    priceSeries,
  });

  // 当日该标的异动散点（仅渲染急放/急缩 VOLUME_SLOPE 事件，绝不把阈值提醒或插件信号画到边际量比曲线上）
  const displayDate = market.status.tradeDate;
  const alertMarkers: ChartAlertMarker[] = [];
  const pluginMarkers: ChartPluginMarker[] = [];

  for (const ev of alerts) {
    if (ev.symbol !== symbol) continue;
    if (displayDate && ev.tradeDate !== displayDate) continue;

    // 持久化插件信号若带 chartMarker，自动投影到主图价格曲线（兼容 minuteIndex === -1 -> slotIndex = 0）
    if (ev.eventType === 'PLUGIN_SIGNAL') {
      const marker = ev.pluginMeta?.chartMarker;
      if (marker && marker.label && ev.minuteIndex >= -1 && ev.minuteIndex <= 239) {
        const slotIndex = ev.minuteIndex === -1 ? 0 : ev.minuteIndex + 1;
        pluginMarkers.push({
          id: `sig_${ev.id}_${slotIndex}`,
          pluginId: ev.pluginMeta?.pluginId ?? 'plugin',
          pluginName: ev.pluginMeta?.pluginName ?? '插件扩展',
          slotIndex,
          axis: 'price',
          value:
            typeof marker.price === 'number' && Number.isFinite(marker.price)
              ? marker.price
              : null,
          label: marker.label,
          detail: ev.message,
          shape: marker.shape ?? (ev.pluginMeta?.tone === 'down' ? 'triangleDown' : 'triangleUp'),
          color:
            isSafeColor(marker.color)
              ? marker.color.trim()
              : ev.pluginMeta?.tone === 'down'
                ? '#3fb950'
                : ev.pluginMeta?.tone === 'up'
                  ? '#f85149'
                  : '#58a6ff',
          fromSignal: true,
        });
      }
      continue;
    }

    if (ev.minuteIndex < 0 || ev.minuteIndex > 239) continue;
    if (isThresholdAlertEventType(ev.eventType)) continue;
    if (
      (ev.direction !== 'SURGE' && ev.direction !== 'SHRINK') ||
      typeof ev.slope !== 'number' ||
      !Number.isFinite(ev.slope) ||
      typeof ev.windowMultiple !== 'number' ||
      !Number.isFinite(ev.windowMultiple) ||
      typeof ev.cumRatio !== 'number' ||
      !Number.isFinite(ev.cumRatio)
    ) {
      continue;
    }
    const slotIndex = ev.minuteIndex + 1;
    const slopeVal = slopeSeries[slotIndex] ?? ev.slope;
    const marginalDevPct =
      marginalDevSeries[slotIndex] ?? Math.round((ev.windowMultiple - 1) * 100 * 100) / 100;
    alertMarkers.push({
      slotIndex,
      minuteIndex: ev.minuteIndex,
      minuteLabel: ev.minuteIndex === 239 ? '15:00' : minuteIndexToLabel(ev.minuteIndex),
      direction: ev.direction,
      marginalDevPct,
      slope: slopeVal,
      windowMultiple: ev.windowMultiple,
      cumRatio: ev.cumRatio,
      message: ev.message,
      isSimulated: ev.message.startsWith(SIMULATED_ALERT_PREFIX),
      isReplay: ev.message.startsWith(REPLAY_ALERT_PREFIX),
    });
  }

  // 合并实时 overlays（跨插件总线数硬上限 12 条）
  const pluginLines: SanitizedPluginOverlayLine[] = (pluginOverlay?.lines ?? []).slice(
    0,
    PLUGIN_GLOBAL_MAX_LINES_PER_CHART
  );
  const pluginPriceLines: SanitizedPluginPriceLine[] = [...(pluginOverlay?.priceLines ?? [])];
  for (const m of (pluginOverlay?.markers ?? []) as SanitizedPluginOverlayMarker[]) {
    pluginMarkers.push({
      id: `ov_${m.pluginId}_${m.id}`,
      pluginId: m.pluginId,
      pluginName: m.pluginName,
      slotIndex: m.slotIndex,
      axis: m.axis,
      value: m.value,
      label: m.label,
      detail: m.detail,
      shape: m.shape,
      color: m.color,
      fromSignal: false,
    });
  }

  const hasData =
    todayCum.some((v) => v !== null) ||
    prevCum.some((v) => v !== null) ||
    priceSeries.some((v) => v !== null);

  return {
    symbol,
    name,
    tradeDate: market.status.tradeDate,
    prevTradeDate: market.status.prevTradeDate,
    xLabels,
    todayCum,
    prevCum,
    priceSeries,
    priceSeriesName,
    todayBar,
    prevBar,
    marginalDevSeries,
    slopeSeries,
    volumeStateSeries,
    quadrantSeries,
    slopeWindow,
    todayAuctionTurnover,
    prevAuctionTurnover,
    baselineMeta,
    alertMarkers,
    pluginLines,
    pluginPriceLines,
    pluginMarkers,
    hasData,
    degraded: degraded || !hasData,
    degradedReason: degradedReason ?? (!hasData ? '暂无分时数据' : null),
  };
}
