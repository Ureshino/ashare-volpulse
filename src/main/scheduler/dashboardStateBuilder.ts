import {
  AlertEngine,
  DEFAULT_BASELINE_MODE,
  DEFAULT_ENERGY_CONFIG,
  ThresholdAlertEngine,
  aggregateMarketTotalAuction,
  aggregateMarketTotalSeries,
  aggregateMarketTotalSnapshot,
  createBaselineMeta,
  evaluateEnergy,
  formatBaselineCopy,
  getElapsedSecondsInMinute,
  resolveAlertConfig,
  timestampToMinuteIndex,
  type AlertRuleConfig,
  type BaselineMode,
  type CybScopeGroup,
  type EnergyEngineConfig,
  type IntradayPredictionProfile,
  type MarketPhase,
  type MultiDayBaselineResult,
  type SymbolAlertOverride,
  type SymbolTurnoverSnapshot,
  type ThresholdMarketObservation,
  type ThresholdSymbolObservation,
} from '../../core';
import {
  MARKET_TOTAL_COMPONENTS,
  MARKET_TOTAL_SYMBOL,
  resolveDisplayedIndices,
  type CoreIndexSymbol,
  type ManagedDisplayIndexSymbol,
  type OptionalIndexSymbol,
} from '../../shared/constants';
import {
  hasCybCrossSourceMismatch,
  hasSeriesGap,
  resolveActiveCybScopeGroup,
  toAggregatorBars,
} from '../../shared/seriesGuards';
import {
  DEFAULT_MARKET_THRESHOLD_RULES,
  sanitizeIndexThresholdRules,
  sanitizeMarketThresholdRules,
} from '../../shared/thresholdRules';
import type {
  AlertEventInput,
  CalendarSource,
  CollectorMode,
  CollectorStatus,
  ManagedIndexThresholdMap,
  MarketDashboardState,
  MarketThresholdRules,
  MarketTotalState,
  ProviderId,
  SymbolEnergySnapshot,
  WatchlistItemRow,
} from '../../shared/types';
import type { AppDatabase } from '../storage/database';
import {
  parseWatchlistAlertOverride,
  parseWatchlistThresholdRules,
} from '../storage/watchlistService';
import {
  MAX_RECENT_ALERTS,
  MORNING_BARS,
  TOTAL_DAY_BARS,
  UPSTREAM_SNAPSHOT_STALE_MIN_MS,
  resolveSnapshotMinute,
  type SchedulerMarketStore,
} from './schedulerHelpers';
import type { SnapshotFailoverStatus } from './snapshotFailoverManager';

export interface DashboardStateBuilderOptions {
  database: AppDatabase;
  store: SchedulerMarketStore;
  getPredictionProfile: (
    symbol: string,
    displayTradeDate: string | null
  ) => IntradayPredictionProfile | null;
  getMultiDayBaseline?: (
    symbol: string,
    displayTradeDate: string | null,
    requiredCybScopeGroup?: CybScopeGroup | null
  ) => MultiDayBaselineResult | null;
  baselineMode?: BaselineMode;
  customCybScopeGroup?: CybScopeGroup;
  customProviderDisplayName?: string | null;
  energyConfig?: Partial<EnergyEngineConfig>;
  alertConfig?: Partial<AlertRuleConfig>;
  marketThresholds?: MarketThresholdRules;
  indexThresholds?: ManagedIndexThresholdMap;
  isStopped: () => boolean;
  onAlertTriggered?: (event: AlertEventInput) => void;
}

export interface DashboardBuildContext {
  mode: CollectorMode;
  phase: MarketPhase;
  nowMs: number;
  displayTradeDate: string | null;
  prevTradeDate: string | null;
  calendarSource: CalendarSource;
  calendarDegraded: boolean;
  activeIntradayProvider: ProviderId | null;
  failoverStatus: SnapshotFailoverStatus;
  enabledCoreIndices: readonly CoreIndexSymbol[];
  enabledOptionalIndices: readonly OptionalIndexSymbol[];
  watchlistItems: readonly WatchlistItemRow[];
}

export interface StoppedFallbackContext {
  phase: MarketPhase;
  displayTradeDate: string | null;
  prevTradeDate: string | null;
  calendarSource: CalendarSource;
  calendarDegraded: boolean;
  activeIntradayProvider: ProviderId | null;
  failoverStatus: SnapshotFailoverStatus;
}

/**
 * 看板全量状态与告警组装器：
 * - 统一调用 src/core/ 聚合沪深两市总成交额（000001.SH + 399106.SZ）、计算指数与自选股能量指标
 * - 负责数据陈旧判定、跨源口径降级保护、缺口检测与快速放缩量告警评估派发
 */
