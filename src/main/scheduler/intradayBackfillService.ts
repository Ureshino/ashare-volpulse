import {
  getShanghaiParts,
  timestampToMinuteIndex,
  type CybScopeGroup,
  type IntradayPredictionProfile,
  type MarketPhase,
  type MultiDayBaselineResult,
} from '../../core';
import {
  MARKET_TOTAL_COMPONENTS,
  MARKET_TOTAL_SYMBOL,
  SETTING_POST_CLOSE_RECONCILED,
} from '../../shared/constants';
import {
  getCybScopeGroup,
  hasCybCrossSourceMismatch,
  hasSeriesGap,
} from '../../shared/seriesGuards';
import type { CollectorMode, IntradayDayData, ProviderId } from '../../shared/types';
import { ProviderRequestError, defaultSleep, type MarketDataProvider, type SleepLike } from '../providers';
import type { AppDatabase } from '../storage/database';
import {
  loadMarketTotalMultiDayBaseline,
  loadSymbolMultiDayBaseline,
} from '../storage/baselineLoader';
import {
  loadMarketTotalPredictionProfile,
  loadSymbolPredictionProfile,
} from '../storage/predictionProfileLoader';
import {
  BACKFILL_RETRY_COOLDOWN_MS,
  MAX_AUTO_POST_CLOSE_RECONCILE_ATTEMPTS,
  MORNING_BARS,
  SEC_15_00_SETTLE,
  SEC_15_02,
  TOTAL_DAY_BARS,
  type SchedulerMarketStore,
} from './schedulerHelpers';

const CUSTOM_INTRADAY_COOLDOWN_MS = 60_000;
const CUSTOM_INTRADAY_FAILURE_THRESHOLD = 2;

interface PostCloseReconciledRecord {
  tradeDate: string;
  symbols: string[];
}

export interface IntradayBackfillServiceOptions {
  database: AppDatabase;
  store: SchedulerMarketStore;
  primaryIntradayProvider: MarketDataProvider;
  secondaryIntradayProvider: MarketDataProvider;
  customCybScopeGroup?: CybScopeGroup;
  nowFn: () => number;
  sleepFn?: SleepLike;
  backfillDelayMs?: number;
  isStopped: () => boolean;
  onDirtyTradeDate?: (tradeDate: string) => void;
  onBackfillUpdated?: (nowMs: number) => void;
}

/**
 * 历史分时补齐、多日预测模板加载、创业板跨源基线对齐与盘后终态校准服务。
 */
export class IntradayBackfillService {
  private readonly db: AppDatabase;
  private readonly store: SchedulerMarketStore;
  private primaryIntraday: MarketDataProvider;
  private secondaryIntraday: MarketDataProvider;
  private customCybScopeGroup: CybScopeGroup;
  private readonly nowFn: () => number;
  private readonly sleepFn: SleepLike;
  private readonly backfillDelayMs: number;
  private readonly isStopped: () => boolean;
  private readonly onDirtyTradeDate?: (tradeDate: string) => void;
  private readonly onBackfillUpdated?: (nowMs: number) => void;

  private activeIntradayProvider: ProviderId | null = null;
  private customIntradayConsecutiveFailures = 0;
  private customIntradayCooldownUntil = 0;
  private readonly loadedFromDbSymbols = new Set<string>();
  private readonly predictionProfiles = new Map<string, IntradayPredictionProfile | null>();
  private readonly multiDayBaselines = new Map<string, MultiDayBaselineResult | null>();
  private readonly lastBackfillAttemptAt = new Map<string, number>();
  private readonly intradaySourceBySymbol = new Map<string, ProviderId>();
  private readonly cybRealignedGroups = new Set<string>();

  private postCloseReconciledDate: string | null = null;
  private readonly postCloseReconciledSymbols = new Set<string>();
  private readonly postCloseReconcileAttempts = new Map<string, number>();
  private postCloseSettleSnapshotDoneDate: string | null = null;
  private postCloseForceReconcilePending = false;

