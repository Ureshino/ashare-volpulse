/**
 * K 线本地缓存的纯策略模块（零 IO、零系统时钟依赖）。
 *
 * 缓存的目的不是「省掉刷新」，而是**省掉重复的整车取数**：
 * 日K 需要 500 根、分钟K 需要 800 根才能算满 MA233，而同花顺式的来回切股/切周期
 * 每次都会把这 500/800 根完整重取一遍。这里把「哪些请求可以完全由缓存回答」、
 * 「哪些只能取尾部增量再与缓存合并」定成可测试的纯函数，方便逐条对照测试。
 */

import type { KlineBarRow, KlinePeriod } from '../shared/kline';
import { DAILY_KLINE_LIMIT, MINUTE_KLINE_LIMIT } from '../shared/kline';
import type { MarketPhase } from './tradingClock';

/** 盘中阶段：数据仍在变化，缓存只能用于「短时间内复用」或「尾部增量」 */
export const KLINE_TRADING_PHASES: ReadonlySet<MarketPhase> = new Set<MarketPhase>([
  'OPEN_AUCTION',
  'AUCTION_GAP',
  'MORNING_SESSION',
  'AFTERNOON_SESSION',
]);

/**
 * 日K 盘中缓存有效期：60 秒。
 * 与前端日K 自动刷新的下限（DAY_MA_REFRESH_MIN_MS）对齐 —— 日K 盘中只有最后一根
 * 会变动、日均线变化极慢，60 秒内重复命中缓存不会让人看出停顿。
 */
export const KLINE_CACHE_DAY_TTL_MS = 60_000;

/**
 * 分钟K 盘中缓存有效期：0 秒，即盘中的分钟图一律回源。
 * 分钟图必须跟住节拍，整段复用会让用户看到「停住的 K 线」；
 * 它的省流手段是**尾部增量合并**（只取最近 30 根）而不是复用整份缓存。
 */
export const KLINE_CACHE_MINUTE_TTL_MS = 0;

/** 日K 增量请求根数：回看 10 根足以覆盖「今日新增 + 昨日一根」 */
export const KLINE_INCREMENTAL_DAY_BARS = 10;

/** 分钟增量请求根数：30 根足以覆盖 120 分钟周期（每根 2 小时）的一次错位 */
export const KLINE_INCREMENTAL_MINUTE_BARS = 30;

/** 缓存文件的架构版本；与当前不一致的旧文件按未命中处理并覆盖写 */
export const KLINE_CACHE_VERSION = 1;

export function isTradingPhase(phase: MarketPhase): boolean {
  return KLINE_TRADING_PHASES.has(phase);
}

/**
 * 缓存有效期（毫秒）。
 * - 盘中：日K 给 60 秒复用窗口，分钟K 为 0（必须回源）
 * - 非盘中（盘前/午休/盘后/非交易日）：数据已定，有效期为无穷
 *   （跨日失效由 isKlineCacheFresh 的数据日期检查负责，不在这里处理）
 */
export function resolveKlineCacheTtlMs(period: KlinePeriod, phase: MarketPhase): number {
  if (!isTradingPhase(phase)) return Number.POSITIVE_INFINITY;
  return period === 'day' ? KLINE_CACHE_DAY_TTL_MS : KLINE_CACHE_MINUTE_TTL_MS;
}

/**
 * 本次请求「应当拿到的数据日期」。
 *
 * - 盘前 / 非交易日：最新一根必然是上一交易日的
 * - 盘中 / 盘后：应当已经有当日的数据
 *
 * 缓存写入时记录的是**数据最后一根的日期**（而不是写盘时的墙上日期），
 * 因此周末、节假日反复打开分时页都能命中，不会因为「今天没有 K 线」而空转重取。
 */
export function resolveExpectedDataDate(input: {
  phase: MarketPhase;
  todayStr: string;
  prevTradingDate: string | null;
}): string {
  const { phase, todayStr, prevTradingDate } = input;
  if (isTradingPhase(phase) || phase === 'POST_MARKET') return todayStr;
  return prevTradingDate ?? todayStr;
}

/**
 * 缓存是否可以直接回答本次请求（完全不发网络请求）。
 *
 * 三条硬约束：
 * 1. 没有写入时间 → 不可用（不做「猜」的兜底）
 * 2. 缓存最后一根的日期必须等于本次请求应有的数据日期，否则说明缓存停在了更早的一天
 * 3. 年龄不得超过该周期在该阶段的 TTL
 */
