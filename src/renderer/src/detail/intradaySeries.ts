import { tencentVolumeShares } from '../../../shared/tencentVolume';
import { minuteIndexToLabel, TOTAL_TRADING_MINUTES } from '../../../core/tradingClock';
import { MARKET_TOTAL_SYMBOL } from '../../../shared/constants';
import type { KlineMaSeries } from '../../../shared/kline';
import { lastMaValue } from '../../../shared/kline';
import type { CollectorStatus, MarketPhaseType, SymbolEnergySnapshot } from '../../../shared/types';
import type { MaReferenceLine } from './klineOption';

/** 折叠交易时段后的槽位数：槽 0 为 09:25 竞价，槽 1..240 为 minuteIndex 0..239 */
export const INTRADAY_SLOT_COUNT = TOTAL_TRADING_MINUTES + 1;

/** 午休分隔槽位（与主看板 chartData.LUNCH_DIVIDER_SLOT 保持一致） */
export const INTRADAY_LUNCH_SLOT = 121;

export const INTRADAY_FINAL_SLOT = TOTAL_TRADING_MINUTES;

/** 与主看板一致的横轴标签：'09:25' + 240 个分钟标签 */
export const INTRADAY_X_LABELS: readonly string[] = [
  '09:25',
  ...Array.from({ length: TOTAL_TRADING_MINUTES }, (_unused, index) => minuteIndexToLabel(index)),
];

/**
 * 把分时明细铺进 241 槽价格序列。
 * 只用真实成交价填充：缺失分钟保持 null（绝不补零），最后再把最新价挂到已发生的最新槽位。
 */
export function buildIntradayPriceSeries(
  snapshot: SymbolEnergySnapshot | null | undefined
): Array<number | null> {
  const slots: Array<number | null> = new Array<number | null>(INTRADAY_SLOT_COUNT).fill(null);
  if (!snapshot) return slots;

  for (const bar of snapshot.todaySeries) {
    if (bar.minuteIndex < 0 || bar.minuteIndex >= TOTAL_TRADING_MINUTES) continue;
    if (!Number.isFinite(bar.price) || bar.price <= 0) continue;
    slots[bar.minuteIndex + 1] = bar.price;
  }

  const quote = snapshot.quote;
  if (quote && Number.isFinite(quote.price) && quote.price > 0) {
    let lastIndex = -1;
    for (let i = slots.length - 1; i >= 0; i -= 1) {
      if (slots[i] !== null) {
        lastIndex = i;
        break;
      }
    }
    const targetIndex = lastIndex === -1 ? 1 : Math.min(lastIndex + 1, INTRADAY_FINAL_SLOT);
    slots[targetIndex] = quote.price;
  }

  return slots;
}

/** 从日K均线序列取最新值，作为分时图的水平参考线（样本不足的窗口自动跳过） */
export function buildMaReferences(maSeries: readonly KlineMaSeries[]): MaReferenceLine[] {
  const references: MaReferenceLine[] = [];
  for (const series of maSeries) {
    const value = lastMaValue(series);
    if (value === null || !Number.isFinite(value) || value <= 0) continue;
    references.push({ window: series.window, value });
  }
  return references;
}

/**
 * 涨跌停幅度（%）：主板 10%、创业板/科创板 20%、北交所 30%，主板 ST 5%。
 * 指数与沪深两市聚合口径没有涨跌停，返回 null，图表沿用原自适应 scale。
 */
export function resolvePriceLimitPct(
  symbol: string | null | undefined,
  name?: string | null,
  isIndex?: boolean
): number | null {
  if (!symbol || symbol === MARKET_TOTAL_SYMBOL || isIndex) return null;
  const [code = '', exchange = ''] = symbol.trim().toUpperCase().split('.');
  if (exchange === 'BJ' || code.startsWith('4') || code.startsWith('8') || code.startsWith('92')) {
    return 30;
  }
  if (
    code.startsWith('300') ||
    code.startsWith('301') ||
    code.startsWith('302') ||
    code.startsWith('688') ||
    code.startsWith('689')
  ) {
    return 20;
  }
  if (name && /ST/i.test(name)) return 5;
  return 10;
}

/**
 * 分时均价线（VWAP）：累计成交额 / 累计成交量，按 241 槽铺开。
 * 量或额缺失/为 0 的分钟保持 null，绝不补零。
 */
