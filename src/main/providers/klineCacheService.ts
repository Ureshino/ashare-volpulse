/**
 * K 线取数的缓存门面：在 KlineProvider 之上加一层本地文件缓存。
 *
 * 三种路径，按代价从低到高：
 *
 * 1. **整段命中**：缓存最后一根就是本次应有的数据日期、且年龄在 TTL 内 → 直接返回，
 *    一个请求都不发。非盘中（盘后/周末/节假日）TTL 为无穷，所以反复切股切周期几乎零请求。
 * 2. **尾部增量**：缓存已包含当日数据但已过期（盘中常态）→ 只取最近 10/30 根，
 *    按时间合并进缓存。800 根的分钟K 因此变成一次 30 根的轻请求。
 * 3. **整段回源**：跨日后的首次请求 / 缓存缺失 / 增量失败 → 走原来的完整取数。
 *
 * 失败兜底：完整取数彻底失败（如东财与腾讯同时不可用）但有旧缓存时，返回旧缓存并
 * 标记 degraded + 原因，让界面能说清「这是本地缓存，不是实时数据」——
 * 绝不静默把过期数据当成实时数据。
 */

import type { KlinePeriod, KlineResponse, MinuteKlinePeriod } from '../../shared/kline';
import {
  buildKlineCacheKey,
  canMergeIncrementally,
  isKlineCacheFresh,
  lastBarDateStr,
  mergeKlineBars,
  resolveExpectedDataDate,
  resolveIncrementalFetchCount,
  resolveKlineBarCap,
  resolvePreCloseFromBars,
} from '../../core/klineCachePolicy';
import type { MarketPhase } from '../../core/tradingClock';
import type { KlineProvider } from './klineProvider';
import type { KlineCacheEntry, KlineCacheStore } from '../storage/klineCacheStore';
import { KLINE_CACHE_VERSION } from '../../core/klineCachePolicy';

/** 每次取数时现算的时钟上下文（由主进程提供，便于测试注入固定时钟） */
export interface KlineCacheClockContext {
  nowMs: number;
  phase: MarketPhase;
  todayStr: string;
  prevTradingDate: string | null;
}

export interface KlineCacheServiceOptions {
  provider: KlineProvider;
  store: KlineCacheStore;
  /** 现算时钟上下文；每次请求调用一次，不缓存，避免跨阶段用旧 phase */
  resolveClockContext: () => KlineCacheClockContext;
  /** 只缓存自选股（用户要求：先把自选股数据本地化，避免接口被大量占用） */
  isCacheable?: (symbol: string) => boolean;
}

export type KlineFetchMode = 'cache' | 'incremental' | 'full' | 'stale-cache';

export interface KlineFetchResult extends KlineResponse {
  /** 本次走了哪条路径，便于日志与界面提示（不进 IPC 契约，仅内部观测） */
  fetchMode?: KlineFetchMode;
}

export class KlineCacheService {
  private readonly provider: KlineProvider;
  private readonly store: KlineCacheStore;
  private readonly resolveClockContext: () => KlineCacheClockContext;
  private readonly isCacheable: (symbol: string) => boolean;

  constructor(options: KlineCacheServiceOptions) {
    this.provider = options.provider;
    this.store = options.store;
    this.resolveClockContext = options.resolveClockContext;
    this.isCacheable = options.isCacheable ?? (() => true);
  }

  async fetchDaily(symbol: string, options: { forceRefresh?: boolean } = {}): Promise<KlineResponse> {
    return this.fetchWithCache(symbol, 'day', options);
  }

  async fetchMinute(
    symbol: string,
    period: MinuteKlinePeriod,
    options: { forceRefresh?: boolean } = {}
  ): Promise<KlineResponse> {
    return this.fetchWithCache(symbol, period, options);
  }