export function isKlineCacheFresh(input: {
  cachedAt: number | null | undefined;
  cachedLastBarDate: string | null | undefined;
  expectedDataDate: string;
  nowMs: number;
  period: KlinePeriod;
  phase: MarketPhase;
}): boolean {
  const { cachedAt, cachedLastBarDate, expectedDataDate, nowMs, period, phase } = input;
  if (typeof cachedAt !== 'number' || !Number.isFinite(cachedAt)) return false;
  if (!cachedLastBarDate || cachedLastBarDate !== expectedDataDate) return false;

  const ttl = resolveKlineCacheTtlMs(period, phase);
  if (!Number.isFinite(ttl)) return true;

  const age = nowMs - cachedAt;
  return age >= 0 && age <= ttl;
}

/** 缓存条数上限：与单次请求上限一致，合并后裁掉最旧的部分，避免文件无限增长 */
export function resolveKlineBarCap(period: KlinePeriod): number {
  return period === 'day' ? DAILY_KLINE_LIMIT : MINUTE_KLINE_LIMIT;
}

/** 增量请求根数 */
export function resolveIncrementalFetchCount(period: KlinePeriod): number {
  return period === 'day' ? KLINE_INCREMENTAL_DAY_BARS : KLINE_INCREMENTAL_MINUTE_BARS;
}

/** 缓存键：一个标的的一个周期一份文件 */
export function buildKlineCacheKey(symbol: string, period: KlinePeriod): string {
  return `${symbol.toUpperCase()}|${period}`;
}

/** 从 K 线时间戳里取「上海日期」部分（日K 为 YYYY-MM-DD，分钟K 为 YYYY-MM-DD HH:mm） */
export function klineBarDateStr(time: string): string | null {
  if (typeof time !== 'string' || time.length < 10) return null;
  const datePart = time.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart : null;
}

/** 取序列最后一根的日期；空序列返回 null */
export function lastBarDateStr(bars: readonly KlineBarRow[]): string | null {
  if (bars.length === 0) return null;
  return klineBarDateStr(bars[bars.length - 1].time);
}

/**
 * 是否可以把尾部增量并进缓存。
 *
 * 只有「缓存里已经有本次请求应有的数据日期」才允许合并：这种情况下增量请求必然与
 * 缓存末尾重叠，按时间合并不会留缝。缓存停更在更早一天时必须整段重取，
 * 否则 30 根增量根本追不回 800 根历史，MA233 会直接断掉。
 */
export function canMergeIncrementally(input: {
  cachedBars: readonly KlineBarRow[];
  expectedDataDate: string;
}): boolean {
  const last = lastBarDateStr(input.cachedBars);
  return last !== null && last === input.expectedDataDate;
}

/**
 * 按时间键合并缓存与增量：同 time 的新数据覆盖旧数据，结果按时间升序，
 * 超过上限时保留最新的一段（与单次请求上限一致）。
 * 绝不插入占位 bar —— 缺的时间段就该在图上断着。
 */
export function mergeKlineBars(
  cachedBars: readonly KlineBarRow[],
  incomingBars: readonly KlineBarRow[],
  cap: number
): KlineBarRow[] {
  const byTime = new Map<string, KlineBarRow>();
  for (const bar of cachedBars) byTime.set(bar.time, bar);
  // 增量在后写入：同 time 以新取的为准（当日最后一根会随盘中不断被改写）
  for (const bar of incomingBars) byTime.set(bar.time, bar);

  const merged = Array.from(byTime.values()).sort((a, b) => a.time.localeCompare(b.time));
  if (!Number.isFinite(cap) || cap <= 0 || merged.length <= cap) return merged;
  return merged.slice(merged.length - cap);
}

/**
 * 昨收口径：与 KlineProvider 的全量实现保持一致 —— 取序列倒数第二根收盘价，
 * 而不是上游的参考价字段。合并后必须重新推导，否则增量请求拿到的是
 * 「增量段自己的倒数第二根」，口径会悄悄漂移。
 */
export function resolvePreCloseFromBars(bars: readonly KlineBarRow[]): number | null {
  if (bars.length < 2) return null;
  const value = bars[bars.length - 2].close;
  return Number.isFinite(value) && value > 0 ? value : null;
}