  constructor(options: IntradayBackfillServiceOptions) {
    this.db = options.database;
    this.store = options.store;
    this.primaryIntraday = options.primaryIntradayProvider;
    this.secondaryIntraday = options.secondaryIntradayProvider;
    this.customCybScopeGroup = options.customCybScopeGroup ?? 'custom';
    this.nowFn = options.nowFn;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.backfillDelayMs = options.backfillDelayMs ?? 150;
    this.isStopped = options.isStopped;
    this.onDirtyTradeDate = options.onDirtyTradeDate;
    this.onBackfillUpdated = options.onBackfillUpdated;
  }

  getActiveIntradayProvider(): ProviderId | null {
    return this.activeIntradayProvider;
  }

  /** 动态更新主备分时源与自定义源创业板口径组，清理相关缓存以便下次 tick 重检 */
  updateProviders(next: {
    primaryIntradayProvider: MarketDataProvider;
    secondaryIntradayProvider: MarketDataProvider;
    customCybScopeGroup: CybScopeGroup;
  }): void {
    this.primaryIntraday = next.primaryIntradayProvider;
    this.secondaryIntraday = next.secondaryIntradayProvider;
    this.customCybScopeGroup = next.customCybScopeGroup;
    this.loadedFromDbSymbols.clear();
    this.multiDayBaselines.clear();
    this.lastBackfillAttemptAt.clear();
    this.cybRealignedGroups.clear();
    this.customIntradayConsecutiveFailures = 0;
    this.customIntradayCooldownUntil = 0;
    if (this.activeIntradayProvider === 'custom' && next.primaryIntradayProvider.id !== 'custom') {
      this.activeIntradayProvider = null;
    }
  }

  resetForDateContext(displayDateChanged: boolean, displayDate: string | null): void {
    this.loadedFromDbSymbols.clear();
    this.predictionProfiles.clear();
    this.multiDayBaselines.clear();
    this.lastBackfillAttemptAt.clear();
    this.intradaySourceBySymbol.clear();
    this.cybRealignedGroups.clear();
    if (displayDateChanged) {
      this.loadPostCloseReconciledState(displayDate);
    }
  }

  requestForceReconcile(): void {
    this.postCloseForceReconcilePending = true;
    this.postCloseSettleSnapshotDoneDate = null;
    this.postCloseReconciledSymbols.clear();
    this.postCloseReconcileAttempts.clear();
    this.lastBackfillAttemptAt.clear();
  }

  clearForceReconcilePending(): void {
    this.postCloseForceReconcilePending = false;
  }

  hasForceReconcilePending(): boolean {
    return this.postCloseForceReconcilePending;
  }

  hasUnreconciledSymbol(symbols: readonly string[]): boolean {
    return symbols.some((sym) => !this.postCloseReconciledSymbols.has(sym));
  }

  isSettleSnapshotDoneFor(tradeDate: string | null): boolean {
    return tradeDate !== null && this.postCloseSettleSnapshotDoneDate === tradeDate;
  }

  markSettleSnapshotDoneFor(tradeDate: string | null): void {
    this.postCloseSettleSnapshotDoneDate = tradeDate;
  }

  shouldRunPostCloseSettleSnapshot(
    nowMs: number,
    phase: MarketPhase,
    displayTradeDate: string | null
  ): boolean {
    if (phase !== 'POST_MARKET' || !displayTradeDate) {
      return false;
    }
    const { dateStr, secondsOfDay } = getShanghaiParts(nowMs);
    if (dateStr !== displayTradeDate) {
      return false;
    }
    return (
      secondsOfDay >= SEC_15_00_SETTLE &&
      secondsOfDay < SEC_15_02 &&
      this.postCloseSettleSnapshotDoneDate !== displayTradeDate
    );
  }

  needsPostCloseReconcileForSymbol(
    symbol: string,
    nowMs: number,
    phase: MarketPhase,
    mode: CollectorMode,
    displayTradeDate: string | null
  ): boolean {
    if (!this.isPostCloseReconcileReady(nowMs, phase, mode, displayTradeDate)) {
      return false;
    }
    if (this.postCloseReconciledSymbols.has(symbol)) {
      return false;
    }
    if (
      !this.postCloseForceReconcilePending &&
      (this.postCloseReconcileAttempts.get(symbol) ?? 0) >= MAX_AUTO_POST_CLOSE_RECONCILE_ATTEMPTS
    ) {
      return false;
    }
    return true;
  }