  private async fetchWithCache(
    rawSymbol: string,
    period: KlinePeriod,
    options: { forceRefresh?: boolean }
  ): Promise<KlineResponse> {
    const symbol = rawSymbol.trim().toUpperCase();
    const ctx = this.resolveClockContext();
    const expectedDataDate = resolveExpectedDataDate({
      phase: ctx.phase,
      todayStr: ctx.todayStr,
      prevTradingDate: ctx.prevTradingDate,
    });
    const cacheable = this.isCacheable(symbol);
    const entry = cacheable ? this.store.read(symbol, period) : null;

    // 用户点了「立即刷新」：跳过缓存回答，但仍然复用增量（轻请求）而不整车重取
    if (
      entry &&
      !options.forceRefresh &&
      isKlineCacheFresh({
        cachedAt: entry.cachedAt,
        cachedLastBarDate: entry.lastBarDate,
        expectedDataDate,
        nowMs: ctx.nowMs,
        period,
        phase: ctx.phase,
      })
    ) {
      return toResponse(entry, true, entry.cachedAt);
    }

    if (entry && canMergeIncrementally({ cachedBars: entry.bars, expectedDataDate })) {
      try {
        return await this.fetchIncremental(symbol, period, entry, ctx);
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[kline-cache] ${symbol} ${period} 增量失败，改整段回源：${reason}`);
      }
    }

    try {
      const fresh = await this.fetchFull(symbol, period);
      if (cacheable) this.writeCache(symbol, period, fresh, ctx.nowMs);
      return fresh;
    } catch (err: unknown) {
      // 整体失败：有旧缓存就降级展示，并明确说明这不是实时数据
      if (entry && entry.bars.length > 0) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[kline-cache] ${symbol} ${period} 回源失败，改用本地缓存：${reason}`);
        return {
          ...toResponse(entry, true, entry.cachedAt),
          degraded: true,
          degradedReason: `上游取数失败（${reason}），当前展示本地缓存（${formatCacheTime(entry.cachedAt)} 写入）`,
        };
      }
      throw err;
    }
  }

  private async fetchIncremental(
    symbol: string,
    period: KlinePeriod,
    entry: KlineCacheEntry,
    ctx: KlineCacheClockContext
  ): Promise<KlineResponse> {
    const count = resolveIncrementalFetchCount(period);
    const partial =
      period === 'day'
        ? await this.provider.fetchDaily(symbol, { limit: count })
        : await this.provider.fetchMinute(symbol, period as MinuteKlinePeriod, { limit: count });

    if (partial.bars.length === 0) {
      // 增量拿到空序列：不能用「空」覆盖完整历史，退回整段回源
      return this.fetchFull(symbol, period);
    }

    const bars = mergeKlineBars(entry.bars, partial.bars, resolveKlineBarCap(period));
    const merged: KlineResponse = {
      symbol,
      name: partial.name ?? entry.name,
      period,
      bars,
      preClose: resolvePreCloseFromBars(bars),
      source: partial.source,
      degraded: partial.degraded,
      degradedReason: partial.degradedReason,
      fromCache: true,
      cachedAt: ctx.nowMs,
    };
    this.writeCache(symbol, period, merged, ctx.nowMs);
    return merged;
  }

  private async fetchFull(symbol: string, period: KlinePeriod): Promise<KlineResponse> {
    if (period === 'day') return this.provider.fetchDaily(symbol);
    return this.provider.fetchMinute(symbol, period as MinuteKlinePeriod);
  }

  private writeCache(
    symbol: string,
    period: KlinePeriod,
    response: KlineResponse,
    nowMs: number
  ): void {
    // 空序列不写缓存：否则「今天还没开盘」会把空结果固化成命中，之后再也刷不出数据
    if (response.bars.length === 0) return;
    this.store.write({
      version: KLINE_CACHE_VERSION,
      symbol,
      period,
      name: response.name,
      source: response.source,
      degraded: response.degraded,
      degradedReason: response.degradedReason,
      cachedAt: nowMs,
      lastBarDate: lastBarDateStr(response.bars),
      bars: response.bars,
    });
  }
}

function toResponse(entry: KlineCacheEntry, fromCache: boolean, cachedAt: number): KlineResponse {
  return {
    symbol: entry.symbol,
    name: entry.name,
    period: entry.period,
    bars: entry.bars,
    preClose: resolvePreCloseFromBars(entry.bars),
    source: entry.source,
    degraded: entry.degraded,
    degradedReason: entry.degradedReason,
    fromCache,
    cachedAt,
  };
}

/** 缓存写入时间 → 「HH:mm」，用于界面与降级原因文案 */
export function formatCacheTime(cachedAt: number): string {
  const d = new Date(cachedAt + 8 * 60 * 60 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 供日志/调试使用的缓存键（与文件命名解耦） */
export function describeCacheKey(symbol: string, period: KlinePeriod): string {
  return buildKlineCacheKey(symbol, period);
}