export function buildIntradayAverageSeries(
  snapshot: SymbolEnergySnapshot | null | undefined
): Array<number | null> {
  const slots: Array<number | null> = new Array<number | null>(INTRADAY_SLOT_COUNT).fill(null);
  if (!snapshot) return slots;

  for (const bar of snapshot.todaySeries) {
    if (bar.minuteIndex < 0 || bar.minuteIndex >= TOTAL_TRADING_MINUTES) continue;
    const turnover = bar.cumTurnover;
    // 旧腾讯缓存统一乘过 100，先还原原始单位再判定，兼容新旧记录混排。
    const volume = bar.source === 'tencent' && /^68[89]/.test(snapshot.symbol)
      ? tencentVolumeShares(snapshot.symbol, bar.cumVolume / 100, turnover, bar.price)
      : bar.cumVolume;
    if (!Number.isFinite(turnover) || turnover <= 0) continue;
    if (!Number.isFinite(volume) || volume <= 0) continue;
    const average = turnover / volume;
    if (!Number.isFinite(average) || average <= 0) continue;
    slots[bar.minuteIndex + 1] = average;
  }

  // 部分科创板实时源只返回价格和累计成交额，缺少分时累计量时，
  // 用快照累计成交额/成交量补齐当前最后一个槽，确保均价和乖离线仍可显示。
  if (!slots.some((v) => v !== null)) {
    const quote = snapshot.quote;
    if (quote && Number.isFinite(quote.turnover) && quote.turnover > 0 && Number.isFinite(quote.volumeShares) && quote.volumeShares > 0) {
      const average = quote.turnover / quote.volumeShares;
      const last = snapshot.todaySeries.at(-1)?.minuteIndex;
      if (Number.isFinite(average) && average > 0 && last !== undefined) slots[last + 1] = average;
    }
  }
  return slots;
}

export interface IntradayAxisBounds {
  priceMin: number;
  priceMax: number;
  pctMin: number;
  pctMax: number;
  /** 固定涨跌停幅度（%） */
  limitPct: number;
}

/**
 * 分时图纵轴上下限（按板块上限与实际波动自适应，仍以昨收为中心）：
 * - 个股按板块上限 10% / 20% / 30%（主板 ST 5%）：
 *   实际分时（含均价线）相对昨收的最大绝对偏离向上按 5% 一档取整，最低 5%，且不超过板块上限。
 *   例：科创板 20% 个股最大涨幅 ≤5% 展示 ±5%，>5% ≤10% 展示 ±10%，
 *       >10% ≤15% 展示 ±15%，>15% 展示 ±20%；10% 个股 ≤5% 展示 ±5%，>5% 展示 ±10%；
 *       北交所 30% 个股按 ±5/10/15/20/25/30 档位；主板 ST 5% 个股始终展示 ±5%。
 * - 指数与聚合口径（priceLimitPct 为 null）没有涨跌限制：返回 null，
 *   图表保持之前的自适应 scale（不额外加涨跌幅区间）
 * - 昨收缺失返回 null，绝不臆造基准
 */
export function resolveIntradayAxisBounds(params: {
  preClose: number | null;
  priceLimitPct: number | null;
  priceSeries: ReadonlyArray<number | null>;
  averageSeries?: ReadonlyArray<number | null>;
}): IntradayAxisBounds | null {
  const { preClose, priceLimitPct, priceSeries } = params;
  if (!isValidPositive(preClose)) return null;
  if (priceLimitPct === null || !Number.isFinite(priceLimitPct) || priceLimitPct <= 0) {
    return null;
  }

  let maxAbsPct = 0;
  // 展示区间只依据真实价格波动，均价/乖离线不参与分档，避免行情源单位异常把科创板撑到 ±20%。
  for (const series of [priceSeries]) {
    for (const value of series) {
      if (!isValidPositive(value)) continue;
      const deviationPct = Math.abs((value - preClose) / preClose) * 100;
      if (deviationPct > maxAbsPct) maxAbsPct = deviationPct;
    }
  }

  // 5% 一档向上取整（最低 5%，最高到板块涨跌停上限）：减少小波动日轴线被撑得过宽
  const bucketedPct = Math.max(5, Math.ceil((maxAbsPct - 1e-6) / 5) * 5);
  const rangePct = Math.min(priceLimitPct, bucketedPct);

  return {
    priceMin: preClose * (1 - rangePct / 100),
    priceMax: preClose * (1 + rangePct / 100),
    pctMin: -rangePct,
    pctMax: rangePct,
    limitPct: priceLimitPct,
  };
}

/** 同花顺公式里的乖离线系数：红线=均价/0.98848，绿线=均价*0.98848 */
export const INTRADAY_BAND_FACTOR = 0.98848;

export interface IntradayBandSeries {
  upper: Array<number | null>;
  lower: Array<number | null>;
}

/** 由分时均价线派生上下两条乖离线（同花顺红线/绿线），均价缺失的槽保持 null */
export function buildIntradayBandSeries(
  averageSeries: ReadonlyArray<number | null | undefined>
): IntradayBandSeries {
  const upper: Array<number | null> = [];
  const lower: Array<number | null> = [];
  for (const value of averageSeries) {
    if (!isValidPositive(value)) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    upper.push(value / INTRADAY_BAND_FACTOR);
    lower.push(value * INTRADAY_BAND_FACTOR);
  }
  return { upper, lower };
}

export type IntradayBandSignalKind = 'buy' | 'sell';

export interface IntradayBandSignal {
  index: number;
  kind: IntradayBandSignalKind;
  value: number;
}

/**
 * 同花顺公式信号：
 * - 下穿信号 := CROSS(红线, 最新) -> 卖点，箭头画在红线值上
 * - 上穿信号 := CROSS(最新, 绿线) -> 买点，箭头画在绿线值上
 * CROSS(A,B) 语义：前一根 A<=B 且当前根 A>B；缺数据的槽不产生信号。
 */