  getPredictionProfile(
    symbol: string,
    displayTradeDate: string | null
  ): IntradayPredictionProfile | null {
    if (this.isStopped() || !displayTradeDate) return null;
    if (this.predictionProfiles.has(symbol)) {
      return this.predictionProfiles.get(symbol) ?? null;
    }
    const profile =
      symbol === MARKET_TOTAL_SYMBOL
        ? loadMarketTotalPredictionProfile(this.db, displayTradeDate)
        : loadSymbolPredictionProfile(this.db, symbol, displayTradeDate);
    this.predictionProfiles.set(symbol, profile);
    return profile;
  }

  getMultiDayBaseline(
    symbol: string,
    displayTradeDate: string | null,
    requiredCybScopeGroup?: CybScopeGroup | null
  ): MultiDayBaselineResult | null {
    if (this.isStopped() || !displayTradeDate) return null;
    const cacheKey = `${symbol}|${displayTradeDate}|${requiredCybScopeGroup ?? ''}|${this.customCybScopeGroup}`;
    if (this.multiDayBaselines.has(cacheKey)) {
      return this.multiDayBaselines.get(cacheKey) ?? null;
    }
    const baseline =
      symbol === MARKET_TOTAL_SYMBOL
        ? loadMarketTotalMultiDayBaseline(this.db, displayTradeDate)
        : loadSymbolMultiDayBaseline(this.db, symbol, displayTradeDate, {
            requiredCybScopeGroup,
            customCybScopeGroup: this.customCybScopeGroup,
          });
    this.multiDayBaselines.set(cacheKey, baseline);
    return baseline;
  }

  private invalidateMultiDayBaseline(symbol: string): void {
    const prefix = `${symbol}|`;
    for (const key of this.multiDayBaselines.keys()) {
      if (key.startsWith(prefix)) {
        this.multiDayBaselines.delete(key);
      }
    }
    if ((MARKET_TOTAL_COMPONENTS as readonly string[]).includes(symbol)) {
      const mtPrefix = `${MARKET_TOTAL_SYMBOL}|`;
      for (const key of this.multiDayBaselines.keys()) {
        if (key.startsWith(mtPrefix)) {
          this.multiDayBaselines.delete(key);
        }
      }
    }
  }

  async inferTradingDatesFromPublicIntraday(nowMs: number): Promise<string[]> {
    const dayLists = await this.fetchIntradayWithFallback('000001.SH', 5);
    if (!dayLists || this.isStopped()) return [];
    this.persistIntradayDays(dayLists);
    this.intradaySourceBySymbol.set('000001.SH', dayLists[0].source);
    this.lastBackfillAttemptAt.set('000001.SH', nowMs);
    return dayLists.map((d) => d.tradeDate).sort((a, b) => a.localeCompare(b));
  }