export class DashboardStateBuilder {
  private readonly db: AppDatabase;
  private readonly store: SchedulerMarketStore;
  private readonly getPredictionProfile: DashboardStateBuilderOptions['getPredictionProfile'];
  private readonly getMultiDayBaseline?: DashboardStateBuilderOptions['getMultiDayBaseline'];
  private readonly isStopped: () => boolean;
  private readonly onAlertTriggered?: (event: AlertEventInput) => void;

  private readonly alertEngine: AlertEngine;
  private readonly thresholdAlertEngine = new ThresholdAlertEngine();
  private hydratedTradeDate: string | null = null;
  private baselineMode: BaselineMode;
  private customCybScopeGroup: CybScopeGroup;
  private customProviderDisplayName: string | null;
  private energyConfig: EnergyEngineConfig;
  private marketThresholds: MarketThresholdRules;
  private indexThresholds: ManagedIndexThresholdMap;
  private readonly recentAlerts: AlertEventInput[] = [];

  constructor(options: DashboardStateBuilderOptions) {
    this.db = options.database;
    this.store = options.store;
    this.getPredictionProfile = options.getPredictionProfile;
    this.getMultiDayBaseline = options.getMultiDayBaseline;
    this.baselineMode = options.baselineMode ?? DEFAULT_BASELINE_MODE;
    this.customCybScopeGroup = options.customCybScopeGroup ?? 'custom';
    this.customProviderDisplayName = options.customProviderDisplayName ?? null;
    this.isStopped = options.isStopped;
    this.onAlertTriggered = options.onAlertTriggered;

    this.energyConfig = {
      ...DEFAULT_ENERGY_CONFIG,
      ...(options.energyConfig ?? {}),
    };
    this.alertEngine = new AlertEngine({
      ...(options.energyConfig?.slopeWindow !== undefined
        ? { slopeWindow: options.energyConfig.slopeWindow }
        : {}),
      ...(options.alertConfig ?? {}),
    });
    this.marketThresholds = sanitizeMarketThresholdRules(
      options.marketThresholds,
      DEFAULT_MARKET_THRESHOLD_RULES
    );
    this.indexThresholds = sanitizeIndexThresholdRules(options.indexThresholds, {});
  }

  updateBaselineMode(mode: BaselineMode): void {
    this.baselineMode = mode;
  }

  updateCustomProviderMeta(
    customCybScopeGroup: CybScopeGroup,
    customProviderDisplayName: string | null
  ): void {
    this.customCybScopeGroup = customCybScopeGroup;
    this.customProviderDisplayName = customProviderDisplayName;
  }

  updateMarketThresholds(next: MarketThresholdRules | null | undefined): void {
    this.marketThresholds = sanitizeMarketThresholdRules(next, DEFAULT_MARKET_THRESHOLD_RULES);
  }

  updateIndexThresholds(next: ManagedIndexThresholdMap | null | undefined): void {
    this.indexThresholds = sanitizeIndexThresholdRules(next, {});
  }

  updateEnergyConfig(next: Partial<EnergyEngineConfig>): void {
    this.energyConfig = {
      ...this.energyConfig,
      ...next,
    };
    if (next.slopeWindow !== undefined) {
      this.alertEngine.updateGlobalConfig({ slopeWindow: next.slopeWindow });
    }
  }

  updateAlertConfig(next: Partial<AlertRuleConfig>): void {
    this.alertEngine.updateGlobalConfig(next);
    if (next.slopeWindow !== undefined) {
      this.energyConfig = {
        ...this.energyConfig,
        slopeWindow: next.slopeWindow,
      };
    }
  }

  resetAlertContextForDate(displayDate: string | null): void {
    this.alertEngine.resetCooldowns();
    this.hydrateThresholdEngineForDate(displayDate);
    this.loadRecentAlertsFromDb(displayDate);
  }

  private hydrateThresholdEngineForDate(displayDate: string | null): void {
    if (!displayDate || this.isStopped()) {
      this.hydratedTradeDate = null;
      this.thresholdAlertEngine.resetForTradeDate(displayDate, []);
      return;
    }
    this.hydratedTradeDate = displayDate;
    const hydratedKeys = this.db.getTriggeredRuleKeys(displayDate);
    this.thresholdAlertEngine.resetForTradeDate(displayDate, hydratedKeys);
  }