export function buildIntradayBandSignals(params: {
  priceSeries: ReadonlyArray<number | null | undefined>;
  upperSeries: ReadonlyArray<number | null | undefined>;
  lowerSeries: ReadonlyArray<number | null | undefined>;
}): IntradayBandSignal[] {
  const { priceSeries, upperSeries, lowerSeries } = params;
  const signals: IntradayBandSignal[] = [];
  const length = priceSeries.length;
  for (let i = 1; i < length; i += 1) {
    const prevPrice = priceSeries[i - 1];
    const currPrice = priceSeries[i];
    if (!isValidPositive(prevPrice) || !isValidPositive(currPrice)) continue;
    const prevUpper = upperSeries[i - 1];
    const currUpper = upperSeries[i];
    if (
      isValidPositive(prevUpper) &&
      isValidPositive(currUpper) &&
      prevUpper <= prevPrice &&
      currUpper > currPrice
    ) {
      signals.push({ index: i, kind: 'sell', value: currUpper });
    }
    const prevLower = lowerSeries[i - 1];
    const currLower = lowerSeries[i];
    if (
      isValidPositive(prevLower) &&
      isValidPositive(currLower) &&
      prevPrice <= prevLower &&
      currPrice > currLower
    ) {
      signals.push({ index: i, kind: 'buy', value: currLower });
    }
  }
  return signals;
}

/** 价格必须是有限正数才算有效（缺失/0/NaN 一律视为无数据，绝不补零） */
function isValidPositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

/** 取序列里最后一个有效价格（用于分时序列回落取价） */
export function lastPositiveValue(
  series: ReadonlyArray<number | null | undefined>
): number | null {
  for (let index = series.length - 1; index >= 0; index -= 1) {
    const value = series[index];
    if (isValidPositive(value)) return value;
  }
  return null;
}

export interface ChartHeaderQuote {
  price: number | null;
  changePct: number | null;
}

/**
 * 图表标题右侧的报价（名称/代码/价格/当日涨幅里的后两项）。
 * 价格优先用实时快照最新价，快照缺失时回落到已加载数据（分时取最后一个有效槽、
 * K 线取最后一根收盘价）；涨幅一律相对昨收，昨收缺失时返回 null 而不是臆造。
 */
export function resolveChartHeaderQuote(params: {
  latestPrice: number | null;
  fallbackPrice: number | null;
  preClose: number | null;
}): ChartHeaderQuote {
  const { latestPrice, fallbackPrice, preClose } = params;
  const price = isValidPositive(latestPrice)
    ? latestPrice
    : isValidPositive(fallbackPrice)
      ? fallbackPrice
      : null;
  const changePct = price !== null && isValidPositive(preClose)
    ? ((price - preClose) / preClose) * 100
    : null;
  return { price, changePct };
}

/** 盘中时段：只有这些阶段才需要自动刷新 K 线 */
export const AUTO_REFRESH_TRADING_PHASES: ReadonlySet<MarketPhaseType> = new Set<MarketPhaseType>([
  'OPEN_AUCTION',
  'AUCTION_GAP',
  'MORNING_SESSION',
  'AFTERNOON_SESSION',
]);

/** 自动刷新节拍下限，防止配置异常时打成高频请求 */
export const MIN_AUTO_REFRESH_MS = 3_000;
/** 自动刷新节拍上限，与调度器退避上限一致 */
export const MAX_AUTO_REFRESH_MS = 30_000;
/** 日K/实时分时模式下日K均线参考线的最低刷新间隔：日均线盘中变化很慢，无需跟满节拍 */
export const DAY_MA_REFRESH_MIN_MS = 60_000;

/**
 * 是否应当启动自动刷新。
 * 非盘中阶段（午休、盘后、非交易日）一律不自动请求，与调度器「非交易时段零高频请求」一致。
 */
export function shouldAutoRefresh(status: CollectorStatus | null | undefined): boolean {
  if (!status) return false;
  return AUTO_REFRESH_TRADING_PHASES.has(status.phase);
}

/**
 * 把调度器的 pollingIntervalSec 换算成自动刷新周期（毫秒），并夹在上下限之间。
 * 分时能量正是按这个节拍推送快照，所以这里复用同一节拍，而不是另写一个固定间隔。
 */
export function resolveAutoRefreshIntervalMs(status: CollectorStatus | null | undefined): number | null {
  if (!status || !Number.isFinite(status.pollingIntervalSec)) return null;
  const raw = Math.round(status.pollingIntervalSec * 1000);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(MAX_AUTO_REFRESH_MS, Math.max(MIN_AUTO_REFRESH_MS, raw));
}

/**
 * 按当前模式决定实际刷新周期：分钟模式跟满节拍；日K/实时分时放宽到至少 60 秒，
 * 因为日K 盘中只有最后一根会变动，日均线变化极慢，没必要按 3 秒重取数百根历史。
 */
export function resolveKlineRefreshIntervalMs(
  baseMs: number,
  mode: 'intraday' | 'day' | 'minute'
): number {
  return mode === 'minute' ? baseMs : Math.max(baseMs, DAY_MA_REFRESH_MIN_MS);
}