  async ensureIntradayBackfilled(params: {
    symbols: readonly string[];
    nowMs: number;
    phase: MarketPhase;
    mode: CollectorMode;
    displayTradeDate: string | null;
    prevTradeDate: string | null;
  }): Promise<void> {
    const { symbols, nowMs, phase, mode, displayTradeDate, prevTradeDate } = params;
    const missing: string[] = [];

    for (const sym of symbols) {
      if (!this.loadedFromDbSymbols.has(sym)) {
        this.loadSymbolFromDb(sym, displayTradeDate, prevTradeDate);
      }
      if (!this.needsBackfill(sym, nowMs, phase, mode, displayTradeDate, prevTradeDate)) {
        continue;
      }

      const lastAttempt = this.lastBackfillAttemptAt.get(sym);
      if (
        !this.postCloseForceReconcilePending &&
        lastAttempt !== undefined &&
        nowMs - lastAttempt < BACKFILL_RETRY_COOLDOWN_MS
      ) {
        continue;
      }
      missing.push(sym);
    }

    if (missing.length === 0) return;

    const isPostCloseReconcilePass = this.isPostCloseReconcileReady(
      nowMs,
      phase,
      mode,
      displayTradeDate
    );

    // 限制并发度为 2、批次间间隔 150ms，避免触发上游限流（docs/DATA_SOURCES.md §5.2）
    const concurrency = 2;
    for (let i = 0; i < missing.length; i += concurrency) {
      if (this.isStopped()) return;
      const batch = missing.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (sym) => {
          this.lastBackfillAttemptAt.set(sym, nowMs);
          if (isPostCloseReconcilePass) {
            this.postCloseReconcileAttempts.set(
              sym,
              (this.postCloseReconcileAttempts.get(sym) ?? 0) + 1
            );
          }
          // 拉取近 5 日分时（腾讯 day/query 单次已全量包含近 5 日，零额外请求），使新用户开箱即可回放最近多日
          const days = await this.fetchIntradayWithFallback(sym, 5);
          if (this.isStopped()) return;
          if (days && days.length > 0) {
            this.persistIntradayDays(days);
            this.intradaySourceBySymbol.set(sym, days[0].source);
            this.onBackfillUpdated?.(nowMs);
            this.loadSymbolFromDb(sym, displayTradeDate, prevTradeDate);
            if (isPostCloseReconcilePass) {
              this.persistPostCloseReconciledSymbol(sym, days, nowMs, phase, displayTradeDate);
            }
          }
        })
      );
      if (i + concurrency < missing.length && this.backfillDelayMs > 0 && !this.isStopped()) {
        await this.sleepFn(this.backfillDelayMs);
      }
    }
  }

  /**
   * 399006.SZ 跨源口径自动对齐：当 LIVE 快照与分时基线分属不同口径组时，
   * 尝试通过目标口径组的分时源一次性重拉 2 日基线，保持「今/昨同源」。
   */
  async maybeRealignCybIntradayBaseline(
    displayTradeDate: string | null,
    prevTradeDate: string | null
  ): Promise<void> {
    const sym = '399006.SZ';
    const snap = this.store.latestSnapshots.get(sym) ?? null;
    if (!snap || !displayTradeDate || snap.tradeDate !== displayTradeDate) return;

    const todayBars = this.store.todayBars.get(sym) ?? [];
    const prevBars = this.store.prevBars.get(sym) ?? [];
    if (
      !hasCybCrossSourceMismatch({
        symbol: sym,
        todayBars,
        prevBars,
        liveSnap: snap,
        customCybScopeGroup: this.customCybScopeGroup,
      })
    ) {
      return;
    }

    const targetGroup = getCybScopeGroup(snap.source, this.customCybScopeGroup);
    if (!targetGroup || this.cybRealignedGroups.has(targetGroup)) return;
    this.cybRealignedGroups.add(targetGroup);

    const targetProvider =
      getCybScopeGroup(this.primaryIntraday.id, this.customCybScopeGroup) === targetGroup
        ? this.primaryIntraday
        : getCybScopeGroup(this.secondaryIntraday.id, this.customCybScopeGroup) === targetGroup
          ? this.secondaryIntraday
          : null;
    if (!targetProvider) return;
    if (targetProvider.id === 'custom' && this.nowFn() < this.customIntradayCooldownUntil) {
      return;
    }
    try {
      const days = await targetProvider.fetchIntradayMinutes(sym, 2);
      if (this.isStopped() || days.length === 0) return;
      if (targetProvider.id === 'custom') {
        this.customIntradayConsecutiveFailures = 0;
        this.customIntradayCooldownUntil = 0;
      }
      this.activeIntradayProvider = targetProvider.id;
      this.persistIntradayDays(days);
      this.intradaySourceBySymbol.set(sym, days[0].source);
      this.loadSymbolFromDb(sym, displayTradeDate, prevTradeDate);
    } catch (err: unknown) {
      if (targetProvider.id === 'custom') {
        this.customIntradayConsecutiveFailures += 1;
        const nonRetryable = err instanceof ProviderRequestError && !err.retryable;
        if (nonRetryable || this.customIntradayConsecutiveFailures >= CUSTOM_INTRADAY_FAILURE_THRESHOLD) {
          this.customIntradayCooldownUntil = this.nowFn() + CUSTOM_INTRADAY_COOLDOWN_MS;
        }
      }
      // 重拉失败时保持 CROSS_SOURCE_SCOPE_MISMATCH 安全降级，绝不混除
    }
  }

  private loadPostCloseReconciledState(tradeDate: string | null): void {
    this.postCloseReconciledDate = tradeDate;
    this.postCloseReconciledSymbols.clear();
    this.postCloseReconcileAttempts.clear();
    if (!tradeDate || this.isStopped()) return;

    const stored = this.db.getSetting<PostCloseReconciledRecord>(SETTING_POST_CLOSE_RECONCILED);
    if (stored && stored.tradeDate === tradeDate && Array.isArray(stored.symbols)) {
      for (const sym of stored.symbols) {
        if (typeof sym === 'string' && sym.trim()) {
          this.postCloseReconciledSymbols.add(sym.trim().toUpperCase());
        }
      }
    }
  }

  private isPostCloseReconcileReady(
    nowMs: number,
    phase: MarketPhase,
    mode: CollectorMode,
    displayTradeDate: string | null
  ): boolean {
    if (mode !== 'REPLAY' || !displayTradeDate || phase === 'LUNCH_BREAK') {
      return false;
    }
    if (this.postCloseForceReconcilePending) {
      return true;
    }
    if (phase === 'POST_MARKET') {
      return getShanghaiParts(nowMs).secondsOfDay >= SEC_15_02;
    }
    // CLOSED_DAY 或 PRE_MARKET 复盘上一已完成交易日，终态数据已稳定可用
    return true;
  }

  private persistPostCloseReconciledSymbol(
    symbol: string,
    days: readonly IntradayDayData[],
    nowMs: number,
    phase: MarketPhase,
    displayTradeDate: string | null
  ): void {
    if (!displayTradeDate || this.isStopped()) return;
    // 15:00:01–15:01:59 期间上游分时可能尚未含完整收盘集合竞价，不提前锁定已校准标记
    if (phase === 'POST_MARKET' && getShanghaiParts(nowMs).secondsOfDay < SEC_15_02) {
      return;
    }
    const matchedDay = days.find((d) => d.tradeDate === displayTradeDate);
    if (!matchedDay || matchedDay.bars.length < TOTAL_DAY_BARS) {
      return;
    }
    const hasClosingBar = matchedDay.bars.some((b) => b.minuteIndex === TOTAL_DAY_BARS - 1);
    if (!hasClosingBar) {
      return;
    }

    if (this.postCloseReconciledDate !== displayTradeDate) {
      this.postCloseReconciledDate = displayTradeDate;
      this.postCloseReconciledSymbols.clear();
    }
    this.postCloseReconciledSymbols.add(symbol);
    this.db.setSetting<PostCloseReconciledRecord>(SETTING_POST_CLOSE_RECONCILED, {
      tradeDate: displayTradeDate,
      symbols: [...this.postCloseReconciledSymbols],
    });
  }

  private loadSymbolFromDb(
    symbol: string,
    displayTradeDate: string | null,
    prevTradeDate: string | null
  ): void {
    if (this.isStopped()) return;

    if (displayTradeDate) {
      this.store.todayBars.set(symbol, this.db.getIntradayBars(symbol, displayTradeDate));
      const a = this.db.getAuctionSnapshot(symbol, displayTradeDate);
      if (a) {
        this.store.todayAuctions.set(symbol, {
          openPrice: a.openPrice,
          auctionTurnover: a.auctionTurnover,
        });
      } else {
        this.store.todayAuctions.delete(symbol);
      }
    } else {
      this.store.todayBars.delete(symbol);
      this.store.todayAuctions.delete(symbol);
    }

    if (prevTradeDate) {
      this.store.prevBars.set(symbol, this.db.getIntradayBars(symbol, prevTradeDate));
      const pa = this.db.getAuctionSnapshot(symbol, prevTradeDate);
      if (pa) {
        this.store.prevAuctions.set(symbol, {
          openPrice: pa.openPrice,
          auctionTurnover: pa.auctionTurnover,
        });
      } else {
        this.store.prevAuctions.delete(symbol);
      }
    } else {
      this.store.prevBars.delete(symbol);
      this.store.prevAuctions.delete(symbol);
    }

    this.loadedFromDbSymbols.add(symbol);
    this.invalidateMultiDayBaseline(symbol);
    this.predictionProfiles.set(
      symbol,
      loadSymbolPredictionProfile(this.db, symbol, displayTradeDate)
    );
    if ((MARKET_TOTAL_COMPONENTS as readonly string[]).includes(symbol)) {
      const [shSym, szSym] = MARKET_TOTAL_COMPONENTS;
      if (this.loadedFromDbSymbols.has(shSym) && this.loadedFromDbSymbols.has(szSym)) {
        this.predictionProfiles.set(
          MARKET_TOTAL_SYMBOL,
          loadMarketTotalPredictionProfile(this.db, displayTradeDate)
        );
      } else {
        this.predictionProfiles.delete(MARKET_TOTAL_SYMBOL);
      }
    }
  }

  private needsBackfill(
    symbol: string,
    nowMs: number,
    phase: MarketPhase,
    mode: CollectorMode,
    displayTradeDate: string | null,
    prevTradeDate: string | null
  ): boolean {
    if (!displayTradeDate) return false;

    const prevList = this.store.prevBars.get(symbol) ?? [];
    if (prevTradeDate && prevList.length < TOTAL_DAY_BARS) {
      return true;
    }

    const todayList = this.store.todayBars.get(symbol) ?? [];
    if (mode === 'REPLAY') {
      if (phase === 'LUNCH_BREAK') {
        return todayList.length < MORNING_BARS;
      }
      if (todayList.length < TOTAL_DAY_BARS) {
        return true;
      }
      // 即使已落盘 240 根（如盘中快照拼接），盘后仍需用上游权威分时终态校准一次以补全 14:57–15:00 尾盘集合竞价
      return this.needsPostCloseReconcileForSymbol(symbol, nowMs, phase, mode, displayTradeDate);
    }

    const currentMinuteIndex = timestampToMinuteIndex(nowMs);
    if (currentMinuteIndex !== null && currentMinuteIndex > 0) {
      const expectedLastClosed = currentMinuteIndex - 1;
      if (todayList.length < currentMinuteIndex || hasSeriesGap(todayList, expectedLastClosed)) {
        return true;
      }
    }

    if (
      (phase === 'MORNING_SESSION' || phase === 'AFTERNOON_SESSION') &&
      !this.store.todayAuctions.has(symbol)
    ) {
      return true;
    }

    return false;
  }

  private async fetchIntradayWithFallback(
    symbol: string,
    days: number
  ): Promise<IntradayDayData[] | null> {
    const skipCustomDueToCooldown =
      this.primaryIntraday.id === 'custom' && this.nowFn() < this.customIntradayCooldownUntil;

    if (!skipCustomDueToCooldown) {
      try {
        const res = await this.primaryIntraday.fetchIntradayMinutes(symbol, days);
        if (res.length > 0) {
          this.activeIntradayProvider = this.primaryIntraday.id;
          if (this.primaryIntraday.id === 'custom') {
            this.customIntradayConsecutiveFailures = 0;
            this.customIntradayCooldownUntil = 0;
          }
          return res;
        }
      } catch (err: unknown) {
        if (this.primaryIntraday.id === 'custom') {
          this.customIntradayConsecutiveFailures += 1;
          const nonRetryable = err instanceof ProviderRequestError && !err.retryable;
          if (nonRetryable || this.customIntradayConsecutiveFailures >= CUSTOM_INTRADAY_FAILURE_THRESHOLD) {
            this.customIntradayCooldownUntil = this.nowFn() + CUSTOM_INTRADAY_COOLDOWN_MS;
          }
        }
        // 主分时源失败，自动回退至备用分时源
      }
    }

    try {
      const fallback = await this.secondaryIntraday.fetchIntradayMinutes(symbol, days);
      if (fallback.length > 0) {
        this.activeIntradayProvider = this.secondaryIntraday.id;
        return fallback;
      }
    } catch {
      // 双分时源均失败时保持现状，绝不补零或生成合成数据
    }

    return null;
  }

  private persistIntradayDays(days: readonly IntradayDayData[]): void {
    if (this.isStopped()) return;
    const nowMs = this.nowFn();
    for (const day of days) {
      if (day.bars.length > 0) {
        this.db.upsertIntradayBars(day.bars);
        this.invalidateMultiDayBaseline(day.symbol);
        this.onDirtyTradeDate?.(day.tradeDate);
      }
      if (day.auction) {
        this.db.upsertAuctionSnapshot({
          symbol: day.symbol,
          tradeDate: day.tradeDate,
          openPrice: day.auction.openPrice,
          auctionTurnover: day.auction.auctionTurnover,
          capturedAt: nowMs,
        });
        this.invalidateMultiDayBaseline(day.symbol);
        this.onDirtyTradeDate?.(day.tradeDate);
      }
    }
  }
}
