import { minuteIndexToLabel, TOTAL_TRADING_MINUTES } from '../../../core/tradingClock';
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
 * 因为日K 盘中只有最后一根会变动，日均线变化极慢，没必要按 3 秒重取 320 根历史。
 */
export function resolveKlineRefreshIntervalMs(
  baseMs: number,
  mode: 'intraday' | 'day' | 'minute'
): number {
  return mode === 'minute' ? baseMs : Math.max(baseMs, DAY_MA_REFRESH_MIN_MS);
}