  buildStoppedFallbackState(
    latestState: MarketDashboardState | null,
    ctx: StoppedFallbackContext
  ): MarketDashboardState {
    if (latestState) {
      return latestState;
    }
    return {
      status: {
        mode: 'IDLE',
        phase: ctx.phase,
        tradeDate: ctx.displayTradeDate,
        prevTradeDate: ctx.prevTradeDate,
        activeSnapshotProvider: null,
        activeIntradayProvider: ctx.activeIntradayProvider,
        calendarSource: ctx.calendarSource,
        calendarDegraded: ctx.calendarDegraded,
        pollingIntervalSec: ctx.failoverStatus.effectiveIntervalSec,
        configuredIntervalSec: ctx.failoverStatus.configuredIntervalSec,
        lastUpdatedAt: ctx.failoverStatus.lastUpdatedAt,
        lastLatencyMs: ctx.failoverStatus.lastLatencyMs,
        consecutiveFailures: ctx.failoverStatus.consecutiveFailures,
        stale: false,
        degraded: false,
        degradedReasons: [],
        baselineMode: this.baselineMode,
        customProviderDisplayName: this.customProviderDisplayName,
      },
      marketTotal: {
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: ctx.displayTradeDate,
        prevTradeDate: ctx.prevTradeDate,
        cumTurnover: null,
        shTurnover: null,
        szTurnover: null,
        auctionTurnover: null,
        prevAuctionTurnover: null,
        prevFullDayTurnover: null,
        metrics: null,
        todaySeries: [],
        prevSeries: [],
        degraded: true,
        degradedReason: 'SCHEDULER_STOPPED',
      },
      indices: [],
      watchlist: [],
      recentAlerts: [...this.recentAlerts],
    };
  }

