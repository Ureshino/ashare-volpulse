import {
  getElapsedSecondsInMinute,
  getShanghaiParts,
  shanghaiToTimestampMs,
  timestampToMinuteIndex,
  type MarketPhase,
} from '../../core';
import {
  DEFAULT_POLLING_INTERVAL_SEC,
  MAX_POLLING_INTERVAL_SEC,
  MIN_POLLING_INTERVAL_SEC,
  MONITORED_INDEX_NAMES,
  resolveMonitoredIndexSymbols,
  type CoreIndexSymbol,
  type OptionalIndexSymbol,
} from '../../shared/constants';
import type {
  CollectorMode,
  IntradayBarRow,
  ProviderId,
  QuoteSnapshot,
  WatchlistItemRow,
} from '../../shared/types';

export const TOTAL_DAY_BARS = 240;
export const MORNING_BARS = 120;
export const NON_TRADING_WAKE_INTERVAL_MS = 30_000;
export const IDLE_RECHECK_INTERVAL_MS = 5 * 60 * 1000;
export const BACKFILL_RETRY_COOLDOWN_MS = 120_000;
export const CALENDAR_REPROBE_INTERVAL_MS = 30_000;
export const UPSTREAM_SNAPSHOT_STALE_MIN_MS = 60_000;
export const MAX_RECENT_ALERTS = 100;

export const SEC_09_15 = 9 * 3600 + 15 * 60;
export const SEC_09_25 = 9 * 3600 + 25 * 60;
export const SEC_09_26 = 9 * 3600 + 26 * 60;
export const SEC_09_35 = 9 * 3600 + 35 * 60;
export const SEC_11_30 = 11 * 3600 + 30 * 60;
export const SEC_11_31 = 11 * 3600 + 31 * 60;
export const SEC_15_00 = 15 * 3600;
export const SEC_15_00_SETTLE = 15 * 3600 + 15;
export const SEC_15_02 = 15 * 3600 + 2 * 60;
export const SEC_15_05 = 15 * 3600 + 5 * 60;
export const SEC_15_10 = 15 * 3600 + 10 * 60;
export const MAX_AUTO_POST_CLOSE_RECONCILE_ATTEMPTS = 2;

export interface AuctionRecord {
  openPrice: number;
  auctionTurnover: number;
}

export interface PendingMinuteBar {
  minuteIndex: number;
  price: number;
  cumVolume: number;
  cumTurnover: number;
  source: ProviderId;
}

/** 调度器各子模块共享的内存行情状态容器 */
export interface SchedulerMarketStore {
  readonly latestSnapshots: Map<string, QuoteSnapshot>;
  readonly todayBars: Map<string, IntradayBarRow[]>;
  readonly prevBars: Map<string, IntradayBarRow[]>;
  readonly todayAuctions: Map<string, AuctionRecord>;
  readonly prevAuctions: Map<string, AuctionRecord>;
}

export function createSchedulerMarketStore(): SchedulerMarketStore {
  return {
    latestSnapshots: new Map(),
    todayBars: new Map(),
    prevBars: new Map(),
    todayAuctions: new Map(),
    prevAuctions: new Map(),
  };
}

export function clearSchedulerMarketStore(store: SchedulerMarketStore): void {
  store.todayBars.clear();
  store.prevBars.clear();
  store.todayAuctions.clear();
  store.prevAuctions.clear();
  store.latestSnapshots.clear();
}

export function clampPollingInterval(sec: number): number {
  if (!Number.isFinite(sec)) return DEFAULT_POLLING_INTERVAL_SEC;
  return Math.max(MIN_POLLING_INTERVAL_SEC, Math.min(MAX_POLLING_INTERVAL_SEC, Math.round(sec)));
}

/** 获取 YYYY-MM-DD 对应的星期几（0=周日 .. 6=周六，独立于宿主机时区） */
export function getDateWeekday(dateStr: string): number {
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return 0;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

/** 计算给定日期 YYYY-MM-DD 的下一个自然日 YYYY-MM-DD */
export function nextCalendarDate(dateStr: string): string {
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateStr;
  const next = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1));
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 将实时快照时间戳映射到连续交易分钟索引与秒数：
 * - 常规交易时间严格复用 src/core/tradingClock.ts
 * - 兼容上游真实延迟推送的午盘闭合（11:30:01–11:31:00 → 119）与收盘集合竞价（15:00:01–15:05:00 → 239）
 */