  buildDashboardState(ctx: DashboardBuildContext): MarketDashboardState {
    const degradedReasons: string[] = [];

    if (ctx.calendarDegraded) {
      degradedReasons.push(`CALENDAR_${ctx.calendarSource.toUpperCase()}`);
    }
    if (ctx.failoverStatus.activeSnapshotProvider === 'hithink') {
      degradedReasons.push('SNAPSHOT_HITHINK_EMERGENCY_FALLBACK');
    }
    if (ctx.failoverStatus.consecutiveFailures > 0) {
      degradedReasons.push(`SNAPSHOT_FAILURES_${ctx.failoverStatus.consecutiveFailures}`);
    }

    const stale = this.isLiveSnapshotStale(ctx);
    if (stale) {
      degradedReasons.push('DATA_STALE');
    }

    const currentMinuteIndex = timestampToMinuteIndex(ctx.nowMs);
    const currentElapsedSec = getElapsedSecondsInMinute(ctx.nowMs) ?? 60;

    // 1. 计算沪深两市总成交额（严格使用 000001.SH + 399106.SZ）
    const { state: marketTotal, thresholdObservation: marketThresholdObservation } =
      this.buildMarketTotalState(ctx, currentMinuteIndex, currentElapsedSec, stale);
    if (marketTotal.degraded) {
      degradedReasons.push(`MARKET_TOTAL_${marketTotal.degradedReason ?? 'DEGRADED'}`);
    }

    // 2. 计算已开启展示的主要板块指数 + 可选扩展指数
    const displayedIndices = resolveDisplayedIndices(
      ctx.enabledOptionalIndices,
      ctx.enabledCoreIndices
    );
    const displayedIndexSet = new Set(displayedIndices.map((meta) => meta.symbol));
    const thresholdSymbolObservations: ThresholdSymbolObservation[] = [];

    const indices = displayedIndices.map((meta) => {
      const symbolState = this.buildSymbolState({
        ctx,
        symbol: meta.symbol,
        name: meta.name,
        isIndex: true,
        scope: meta.scope,
        scopeDetail: meta.scopeDetail,
        symbolOverride: null,
        currentMinuteIndex,
        currentElapsedSec,
        globalStale: stale,
      });
      const indexRule = this.indexThresholds[meta.symbol as ManagedDisplayIndexSymbol];
      if (indexRule) {
        const snap = symbolState.quote;
        const snapshotValid =
          ctx.mode === 'LIVE' &&
          snap !== null &&
          (!ctx.displayTradeDate || snap.tradeDate === ctx.displayTradeDate);
        thresholdSymbolObservations.push({
          symbol: symbolState.symbol,
          name: symbolState.name,
          alertEnabled: indexRule.enabled !== false,
          snapshotValid,
          price: snap?.price ?? null,
          prevClose: snap?.prevClose ?? null,
          changePct: snap?.changePct ?? null,
          minuteIndex:
            snap !== null
              ? (resolveSnapshotMinute(snap.timestampMs)?.minuteIndex ?? currentMinuteIndex)
              : currentMinuteIndex,
          rules: indexRule,
        });
      }
      return symbolState;
    });

    // 3. 计算用户自选股（若历史库存在已开启为展示指数的同代码，去重避免重复渲染与告警）
    const watchlist = ctx.watchlistItems
      .filter((item) => !displayedIndexSet.has(item.symbol.trim().toUpperCase()))
      .map((item) => {
        const normalizedSym = item.symbol.trim().toUpperCase();
        const symbolState = this.buildSymbolState({
          ctx,
          symbol: normalizedSym,
          name: item.name,
          isIndex: false,
          symbolOverride: parseWatchlistAlertOverride(item),
          currentMinuteIndex,
          currentElapsedSec,
          globalStale: stale,
        });
        const stockRules = parseWatchlistThresholdRules(item);
        if (stockRules) {
          const snap = symbolState.quote;
          const snapshotValid =
            ctx.mode === 'LIVE' &&
            snap !== null &&
            (!ctx.displayTradeDate || snap.tradeDate === ctx.displayTradeDate);
          thresholdSymbolObservations.push({
            symbol: symbolState.symbol,
            name: symbolState.name,
            alertEnabled: item.alertEnabled,
            snapshotValid,
            price: snap?.price ?? null,
            prevClose: snap?.prevClose ?? null,
            changePct: snap?.changePct ?? null,
            minuteIndex:
              snap !== null
                ? (resolveSnapshotMinute(snap.timestampMs)?.minuteIndex ?? currentMinuteIndex)
                : currentMinuteIndex,
            rules: stockRules,
          });
        }
        return symbolState;
      });

    // 4. 评估阈值提醒（两市成交额里程碑/预测 + 已展示受管指数与自选股价格/涨跌幅）
    // 严格独立于顶层 status.degraded（避免无 API Key 的 calendarDegraded 拦截提醒）
    if (ctx.displayTradeDate && this.hydratedTradeDate !== ctx.displayTradeDate) {
      this.hydrateThresholdEngineForDate(ctx.displayTradeDate);
    }
    const thresholdResult = this.thresholdAlertEngine.evaluate({
      mode: ctx.mode,
      phase: ctx.phase,
      tradeDate: ctx.displayTradeDate,
      timestampMs: ctx.nowMs,
      globalAlertsEnabled: this.alertEngine.getGlobalConfig().enabled,
      globalStale: stale,
      currentMinuteIndex,
      marketRules: this.marketThresholds,
      marketObservation: marketThresholdObservation,
      symbols: thresholdSymbolObservations,
    });
    for (const event of thresholdResult.triggeredEvents) {
      this.recordAndDispatchAlert(event);
    }

    const status: CollectorStatus = {
      mode: ctx.mode,
      phase: ctx.phase,
      tradeDate: ctx.displayTradeDate,
      prevTradeDate: ctx.prevTradeDate,
      activeSnapshotProvider:
        ctx.mode === 'LIVE' ? ctx.failoverStatus.activeSnapshotProvider : null,
      activeIntradayProvider: ctx.activeIntradayProvider,
      calendarSource: ctx.calendarSource,
      calendarDegraded: ctx.calendarDegraded,
      pollingIntervalSec: ctx.failoverStatus.effectiveIntervalSec,
      configuredIntervalSec: ctx.failoverStatus.configuredIntervalSec,
      lastUpdatedAt: ctx.failoverStatus.lastUpdatedAt,
      lastLatencyMs: ctx.failoverStatus.lastLatencyMs,
      consecutiveFailures: ctx.failoverStatus.consecutiveFailures,
      stale,
      degraded: degradedReasons.length > 0,
      degradedReasons,
      baselineMode: this.baselineMode,
      customProviderDisplayName: this.customProviderDisplayName,
    };

    return {
      status,
      marketTotal,
      indices,
      watchlist,
      recentAlerts: [...this.recentAlerts],
    };
  }

  private loadRecentAlertsFromDb(tradeDate: string | null): void {
    this.recentAlerts.length = 0;
    if (!tradeDate || this.isStopped()) return;

    const rows = this.db.getAlertEvents(tradeDate, MAX_RECENT_ALERTS);
    for (const row of rows) {
      this.recentAlerts.push({
        symbol: row.symbol,
        name: row.name,
        tradeDate: row.tradeDate,
        minuteIndex: row.minuteIndex,
        eventType: row.eventType,
        direction: row.direction,
        slope: row.slope,
        windowMultiple: row.windowMultiple,
        cumRatio: row.cumRatio,
        ruleKey: row.ruleKey,
        thresholdMeta: row.thresholdMeta,
        message: row.message,
        createdAt: row.createdAt,
      });
    }
  }