export function resolveSnapshotMinute(
  timestampMs: number
): { minuteIndex: number; elapsedSeconds: number } | null {
  const directIdx = timestampToMinuteIndex(timestampMs);
  if (directIdx !== null) {
    return {
      minuteIndex: directIdx,
      elapsedSeconds: getElapsedSecondsInMinute(timestampMs) ?? 60,
    };
  }
  const { secondsOfDay } = getShanghaiParts(timestampMs);
  if (secondsOfDay > SEC_11_30 && secondsOfDay <= SEC_11_31) {
    return { minuteIndex: 119, elapsedSeconds: 60 };
  }
  if (secondsOfDay > SEC_15_00 && secondsOfDay <= SEC_15_05) {
    return { minuteIndex: 239, elapsedSeconds: 60 };
  }
  return null;
}

export function computeWatchlistSignature(items: readonly WatchlistItemRow[]): string {
  return items
    .map(
      (i) =>
        `${i.symbol}:${i.sortOrder}:${i.alertEnabled ? 1 : 0}:${i.customThresholdsJson ?? ''}`
    )
    .join('|');
}

export function collectMonitoredSymbols(
  enabledOptionalIndices: readonly OptionalIndexSymbol[],
  enabledCoreIndices: readonly CoreIndexSymbol[],
  watchlistItems: readonly WatchlistItemRow[]
): string[] {
  const result: string[] = resolveMonitoredIndexSymbols(enabledOptionalIndices, enabledCoreIndices);
  const seen = new Set<string>(result);
  for (const item of watchlistItems) {
    const sym = item.symbol.trim().toUpperCase();
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      result.push(sym);
    }
  }
  return result;
}

export function buildSymbolNameLookup(
  watchlistItems: readonly WatchlistItemRow[]
): Map<string, string> {
  const map = new Map<string, string>(Object.entries(MONITORED_INDEX_NAMES));
  for (const item of watchlistItems) {
    map.set(item.symbol.trim().toUpperCase(), item.name);
  }
  return map;
}

export interface NextWakeDelayParams {
  nowMs: number;
  mode: CollectorMode;
  lastPhase: MarketPhase;
  effectiveIntervalSec: number;
  displayTradeDate: string | null;
  needsCalendarTodayReprobe: boolean;
  hasUnreconciledPostClose: boolean;
  isSettleSnapshotDoneForToday: boolean;
}

export function computeNextWakeDelayMs(params: NextWakeDelayParams): number {
  const { nowMs, mode, lastPhase, effectiveIntervalSec } = params;
  if (mode === 'LIVE') {
    return effectiveIntervalSec * 1000;
  }

  const { dateStr: todayStr } = getShanghaiParts(nowMs);

  if (lastPhase === 'PRE_MARKET') {
    const openAuctionMs = shanghaiToTimestampMs(todayStr, 9, 15, 0);
    const remaining = openAuctionMs - nowMs;
    if (remaining > 0) {
      return Math.max(1_000, Math.min(NON_TRADING_WAKE_INTERVAL_MS, remaining));
    }
    return 1_000;
  }

  if (lastPhase === 'LUNCH_BREAK') {
    const afternoonOpenMs = shanghaiToTimestampMs(todayStr, 13, 0, 0);
    const remaining = afternoonOpenMs - nowMs;
    if (remaining > 0) {
      return Math.max(1_000, Math.min(NON_TRADING_WAKE_INTERVAL_MS, remaining));
    }
    return 1_000;
  }

  // 工作日开盘窗内待确认今日是否开市（无 Key 降级场景）：30s 轻量检查
  if (params.needsCalendarTodayReprobe) {
    return NON_TRADING_WAKE_INTERVAL_MS;
  }

  // 收盘集合竞价结算过渡窗（15:00:01–15:02:00）：
  // 先在 15:00:15 补抓一次收盘竞价快照，再于 15:02:00 自动用上游权威分时线校准终态 240 根分钟线
  if (lastPhase === 'POST_MARKET' && params.displayTradeDate === todayStr) {
    const { secondsOfDay } = getShanghaiParts(nowMs);
    if (params.hasUnreconciledPostClose) {
      if (secondsOfDay < SEC_15_00_SETTLE && !params.isSettleSnapshotDoneForToday) {
        const settleMs = shanghaiToTimestampMs(todayStr, 15, 0, 15);
        return Math.max(1_000, settleMs - nowMs);
      }
      if (secondsOfDay < SEC_15_02) {
        const reconcileMs = shanghaiToTimestampMs(todayStr, 15, 2, 0);
        return Math.max(1_000, reconcileMs - nowMs);
      }
    }
  }

  // 盘后与非交易日：零高频行情请求，仅保留纯本地时钟轻量唤醒以便跨日准点开盘
  const nextDay = nextCalendarDate(todayStr);
  const nextDayOpenMs = shanghaiToTimestampMs(nextDay, 9, 15, 0);
  const remaining = nextDayOpenMs - nowMs;
  if (remaining > 0) {
    return Math.max(1_000, Math.min(IDLE_RECHECK_INTERVAL_MS, remaining));
  }
  return IDLE_RECHECK_INTERVAL_MS;
}