  private isLiveSnapshotStale(ctx: DashboardBuildContext): boolean {
    if (ctx.mode !== 'LIVE') return false;

    const { effectiveIntervalSec, lastUpdatedAt } = ctx.failoverStatus;
    const pollStaleThresholdMs = Math.max(15_000, effectiveIntervalSec * 3_000);
    if (lastUpdatedAt === null || ctx.nowMs - lastUpdatedAt > pollStaleThresholdMs) {
      return true;
    }

    // 连续竞价阶段同时校验核心行情自带时间戳，捕获上游冻结返回过期数据的场景
    if (ctx.phase === 'MORNING_SESSION' || ctx.phase === 'AFTERNOON_SESSION') {
      const upstreamStaleThresholdMs = Math.max(
        UPSTREAM_SNAPSHOT_STALE_MIN_MS,
        effectiveIntervalSec * 4_000
      );
      for (const sym of MARKET_TOTAL_COMPONENTS) {
        const snap = this.store.latestSnapshots.get(sym);
        if (!snap) continue;
        if (ctx.displayTradeDate && snap.tradeDate !== ctx.displayTradeDate) {
          return true;
        }
        if (ctx.nowMs - snap.timestampMs > upstreamStaleThresholdMs) {
          return true;
        }
      }
    }

    return false;
  }

  private expectedTodayLastClosedIndex(
    mode: CollectorMode,
    phase: MarketPhase,
    evalMinuteIndex: number | null
  ): number | null {
    if (mode === 'REPLAY') {
      if (phase === 'LUNCH_BREAK') return MORNING_BARS - 1;
      return TOTAL_DAY_BARS - 1;
    }
    if (evalMinuteIndex === null) return null;
    return evalMinuteIndex - 1;
  }

  private buildMarketTotalState(
    ctx: DashboardBuildContext,
    currentMinuteIndex: number | null,
    currentElapsedSec: number,
    globalStale: boolean
  ): { state: MarketTotalState; thresholdObservation: ThresholdMarketObservation } {
    const [shSym, szSym] = MARKET_TOTAL_COMPONENTS;
    const shTodayBars = this.store.todayBars.get(shSym) ?? [];
    const szTodayBars = this.store.todayBars.get(szSym) ?? [];
    const shPrevBars = this.store.prevBars.get(shSym) ?? [];
    const szPrevBars = this.store.prevBars.get(szSym) ?? [];

    const todayAggSeries = aggregateMarketTotalSeries(
      toAggregatorBars(shTodayBars),
      toAggregatorBars(szTodayBars)
    );
    const prevAggSeries = aggregateMarketTotalSeries(
      toAggregatorBars(shPrevBars),
      toAggregatorBars(szPrevBars)
    );

    const todayAuctionInputs = [shSym, szSym]
      .map((sym) => {
        const a = this.store.todayAuctions.get(sym);
        return a && ctx.displayTradeDate
          ? { symbol: sym, tradeDate: ctx.displayTradeDate, auctionTurnover: a.auctionTurnover }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const todayAggAuction = aggregateMarketTotalAuction(todayAuctionInputs);

    const prevAuctionInputs = [shSym, szSym]
      .map((sym) => {
        const a = this.store.prevAuctions.get(sym);
        return a && ctx.prevTradeDate
          ? { symbol: sym, tradeDate: ctx.prevTradeDate, auctionTurnover: a.auctionTurnover }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const prevAggAuction = aggregateMarketTotalAuction(prevAuctionInputs);

    const prevFullDayTurnover =
      prevAggSeries.bars.length > 0
        ? prevAggSeries.bars[prevAggSeries.bars.length - 1].cumTurnover
        : null;

    let cumTurnover: number | null = null;
    let shTurnover: number | null = null;
    let szTurnover: number | null = null;
    let degraded = false;
    let degradedReason: string | null = null;
    let alertDegraded = globalStale;
    let marketSnapshotValid = false;
    let evalMinuteIndex: number | null = null;
    let evalElapsedSec = 60;

    if (ctx.mode === 'LIVE') {
      const shSnap = this.store.latestSnapshots.get(shSym);
      const szSnap = this.store.latestSnapshots.get(szSym);
      const snapInputs: SymbolTurnoverSnapshot[] = [];
      if (shSnap) {
        snapInputs.push({
          symbol: shSnap.symbol,
          tradeDate: shSnap.tradeDate,
          minuteIndex: resolveSnapshotMinute(shSnap.timestampMs)?.minuteIndex ?? null,
          timestampMs: shSnap.timestampMs,
          cumTurnover: shSnap.turnover,
        });
      }
      if (szSnap) {
        snapInputs.push({
          symbol: szSnap.symbol,
          tradeDate: szSnap.tradeDate,
          minuteIndex: resolveSnapshotMinute(szSnap.timestampMs)?.minuteIndex ?? null,
          timestampMs: szSnap.timestampMs,
          cumTurnover: szSnap.turnover,
        });
      }

      const aggSnap = aggregateMarketTotalSnapshot(snapInputs);
      cumTurnover = aggSnap.cumTurnover;
      shTurnover = aggSnap.shTurnover;
      szTurnover = aggSnap.szTurnover;
      evalMinuteIndex = aggSnap.minuteIndex ?? currentMinuteIndex;
      evalElapsedSec =
        aggSnap.timestampMs !== null
          ? (resolveSnapshotMinute(aggSnap.timestampMs)?.elapsedSeconds ?? currentElapsedSec)
          : currentElapsedSec;

      if (aggSnap.degraded) {
        degraded = true;
        degradedReason = aggSnap.reason;
        alertDegraded = true;
      } else if (
        cumTurnover !== null &&
        (!ctx.displayTradeDate || aggSnap.tradeDate === ctx.displayTradeDate)
      ) {
        marketSnapshotValid = true;
      }

      if (
        todayAggSeries.missingShMinutes.length > 0 ||
        todayAggSeries.missingSzMinutes.length > 0
      ) {
        degraded = true;
        degradedReason = degradedReason ?? 'SERIES_INCOMPLETE';
      }
    } else {
      // REPLAY 模式：采用最新已聚合收盘分钟
      const lastBar =
        todayAggSeries.bars.length > 0
          ? todayAggSeries.bars[todayAggSeries.bars.length - 1]
          : null;
      cumTurnover = lastBar?.cumTurnover ?? null;
      shTurnover = lastBar?.shCumTurnover ?? null;
      szTurnover = lastBar?.szCumTurnover ?? null;
      evalMinuteIndex = lastBar?.minuteIndex ?? null;
      evalElapsedSec = 60;

      if (lastBar === null) {
        degraded = true;
        degradedReason = 'NO_SERIES_DATA';
        alertDegraded = true;
      } else if (todayAggSeries.degraded) {
        degraded = true;
        degradedReason = 'SERIES_INCOMPLETE';
      }
    }

    const multiDayBaseline =
      this.baselineMode === 'avg_5d'
        ? (this.getMultiDayBaseline?.(MARKET_TOTAL_SYMBOL, ctx.displayTradeDate) ?? null)
        : null;
    const baselineMeta = createBaselineMeta({
      requestedMode: this.baselineMode,
      multiDayBaseline,
      prevTradeDate: ctx.prevTradeDate,
      hasPrevDayData: prevAggSeries.bars.length > 0,
    });
    const usingMultiDay = baselineMeta.effectiveMode === 'avg_5d' && multiDayBaseline !== null;

    const expectedTodayLast = this.expectedTodayLastClosedIndex(ctx.mode, ctx.phase, evalMinuteIndex);
    const todaySeriesHasGap = hasSeriesGap(todayAggSeries.bars, expectedTodayLast);
    const prevSeriesMissing = prevAggSeries.bars.length === 0;
    const prevSeriesIncomplete =
      !prevSeriesMissing &&
      (prevAggSeries.degraded || hasSeriesGap(prevAggSeries.bars, TOTAL_DAY_BARS - 1));

    if (!usingMultiDay && prevSeriesMissing) {
      degraded = true;
      degradedReason = degradedReason ?? 'MISSING_PREV_BASELINE';
      alertDegraded = true;
    } else if (todaySeriesHasGap) {
      degraded = true;
      degradedReason = degradedReason ?? 'SERIES_GAP';
    } else if (!usingMultiDay && prevSeriesIncomplete) {
      degraded = true;
      degradedReason = degradedReason ?? 'PREV_SERIES_INCOMPLETE';
    }

    const alertCfg = resolveAlertConfig(this.alertEngine.getGlobalConfig());
    const metrics =
      evalMinuteIndex !== null
        ? evaluateEnergy({
            todaySeries: todayAggSeries.bars,
            prevSeries: prevAggSeries.bars,
            baselineSeries: usingMultiDay ? multiDayBaseline.bars : undefined,
            baselineAuctionTurnover: usingMultiDay ? multiDayBaseline.auctionTurnover : undefined,
            minuteIndex: evalMinuteIndex,
            currentTodayCumTurnover: cumTurnover,
            elapsedSeconds: evalElapsedSec,
            prevFullDayTurnover,
            prevAuctionTurnover: prevAggAuction.auctionTurnover,
            predictionProfile: this.getPredictionProfile(MARKET_TOTAL_SYMBOL, ctx.displayTradeDate),
            config: {
              ...this.energyConfig,
              slopeWindow: alertCfg.slopeWindow,
            },
          })
        : null;

    if (ctx.mode === 'LIVE' && metrics && ctx.displayTradeDate) {
      this.evaluateAndDispatchAlert({
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: ctx.displayTradeDate,
        timestampMs: ctx.nowMs,
        metrics,
        degraded: alertDegraded,
        baselineLabel: formatBaselineCopy(baselineMeta).alertTag,
      });
    }

    const state: MarketTotalState = {
      symbol: MARKET_TOTAL_SYMBOL,
      name: '沪深两市',
      tradeDate: ctx.displayTradeDate,
      prevTradeDate: ctx.prevTradeDate,
      cumTurnover,
      shTurnover,
      szTurnover,
      auctionTurnover: todayAggAuction.auctionTurnover,
      prevAuctionTurnover: prevAggAuction.auctionTurnover,
      prevFullDayTurnover,
      metrics,
      todaySeries: todayAggSeries.bars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover,
        barTurnover: b.barTurnover,
      })),
      prevSeries: prevAggSeries.bars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover,
        barTurnover: b.barTurnover,
      })),
      baselineSeries: usingMultiDay
        ? multiDayBaseline.bars.map((b) => ({
            minuteIndex: b.minuteIndex,
            cumTurnover: b.cumTurnover,
            barTurnover: b.barTurnover,
          }))
        : undefined,
      baselineAuctionTurnover: usingMultiDay ? multiDayBaseline.auctionTurnover : undefined,
      baselineMeta,
      shReference: {
        todaySeries: [...shTodayBars],
        minuteIndex: metrics?.minuteIndex ?? currentMinuteIndex,
        livePrice: ctx.mode === 'LIVE' ? (this.store.latestSnapshots.get(shSym)?.price ?? null) : null,
      },
      degraded,
      degradedReason,
    };

    return {
      state,
      thresholdObservation: {
        snapshotValid: marketSnapshotValid,
        cumTurnover,
        predictedFullDayTurnover: metrics?.predictedFullDayTurnover ?? null,
        minuteIndex: evalMinuteIndex,
      },
    };
  }

  private buildSymbolState(params: {
    ctx: DashboardBuildContext;
    symbol: string;
    name: string;
    isIndex: boolean;
    scope?: SymbolEnergySnapshot['scope'];
    scopeDetail?: string;
    symbolOverride: SymbolAlertOverride | null;
    currentMinuteIndex: number | null;
    currentElapsedSec: number;
    globalStale: boolean;
  }): SymbolEnergySnapshot {
    const { ctx, symbol, name } = params;
    const todaySeries = this.store.todayBars.get(symbol) ?? [];
    const prevSeries = this.store.prevBars.get(symbol) ?? [];
    const todayAuction = this.store.todayAuctions.get(symbol)?.auctionTurnover ?? null;
    const prevAuction = this.store.prevAuctions.get(symbol)?.auctionTurnover ?? null;
    const prevFullDayTurnover =
      prevSeries.length > 0 ? prevSeries[prevSeries.length - 1].cumTurnover : null;

    const snap = this.store.latestSnapshots.get(symbol) ?? null;

    // 解析 399006.SZ 当日生效口径组；均值基线模式下按同口径组过滤历史完整日，不足 2 日再回退昨日并走跨源检查
    const activeCybScope = resolveActiveCybScopeGroup({
      symbol,
      todayBars: todaySeries,
      liveSnap: ctx.mode === 'LIVE' ? snap : null,
      customCybScopeGroup: this.customCybScopeGroup,
    });
    const multiDayBaseline =
      this.baselineMode === 'avg_5d' && !activeCybScope.conflict
        ? (this.getMultiDayBaseline?.(symbol, ctx.displayTradeDate, activeCybScope.group) ?? null)
        : null;
    const baselineMeta = createBaselineMeta({
      requestedMode: this.baselineMode,
      multiDayBaseline,
      prevTradeDate: ctx.prevTradeDate,
      hasPrevDayData: prevSeries.length > 0,
    });
    const usingMultiDay = baselineMeta.effectiveMode === 'avg_5d' && multiDayBaseline !== null;

    // 399006.SZ 跨源口径防跳变检查（均值基线生效且同源样本 ≥ 2 时仅防当日混源；回退或 prev_day 模式下比对今/昨）
    const crossSourceMismatch = usingMultiDay
      ? activeCybScope.conflict
      : hasCybCrossSourceMismatch({
          symbol,
          todayBars: todaySeries,
          prevBars: prevSeries,
          liveSnap: ctx.mode === 'LIVE' ? snap : null,
          customCybScopeGroup: this.customCybScopeGroup,
        });

    let degraded = false;
    let degradedReason: string | null = null;
    let alertDegraded = params.globalStale;
    let evalMinuteIndex: number | null = null;
    let evalTodayTurnover: number | null = null;
    let evalElapsedSec = 60;

    if (ctx.mode === 'LIVE') {
      if (!snap || (ctx.displayTradeDate && snap.tradeDate !== ctx.displayTradeDate)) {
        degraded = true;
        degradedReason = 'MISSING_OR_STALE_SNAPSHOT';
        alertDegraded = true;
      } else if (crossSourceMismatch) {
        degraded = true;
        degradedReason = 'CROSS_SOURCE_SCOPE_MISMATCH';
        alertDegraded = true;
      } else {
        const resolved = resolveSnapshotMinute(snap.timestampMs);
        evalMinuteIndex = resolved?.minuteIndex ?? params.currentMinuteIndex;
        evalTodayTurnover = snap.turnover;
        evalElapsedSec = resolved?.elapsedSeconds ?? params.currentElapsedSec;
      }
    } else {
      const lastBar = todaySeries.length > 0 ? todaySeries[todaySeries.length - 1] : null;
      if (!lastBar) {
        degraded = true;
        degradedReason = 'NO_SERIES_DATA';
        alertDegraded = true;
      } else if (crossSourceMismatch) {
        degraded = true;
        degradedReason = 'CROSS_SOURCE_SCOPE_MISMATCH';
        alertDegraded = true;
      } else {
        evalMinuteIndex = lastBar.minuteIndex;
        evalTodayTurnover = lastBar.cumTurnover;
        evalElapsedSec = 60;
      }
    }

    const expectedTodayLast = this.expectedTodayLastClosedIndex(
      ctx.mode,
      ctx.phase,
      evalMinuteIndex
    );
    if (!usingMultiDay && prevSeries.length === 0) {
      degraded = true;
      degradedReason = degradedReason ?? 'MISSING_PREV_BASELINE';
      alertDegraded = true;
    } else if (
      hasSeriesGap(todaySeries, expectedTodayLast) ||
      (!usingMultiDay && hasSeriesGap(prevSeries, TOTAL_DAY_BARS - 1))
    ) {
      degraded = true;
      degradedReason = degradedReason ?? 'MISSING_MINUTES';
    }

    const alertCfg = resolveAlertConfig(this.alertEngine.getGlobalConfig(), params.symbolOverride);
    const metrics =
      evalMinuteIndex !== null && !crossSourceMismatch
        ? evaluateEnergy({
            todaySeries,
            prevSeries,
            baselineSeries: usingMultiDay ? multiDayBaseline.bars : undefined,
            baselineAuctionTurnover: usingMultiDay ? multiDayBaseline.auctionTurnover : undefined,
            minuteIndex: evalMinuteIndex,
            currentTodayCumTurnover: evalTodayTurnover,
            elapsedSeconds: evalElapsedSec,
            prevFullDayTurnover,
            prevAuctionTurnover: prevAuction,
            predictionProfile: this.getPredictionProfile(symbol, ctx.displayTradeDate),
            config: {
              ...this.energyConfig,
              slopeWindow: alertCfg.slopeWindow,
            },
          })
        : null;

    if (ctx.mode === 'LIVE' && metrics && ctx.displayTradeDate) {
      this.evaluateAndDispatchAlert({
        symbol,
        name: snap?.name ?? name,
        tradeDate: ctx.displayTradeDate,
        timestampMs: ctx.nowMs,
        metrics,
        degraded: alertDegraded,
        symbolOverride: params.symbolOverride,
        baselineLabel: formatBaselineCopy(baselineMeta).alertTag,
      });
    }

    return {
      symbol,
      name: snap?.name ?? name,
      isIndex: params.isIndex,
      scope: params.scope,
      scopeDetail: params.scopeDetail,
      quote: snap,
      metrics,
      auctionTurnover: todayAuction,
      prevAuctionTurnover: prevAuction,
      prevFullDayTurnover,
      todaySeries,
      prevSeries,
      baselineSeries: usingMultiDay
        ? multiDayBaseline.bars.map((b) => ({
            minuteIndex: b.minuteIndex,
            cumTurnover: b.cumTurnover,
            barTurnover: b.barTurnover,
          }))
        : undefined,
      baselineAuctionTurnover: usingMultiDay ? multiDayBaseline.auctionTurnover : undefined,
      baselineMeta,
      degraded,
      degradedReason,
    };
  }

  private evaluateAndDispatchAlert(params: {
    symbol: string;
    name: string;
    tradeDate: string;
    timestampMs: number;
    metrics: NonNullable<SymbolEnergySnapshot['metrics']>;
    degraded: boolean;
    symbolOverride?: SymbolAlertOverride | null;
    baselineLabel?: string | null;
  }): void {
    const res = this.alertEngine.evaluate(params);
    if (!res.triggered || !res.event) return;
    this.recordAndDispatchAlert(res.event);
  }

  private recordAndDispatchAlert(event: AlertEventInput): void {
    this.recentAlerts.unshift(event);
    if (this.recentAlerts.length > MAX_RECENT_ALERTS) {
      this.recentAlerts.length = MAX_RECENT_ALERTS;
    }
    this.onAlertTriggered?.(event);
  }
}
