import {
  getElapsedSecondsInMinute,
  getMarketPhase,
  getShanghaiParts,
  timestampToMinuteIndex,
  type AlertRuleConfig,
  type BaselineMode,
  type EnergyEngineConfig,
  type MarketPhase,
} from '../../core';
import {
  CORE_INDEX_SYMBOLS,
  DEFAULT_RETENTION_TRADING_DAYS,
  MARKET_TOTAL_SYMBOL,
  normalizeEnabledCoreIndices,
  normalizeEnabledOptionalIndices,
  type CoreIndexSymbol,
  type OptionalIndexSymbol,
} from '../../shared/constants';
import {
  mapBarToPluginBarPoint,
  mapDashboardToPluginMarketSummary,
  mapMarketTotalBarToPluginPoint,
  mapMetricsToPluginEnergyMetricsView,
  mapQuoteToPluginQuoteView,
} from '../../shared/pluginDtoMapper';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
} from '../../shared/pluginTypes';
import type {
  AlertEventInput,
  CollectorMode,
  CustomHttpProviderConfig,
  ManagedIndexThresholdMap,
  MarketDashboardState,
  MarketThresholdRules,
  TickerSearchResult,
  WatchlistItemRow,
} from '../../shared/types';
import type {
  PluginHost,
  WorkerLiveFrameInput,
  WorkerSyncBarsPayload,
} from '../plugins';
import type { CustomHttpProvider, HithinkProvider, MarketDataProvider, SleepLike } from '../providers';
import { DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG } from '../storage/customProviderSettingsStore';
import type { AppDatabase } from '../storage/database';
import type { SecretStore } from '../storage/secretStore';
import { DashboardStateBuilder } from './dashboardStateBuilder';
import { IntradayBackfillService } from './intradayBackfillService';
import { MinuteBarAggregator } from './minuteBarAggregator';
import {
  SEC_15_00_SETTLE,
  buildSymbolNameLookup,
  clearSchedulerMarketStore,
  collectMonitoredSymbols,
  computeNextWakeDelayMs,
  computeWatchlistSignature,
  createSchedulerMarketStore,
} from './schedulerHelpers';
import { SnapshotFailoverManager } from './snapshotFailoverManager';
import { TradingCalendarService } from './tradingCalendarService';

export interface PollingSchedulerOptions {
  database: AppDatabase;
  /** 可选保留参数（历史兼容，同花顺凭据由 hithinkProvider 内部读取） */
  secretStore?: Pick<SecretStore, 'getApiKey' | 'getStatus'>;
  primarySnapshotProvider: MarketDataProvider;
  secondarySnapshotProvider: MarketDataProvider;
  hithinkProvider: HithinkProvider;
  primaryIntradayProvider: MarketDataProvider;
  secondaryIntradayProvider: MarketDataProvider;
  customHttpProvider?: CustomHttpProvider;
  initialCustomProviderConfig?: CustomHttpProviderConfig;
  configuredIntervalSec?: number;
  baselineMode?: BaselineMode;
  energyConfig?: Partial<EnergyEngineConfig>;
  alertConfig?: Partial<AlertRuleConfig>;
  marketThresholds?: MarketThresholdRules;
  indexThresholds?: ManagedIndexThresholdMap;
  enabledCoreIndices?: readonly CoreIndexSymbol[];
  enabledOptionalIndices?: readonly OptionalIndexSymbol[];
  /** 仅用于测试注入时钟，默认 Date.now */
  nowFn?: () => number;
  /** 仅用于测试注入等待函数 */
  sleepFn?: SleepLike;
  /** 仅用于测试控制单标补齐间隔，默认 150ms */
  backfillDelayMs?: number;
  /** 状态更新回调（主进程用于推送 IPC） */
  onStateUpdate?: (state: MarketDashboardState) => void;
  /** 告警事件派发入口（Phase 4 接入通知与提示音） */
  onAlertTriggered?: (event: AlertEventInput) => void;
  /** 新增/补齐分钟分时或竞价快照落盘后的通知回调（供独立复盘回放按需刷新缓存） */
  onRecordedDataUpdated?: (tradeDates: readonly string[]) => void;
  /** 可选单文件插件宿主（非阻塞异步单飞评估，未传或无启用插件时 0 开销） */
  pluginHost?: PluginHost;
  /** 插件分时叠加层增量推送（仅发详情浮层，严禁广播给 HUD） */
  onPluginOverlaysUpdated?: (payload: LivePluginOverlaysPayload) => void;
  /** 插件轻量状态胶囊增量推送（发详情浮层与 HUD） */
  onPluginBadgesUpdated?: (payload: LivePluginBadgesPayload) => void;
}

/**
 * 混合双源行情采集与自适应分层调度器：
 * - 协调交易日历同步、历史分时补齐与盘后校准、快照故障转移、盘中分钟闭合落盘与看板状态组装
 * - 自身仅保留生命周期管理、唤醒节奏编排与各子模块之间的日期上下文同步
 */
export class PollingScheduler {
  private readonly db: AppDatabase;
  private readonly builtinPrimarySnapshot: MarketDataProvider;
  private readonly builtinSecondarySnapshot: MarketDataProvider;
  private readonly builtinPrimaryIntraday: MarketDataProvider;
  private readonly builtinSecondaryIntraday: MarketDataProvider;
  private readonly customHttpProvider?: CustomHttpProvider;
  private customProviderConfig: CustomHttpProviderConfig;
  private readonly hithink: HithinkProvider;
  private readonly nowFn: () => number;
  private readonly onStateUpdate?: (state: MarketDashboardState) => void;
  private readonly onAlertTriggered?: (event: AlertEventInput) => void;
  private readonly onRecordedDataUpdated?: (tradeDates: readonly string[]) => void;
  private readonly pluginHost?: PluginHost;
  private readonly onPluginOverlaysUpdated?: (payload: LivePluginOverlaysPayload) => void;
  private readonly onPluginBadgesUpdated?: (payload: LivePluginBadgesPayload) => void;

  private alertsEnabled = true;
  private indexThresholds: ManagedIndexThresholdMap = {};
  private pluginEvalInFlight = false;
  private pendingPluginEval: {
    state: MarketDashboardState;
    watchlistItems: readonly WatchlistItemRow[];
    nowMs: number;
    barsDirty: boolean;
  } | null = null;
  private lastPluginBarsSyncedDate: string | null = null;
  private lastPluginSyncedSymbolsSignature = '';
  private latestPluginOverlays: LivePluginOverlaysPayload | null = null;
  private latestPluginBadges: LivePluginBadgesPayload | null = null;

  private readonly store = createSchedulerMarketStore();
  private readonly dirtyRecordedDates = new Set<string>();
  private readonly failover: SnapshotFailoverManager;
  private readonly minuteAggregator: MinuteBarAggregator;
  private readonly backfillService: IntradayBackfillService;
  private readonly calendarService: TradingCalendarService;
  private readonly stateBuilder: DashboardStateBuilder;

  private enabledCoreIndices: CoreIndexSymbol[] = [...CORE_INDEX_SYMBOLS];
  private enabledOptionalIndices: OptionalIndexSymbol[] = [];

  private running = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight: Promise<MarketDashboardState> | null = null;
  private queuedRefresh: Promise<MarketDashboardState> | null = null;
  private configRevision = 0;
  private lastTickConfigRevision = 0;

  private lastPrunedDate: string | null = null;
  private displayTradeDate: string | null = null;
  private prevTradeDate: string | null = null;
  private activeDisplayDate: string | null = null;
  private activePrevDate: string | null = null;
  private lastWatchlistSignature = '';
  private mode: CollectorMode = 'IDLE';
  private lastPhase: MarketPhase = 'CLOSED_DAY';
  private latestState: MarketDashboardState | null = null;

  constructor(options: PollingSchedulerOptions) {
    this.db = options.database;
    this.builtinPrimarySnapshot = options.primarySnapshotProvider;
    this.builtinSecondarySnapshot = options.secondarySnapshotProvider;
    this.builtinPrimaryIntraday = options.primaryIntradayProvider;
    this.builtinSecondaryIntraday = options.secondaryIntradayProvider;
    this.customHttpProvider = options.customHttpProvider;
    this.customProviderConfig =
      options.initialCustomProviderConfig ?? DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG;
    this.hithink = options.hithinkProvider;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onStateUpdate = options.onStateUpdate;
    this.onAlertTriggered = options.onAlertTriggered;
    this.onRecordedDataUpdated = options.onRecordedDataUpdated;
    this.pluginHost = options.pluginHost;
    this.onPluginOverlaysUpdated = options.onPluginOverlaysUpdated;
    this.onPluginBadgesUpdated = options.onPluginBadgesUpdated;
    this.alertsEnabled = options.alertConfig?.enabled ?? true;
    this.indexThresholds = options.indexThresholds ? { ...options.indexThresholds } : {};

    const effective = this.resolveEffectiveProviders(this.customProviderConfig);
    const isStopped = (): boolean => this.stopped;
    const markDirtyDate = (tradeDate: string): void => {
      this.dirtyRecordedDates.add(tradeDate);
    };

    this.failover = new SnapshotFailoverManager({
      primarySnapshotProvider: effective.primarySnapshot,
      secondarySnapshotProvider: effective.secondarySnapshot,
      hithinkProvider: options.hithinkProvider,
      configuredIntervalSec: options.configuredIntervalSec,
    });

    this.minuteAggregator = new MinuteBarAggregator({
      store: this.store,
      persistence: this.db,
      customCybScopeGroup: this.customProviderConfig.cybScopeGroup,
      isStopped,
      onDirtyTradeDate: markDirtyDate,
    });

    this.backfillService = new IntradayBackfillService({
      database: this.db,
      store: this.store,
      primaryIntradayProvider: effective.primaryIntraday,
      secondaryIntradayProvider: effective.secondaryIntraday,
      customCybScopeGroup: this.customProviderConfig.cybScopeGroup,
      nowFn: this.nowFn,
      sleepFn: options.sleepFn,
      backfillDelayMs: options.backfillDelayMs,
      isStopped,
      onDirtyTradeDate: markDirtyDate,
      onBackfillUpdated: (ts) => this.failover.markUpdatedAt(ts),
    });

    this.calendarService = new TradingCalendarService({
      database: this.db,
      hithinkProvider: options.hithinkProvider,
      customCalendarProvider: this.customHttpProvider
        ? {
            isCalendarEnabled: () =>
              Boolean(
                this.customProviderConfig.enabled &&
                  this.customProviderConfig.baseUrl &&
                  this.customProviderConfig.capabilities.calendar
              ),
            fetchTradingDays: () => this.customHttpProvider!.fetchTradingDays(),
          }
        : undefined,
      primarySnapshotProvider: effective.primarySnapshot,
      secondarySnapshotProvider: effective.secondarySnapshot,
      inferTradingDatesFromPublicIntraday: (ts) =>
        this.backfillService.inferTradingDatesFromPublicIntraday(ts),
      isStopped,
    });

    this.stateBuilder = new DashboardStateBuilder({
      database: this.db,
      store: this.store,
      getPredictionProfile: (sym, tradeDate) =>
        this.backfillService.getPredictionProfile(sym, tradeDate),
      getMultiDayBaseline: (sym, tradeDate, cybGroup) =>
        this.backfillService.getMultiDayBaseline(sym, tradeDate, cybGroup),
      baselineMode: options.baselineMode,
      customCybScopeGroup: this.customProviderConfig.cybScopeGroup,
      customProviderDisplayName: this.customProviderConfig.enabled
        ? this.customProviderConfig.displayName
        : null,
      energyConfig: options.energyConfig,
      alertConfig: options.alertConfig,
      marketThresholds: options.marketThresholds,
      indexThresholds: options.indexThresholds,
      isStopped,
      onAlertTriggered: options.onAlertTriggered,
    });

    this.enabledCoreIndices =
      options.enabledCoreIndices === undefined
        ? [...CORE_INDEX_SYMBOLS]
        : normalizeEnabledCoreIndices(options.enabledCoreIndices);
    this.enabledOptionalIndices = normalizeEnabledOptionalIndices(options.enabledOptionalIndices);
  }

  /** 启动调度器并立即执行一次初始化与状态计算 */
  async start(): Promise<MarketDashboardState> {
    this.stopped = false;
    this.running = true;
    const state = await this.tickOnce();
    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
    return state;
  }

  /** 停止所有定时轮询并落盘尚未闭合的待提交分钟线（之后在途异步回调不再触碰 SQLite） */
  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.stopped) {
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      this.stopped = true;
    }
  }

  getLatestState(): MarketDashboardState | null {
    return this.latestState;
  }

  getLatestPluginOverlays(): LivePluginOverlaysPayload | null {
    return this.latestPluginOverlays;
  }

  getLatestPluginBadges(): LivePluginBadgesPayload | null {
    return this.latestPluginBadges;
  }

  updatePollingInterval(intervalSec: number): void {
    this.failover.updateConfiguredInterval(intervalSec);
    this.configRevision += 1;
    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
  }

  updateBaselineMode(mode: BaselineMode): void {
    this.stateBuilder.updateBaselineMode(mode);
    this.configRevision += 1;
  }

  updateEnergyConfig(next: Partial<EnergyEngineConfig>): void {
    this.stateBuilder.updateEnergyConfig(next);
    this.configRevision += 1;
  }

  updateAlertConfig(next: Partial<AlertRuleConfig>): void {
    if (typeof next.enabled === 'boolean') {
      this.alertsEnabled = next.enabled;
    }
    this.stateBuilder.updateAlertConfig(next);
    this.configRevision += 1;
  }

  updateMarketThresholds(next: MarketThresholdRules | null | undefined): void {
    this.stateBuilder.updateMarketThresholds(next);
    this.configRevision += 1;
  }

  updateIndexThresholds(next: ManagedIndexThresholdMap | null | undefined): void {
    this.indexThresholds = next ? { ...next } : {};
    this.stateBuilder.updateIndexThresholds(next);
    this.configRevision += 1;
  }

  updateEnabledCoreIndices(next: readonly CoreIndexSymbol[]): void {
    const normalized = normalizeEnabledCoreIndices(next);
    const unchanged =
      normalized.length === this.enabledCoreIndices.length &&
      normalized.every((sym, idx) => sym === this.enabledCoreIndices[idx]);
    if (unchanged) return;
    this.enabledCoreIndices = normalized;
    this.configRevision += 1;
  }

  updateEnabledOptionalIndices(next: readonly OptionalIndexSymbol[]): void {
    const normalized = normalizeEnabledOptionalIndices(next);
    const unchanged =
      normalized.length === this.enabledOptionalIndices.length &&
      normalized.every((sym, idx) => sym === this.enabledOptionalIndices[idx]);
    if (unchanged) return;
    this.enabledOptionalIndices = normalized;
    this.configRevision += 1;
  }

  private resolveEffectiveProviders(config: CustomHttpProviderConfig): {
    primarySnapshot: MarketDataProvider;
    secondarySnapshot: MarketDataProvider;
    primaryIntraday: MarketDataProvider;
    secondaryIntraday: MarketDataProvider;
  } {
    const customActive = Boolean(this.customHttpProvider && config.enabled && config.baseUrl);
    return {
      primarySnapshot:
        customActive && config.capabilities.snapshots
          ? this.customHttpProvider!
          : this.builtinPrimarySnapshot,
      secondarySnapshot:
        customActive && config.capabilities.snapshots
          ? this.builtinPrimarySnapshot
          : this.builtinSecondarySnapshot,
      primaryIntraday:
        customActive && config.capabilities.intraday
          ? this.customHttpProvider!
          : this.builtinPrimaryIntraday,
      secondaryIntraday:
        customActive && config.capabilities.intraday
          ? this.builtinPrimaryIntraday
          : this.builtinSecondaryIntraday,
    };
  }

  /** 热更新自定义 HTTP 数据源配置（无需重启应用），按需失效当日日历缓存并立即刷新 */
  async applyCustomProviderConfig(
    next: CustomHttpProviderConfig,
    options?: { reloadCalendar?: boolean }
  ): Promise<MarketDashboardState> {
    this.customProviderConfig = next;
    const effective = this.resolveEffectiveProviders(next);
    this.failover.updateProviders(
      {
        primarySnapshotProvider: effective.primarySnapshot,
        secondarySnapshotProvider: effective.secondarySnapshot,
      },
      this.nowFn()
    );
    this.minuteAggregator.updateCustomCybScopeGroup(next.cybScopeGroup);
    this.backfillService.updateProviders({
      primaryIntradayProvider: effective.primaryIntraday,
      secondaryIntradayProvider: effective.secondaryIntraday,
      customCybScopeGroup: next.cybScopeGroup,
    });
    this.calendarService.updateSnapshotProviders(
      effective.primarySnapshot,
      effective.secondarySnapshot
    );
    this.stateBuilder.updateCustomProviderMeta(
      next.cybScopeGroup,
      next.enabled ? next.displayName : null
    );
    if (options?.reloadCalendar) {
      this.calendarService.invalidateTodayCacheAndReload();
    }
    this.configRevision += 1;
    return this.refreshNow();
  }

  /** 按优先级执行标的搜索（自定义源搜索 → 同花顺权威优先 → 东财快速联想 → 腾讯兜底） */
  async searchTickers(keyword: string, limit = 10): Promise<TickerSearchResult[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];

    if (
      this.customHttpProvider &&
      this.customProviderConfig.enabled &&
      this.customProviderConfig.baseUrl &&
      this.customProviderConfig.capabilities.search
    ) {
      try {
        const customRes = await this.customHttpProvider.searchTickers(trimmed, limit);
        if (customRes.length > 0) return customRes;
      } catch {
        // 自定义搜索源异常，平滑降级至内置搜索链路
      }
    }

    if (this.hithink.isConfigured()) {
      try {
        const res = await this.hithink.searchTickers(trimmed, limit);
        if (res.length > 0) return res;
      } catch {
        // 降级至公开联想源
      }
    }

    try {
      const emRes = await this.builtinSecondaryIntraday.searchTickers(trimmed, limit);
      if (emRes.length > 0) return emRes;
    } catch {
      // 继续降级至腾讯
    }

    try {
      return await this.builtinPrimarySnapshot.searchTickers(trimmed, limit);
    } catch {
      return [];
    }
  }

  /** 凭据变更（如保存同花顺 Key）后强制重载权威交易日历并即时重算看板状态 */
  async refreshCalendarNow(): Promise<MarketDashboardState> {
    this.calendarService.requestForceReload();
    this.configRevision += 1;
    return this.refreshNow();
  }

  /** 运行时清除同花顺 Key 后，若当前滞留在同花顺兜底且已无其他可用凭据，立即切回主公开源并刷新 */
  async handleHithinkKeyCleared(): Promise<MarketDashboardState | null> {
    if (!this.failover.recoverFromClearedHithinkKey(this.nowFn())) {
      return null;
    }
    this.configRevision += 1;
    return this.refreshNow();
  }

  /**
   * 手动/配置变更后立即刷新一次：
   * - 若当前已有在途轮询，排队合并为一次紧随其后的新鲜 tick，避免吞掉刚落盘的自选股或参数改动
   * - 传入 forceReconcile=true（用户手动点「刷新」）时，在盘后/复盘态会强制重新拉取权威收盘分时校正尾盘竞价
   * - 若调度器处于运行态则顺便重置下一次定时唤醒
   */
  async refreshNow(options?: { forceReconcile?: boolean }): Promise<MarketDashboardState> {
    if (options?.forceReconcile) {
      this.backfillService.requestForceReconcile();
      this.configRevision += 1;
    }

    let state: MarketDashboardState;
    if (this.pollInFlight) {
      if (!this.queuedRefresh) {
        this.queuedRefresh = this.pollInFlight
          .catch(() => undefined)
          .then(() => {
            this.queuedRefresh = null;
            return this.tickOnce();
          });
      }
      state = await this.queuedRefresh;
    } else {
      state = await this.tickOnce();
    }

    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
    return state;
  }

  /** 立即执行一次完整周期（初始化/跨日检查 → 按需补齐 → 交易时段拉快照或非交易时段复盘） */
  async tickOnce(): Promise<MarketDashboardState> {
    if (this.pollInFlight) {
      return this.pollInFlight;
    }

    const run = this.executeTick().finally(() => {
      this.pollInFlight = null;
      this.flushRecordedDataNotifications();
    });
    this.pollInFlight = run;
    return run;
  }

  private resolveNextWakeDelayMs(nowMs: number): number {
    const { dateStr: todayStr } = getShanghaiParts(nowMs);
    const hasUnreconciledPostClose =
      this.lastPhase === 'POST_MARKET' && this.displayTradeDate === todayStr
        ? this.backfillService.hasUnreconciledSymbol(this.collectSymbols(this.db.getWatchlist()))
        : false;
    return computeNextWakeDelayMs({
      nowMs,
      mode: this.mode,
      lastPhase: this.lastPhase,
      effectiveIntervalSec: this.failover.getEffectiveIntervalSec(),
      displayTradeDate: this.displayTradeDate,
      needsCalendarTodayReprobe: this.calendarService.needsTodayReprobe(),
      hasUnreconciledPostClose,
      isSettleSnapshotDoneForToday: this.backfillService.isSettleSnapshotDoneFor(
        this.displayTradeDate
      ),
    });
  }

  private scheduleNextTick(): void {
    if (!this.running || this.stopped) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const delayMs = this.resolveNextWakeDelayMs(this.nowFn());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTimerWake().catch(() => {
        // 防止定时器回调产生未捕获 Promise 拒绝
      });
    }, delayMs);
  }

  private async onTimerWake(): Promise<void> {
    if (!this.running || this.stopped) return;

    // 非交易时段先做纯本地时钟与自选股签名快判，无变化时零网络请求直接继续休眠
    if (
      this.mode !== 'LIVE' &&
      this.latestState !== null &&
      !this.calendarService.needsTodayReprobe()
    ) {
      const nowMs = this.nowFn();
      const { dateStr: todayStr } = getShanghaiParts(nowMs);
      const nextPhase = getMarketPhase(nowMs, this.calendarService.getOpenTradingDaySet());
      const watchlistItems = this.db.getWatchlist();
      const watchlistSig = computeWatchlistSignature(watchlistItems);
      const needsClosingFollowup =
        this.backfillService.shouldRunPostCloseSettleSnapshot(
          nowMs,
          nextPhase,
          this.displayTradeDate
        ) ||
        this.collectSymbols(watchlistItems).some((sym) =>
          this.backfillService.needsPostCloseReconcileForSymbol(
            sym,
            nowMs,
            nextPhase,
            this.mode,
            this.displayTradeDate
          )
        );
      if (
        todayStr === this.calendarService.getInitializedForDate() &&
        !this.calendarService.hasPendingForceReload() &&
        !this.backfillService.hasForceReconcilePending() &&
        !needsClosingFollowup &&
        nextPhase === this.lastPhase &&
        watchlistSig === this.lastWatchlistSignature &&
        this.configRevision === this.lastTickConfigRevision
      ) {
        this.scheduleNextTick();
        return;
      }
    }

    try {
      await this.tickOnce();
    } finally {
      if (this.running && !this.stopped) {
        this.scheduleNextTick();
      }
    }
  }

  private syncDateContext(displayDate: string | null, prevDate: string | null): void {
    if (displayDate === this.activeDisplayDate && prevDate === this.activePrevDate) {
      return;
    }

    const displayDateChanged = displayDate !== this.activeDisplayDate;
    this.activeDisplayDate = displayDate;
    this.activePrevDate = prevDate;

    clearSchedulerMarketStore(this.store);
    this.minuteAggregator.clearPendingBars();
    this.backfillService.resetForDateContext(displayDateChanged, displayDate);

    if (displayDateChanged) {
      this.stateBuilder.resetAlertContextForDate(displayDate);
    }

    // 跨日或基线日切换时重置插件分时同步状态、丢弃前日待评估帧并清空前端残留叠加层/胶囊
    const hadPluginUi = Boolean(
      (this.latestPluginOverlays &&
        (Object.keys(this.latestPluginOverlays.bySymbol).length > 0 ||
          this.latestPluginOverlays.stale)) ||
        (this.latestPluginBadges &&
          (Object.keys(this.latestPluginBadges.bySymbol).length > 0 ||
            this.latestPluginBadges.stale))
    );
    this.pendingPluginEval = null;
    this.lastPluginBarsSyncedDate = null;
    this.lastPluginSyncedSymbolsSignature = '';
    this.latestPluginOverlays = null;
    this.latestPluginBadges = null;
    if (hadPluginUi && !this.stopped) {
      const ts = this.nowFn();
      const emptyOverlays: LivePluginOverlaysPayload = {
        tradeDate: displayDate,
        asOfTimestampMs: ts,
        stale: false,
        bySymbol: {},
      };
      const emptyBadges: LivePluginBadgesPayload = {
        tradeDate: displayDate,
        asOfTimestampMs: ts,
        stale: false,
        bySymbol: {},
      };
      this.onPluginOverlaysUpdated?.(emptyOverlays);
      this.onPluginBadgesUpdated?.(emptyBadges);
    }
  }

  private buildStoppedFallbackState(): MarketDashboardState {
    return this.stateBuilder.buildStoppedFallbackState(this.latestState, {
      phase: this.lastPhase,
      displayTradeDate: this.displayTradeDate,
      prevTradeDate: this.prevTradeDate,
      calendarSource: this.calendarService.getCalendarSource(),
      calendarDegraded: this.calendarService.isCalendarDegraded(),
      activeIntradayProvider: this.backfillService.getActiveIntradayProvider(),
      failoverStatus: this.failover.getStatus(),
    });
  }

  private async executeTick(): Promise<MarketDashboardState> {
    if (this.stopped) {
      return this.buildStoppedFallbackState();
    }

    const nowMs = this.nowFn();
    const { dateStr: todayStr, secondsOfDay } = getShanghaiParts(nowMs);
    const tickConfigRev = this.configRevision;

    // 1. 首次启动、跨自然日或凭据更新强制重载时加载/刷新交易日历
    await this.calendarService.ensureInitializedForTick(todayStr, nowMs, secondsOfDay);
    if (this.stopped) return this.buildStoppedFallbackState();

    // 2. 判定当前市场阶段、展示交易日与运行模式
    const prevPhase = this.lastPhase;
    const phase = getMarketPhase(nowMs, this.calendarService.getOpenTradingDaySet());
    this.lastPhase = phase;

    const { displayDate, prevDate, mode } = this.calendarService.resolveDatesAndMode(
      todayStr,
      phase
    );
    this.displayTradeDate = displayDate;
    this.prevTradeDate = prevDate;
    this.mode = mode;

    // 若展示交易日或基线日切换（如 PRE_MARKET → OPEN_AUCTION 或跨日），彻底清理旧日内存缓存并重载当日告警
    this.syncDateContext(displayDate, prevDate);

    // 3. 获取最新监控标的列表（指数 + 实时数据库自选股，增删无需重启）
    const watchlistItems = this.db.getWatchlist();
    this.lastWatchlistSignature = computeWatchlistSignature(watchlistItems);
    const monitoredSymbols = this.collectSymbols(watchlistItems);
    const nameLookup = buildSymbolNameLookup(watchlistItems);

    // 从连续交易阶段刚跨入午休或盘后时，补拉一次终态收盘快照捕获 11:30:xx / 15:00:xx 集合竞价，再刷盘待闭合分钟
    const justClosedSession =
      (prevPhase === 'MORNING_SESSION' && phase === 'LUNCH_BREAK') ||
      (prevPhase === 'AFTERNOON_SESSION' && phase === 'POST_MARKET');
    if (justClosedSession) {
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, prevPhase);
      if (this.stopped) return this.buildStoppedFallbackState();
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      if (phase === 'POST_MARKET' && secondsOfDay >= SEC_15_00_SETTLE && displayDate) {
        this.backfillService.markSettleSnapshotDoneFor(displayDate);
      }
    } else if (
      this.backfillService.shouldRunPostCloseSettleSnapshot(nowMs, phase, this.displayTradeDate)
    ) {
      // 15:00:15 收盘集合竞价二次结算补抓（仅执行 1 次），避免 15:00:01 瞬间尚未推送尾盘撮合额
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, 'AFTERNOON_SESSION');
      if (this.stopped) return this.buildStoppedFallbackState();
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      this.backfillService.markSettleSnapshotDoneFor(displayDate);
    }

    // 4. 首次从 SQLite 加载内存缓存并按需补齐缺失的昨日 240 分钟、今日已过分钟及盘后权威收盘终态
    await this.backfillService.ensureIntradayBackfilled({
      symbols: monitoredSymbols,
      nowMs,
      phase,
      mode,
      displayTradeDate: displayDate,
      prevTradeDate: prevDate,
    });
    if (this.stopped) return this.buildStoppedFallbackState();
    this.backfillService.clearForceReconcilePending();

    // 5. 交易时段执行批量快照拉取与跨源基线检查；非交易时段零高频请求，直接复盘
    if (mode === 'LIVE') {
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, phase);
      if (this.stopped) return this.buildStoppedFallbackState();
      await this.backfillService.maybeRealignCybIntradayBaseline(displayDate, prevDate);
      if (this.stopped) return this.buildStoppedFallbackState();
    }

    // 6. 盘后触发一次 30 交易日滚动清理（每日最多一次）
    if (phase === 'POST_MARKET' && displayDate && this.lastPrunedDate !== displayDate) {
      this.db.pruneOlderThanTradingDays(DEFAULT_RETENTION_TRADING_DAYS, displayDate);
      this.lastPrunedDate = displayDate;
    }

    // 7. 调用 src/core/ 引擎计算最新全量看板状态并推送回调
    const state = this.stateBuilder.buildDashboardState({
      mode,
      phase,
      nowMs,
      displayTradeDate: displayDate,
      prevTradeDate: prevDate,
      calendarSource: this.calendarService.getCalendarSource(),
      calendarDegraded: this.calendarService.isCalendarDegraded(),
      activeIntradayProvider: this.backfillService.getActiveIntradayProvider(),
      failoverStatus: this.failover.getStatus(),
      enabledCoreIndices: this.enabledCoreIndices,
      enabledOptionalIndices: this.enabledOptionalIndices,
      watchlistItems,
    });
    this.lastTickConfigRevision = tickConfigRev;
    this.latestState = state;
    if (!this.stopped) {
      // 标准行情推送与内置告警 100% 同步立即完成（0ms 零阻塞等待插件）
      this.onStateUpdate?.(state);
      // 后台异步单飞合并触发插件帧评估
      this.enqueueNonBlockingPluginEval(state, watchlistItems, nowMs, this.dirtyRecordedDates.size > 0);
    }
    return state;
  }

  private enqueueNonBlockingPluginEval(
    state: MarketDashboardState,
    watchlistItems: readonly WatchlistItemRow[],
    nowMs: number,
    barsDirty: boolean
  ): void {
    if (!this.pluginHost || this.stopped) return;
    if (this.pluginHost.getActiveLivePluginIds().length === 0) {
      const hasCachedOverlays = Boolean(
        this.latestPluginOverlays &&
          (Object.keys(this.latestPluginOverlays.bySymbol).length > 0 ||
            this.latestPluginOverlays.stale)
      );
      const hasCachedBadges = Boolean(
        this.latestPluginBadges &&
          (Object.keys(this.latestPluginBadges.bySymbol).length > 0 ||
            this.latestPluginBadges.stale)
      );
      if (hasCachedOverlays || hasCachedBadges) {
        const emptyOverlays: LivePluginOverlaysPayload = {
          tradeDate: state.status.tradeDate,
          asOfTimestampMs: nowMs,
          stale: false,
          bySymbol: {},
        };
        const emptyBadges: LivePluginBadgesPayload = {
          tradeDate: state.status.tradeDate,
          asOfTimestampMs: nowMs,
          stale: false,
          bySymbol: {},
        };
        this.latestPluginOverlays = emptyOverlays;
        this.latestPluginBadges = emptyBadges;
        this.onPluginOverlaysUpdated?.(emptyOverlays);
        this.onPluginBadgesUpdated?.(emptyBadges);
      }
      return;
    }

    if (this.pluginEvalInFlight) {
      // 单飞合并：仅保留最新待评估帧，绝不堆积队列
      this.pendingPluginEval = {
        state,
        watchlistItems,
        nowMs,
        barsDirty: barsDirty || Boolean(this.pendingPluginEval?.barsDirty),
      };
      return;
    }

    this.pluginEvalInFlight = true;
    void this.runPluginEvalFrame(state, watchlistItems, nowMs, barsDirty)
      .catch(() => {
        // 防御性吞掉意外未捕获异常，绝不影响主看盘定时轮询
      })
      .finally(() => {
        this.pluginEvalInFlight = false;
        if (this.pendingPluginEval && !this.stopped) {
          const next = this.pendingPluginEval;
          this.pendingPluginEval = null;
          this.enqueueNonBlockingPluginEval(next.state, next.watchlistItems, next.nowMs, next.barsDirty);
        }
      });
  }

  private buildPluginSyncBarsPayload(state: MarketDashboardState): WorkerSyncBarsPayload {
    const bySymbol: Record<
      string,
      {
        todaySeries: ReturnType<typeof mapBarToPluginBarPoint>[];
        prevSeries: ReturnType<typeof mapBarToPluginBarPoint>[];
        auctionTurnoverCny: number | null;
        prevAuctionTurnoverCny: number | null;
        prevFullDayTurnoverCny: number | null;
      }
    > = {};

    for (const item of [...state.indices, ...state.watchlist]) {
      bySymbol[item.symbol] = {
        todaySeries: item.todaySeries.map(mapBarToPluginBarPoint),
        prevSeries: item.prevSeries.map(mapBarToPluginBarPoint),
        auctionTurnoverCny: item.auctionTurnover,
        prevAuctionTurnoverCny: item.prevAuctionTurnover,
        prevFullDayTurnoverCny: item.prevFullDayTurnover,
      };
    }

    return {
      tradeDate: state.status.tradeDate,
      prevTradeDate: state.status.prevTradeDate,
      bySymbol,
      marketTotal: {
        todaySeries: state.marketTotal.todaySeries.map(mapMarketTotalBarToPluginPoint),
        prevSeries: state.marketTotal.prevSeries.map(mapMarketTotalBarToPluginPoint),
        auctionTurnoverCny: state.marketTotal.auctionTurnover,
        prevAuctionTurnoverCny: state.marketTotal.prevAuctionTurnover,
        prevFullDayTurnoverCny: state.marketTotal.prevFullDayTurnover,
      },
    };
  }

  private buildWorkerLiveFrame(state: MarketDashboardState, nowMs: number): WorkerLiveFrameInput {
    const phase = state.status.phase;
    const isContinuousTrading = phase === 'MORNING_SESSION' || phase === 'AFTERNOON_SESSION';
    const rawMinuteIndex = isContinuousTrading ? timestampToMinuteIndex(nowMs) : null;
    const fallbackMinuteIndex =
      state.marketTotal.metrics?.minuteIndex ??
      state.indices[0]?.metrics?.minuteIndex ??
      null;
    const minuteIndex =
      phase === 'OPEN_AUCTION' || phase === 'AUCTION_GAP'
        ? null
        : rawMinuteIndex ?? fallbackMinuteIndex;
    const slotIndex =
      minuteIndex !== null && minuteIndex >= 0 && minuteIndex <= 239 ? minuteIndex + 1 : 0;
    const elapsedSeconds = isContinuousTrading
      ? (getElapsedSecondsInMinute(nowMs) ?? 60)
      : 60;

    return {
      phase,
      isContinuousTrading,
      stale: Boolean(state.status.stale),
      tradeDate: state.status.tradeDate,
      prevTradeDate: state.status.prevTradeDate,
      minuteIndex,
      slotIndex,
      elapsedSeconds,
      timestampMs: nowMs,
      marketTotal: {
        name: state.marketTotal.name,
        cumTurnoverCny: state.marketTotal.cumTurnover,
        shTurnoverCny: state.marketTotal.shTurnover,
        szTurnoverCny: state.marketTotal.szTurnover,
        auctionTurnoverCny: state.marketTotal.auctionTurnover,
        prevAuctionTurnoverCny: state.marketTotal.prevAuctionTurnover,
        prevFullDayTurnoverCny: state.marketTotal.prevFullDayTurnover,
        metrics: state.marketTotal.metrics
          ? mapMetricsToPluginEnergyMetricsView(state.marketTotal.metrics)
          : null,
        degraded: state.marketTotal.degraded,
      },
      indices: state.indices.map((item) => ({
        symbol: item.symbol,
        name: item.name,
        isIndex: true,
        quote: item.quote ? mapQuoteToPluginQuoteView(item.quote) : null,
        metrics: item.metrics ? mapMetricsToPluginEnergyMetricsView(item.metrics) : null,
        degraded: item.degraded,
        auctionTurnoverCny: item.auctionTurnover,
        prevAuctionTurnoverCny: item.prevAuctionTurnover,
        prevFullDayTurnoverCny: item.prevFullDayTurnover,
      })),
      watchlist: state.watchlist.map((item) => ({
        symbol: item.symbol,
        name: item.name,
        isIndex: false,
        quote: item.quote ? mapQuoteToPluginQuoteView(item.quote) : null,
        metrics: item.metrics ? mapMetricsToPluginEnergyMetricsView(item.metrics) : null,
        degraded: item.degraded,
        auctionTurnoverCny: item.auctionTurnover,
        prevAuctionTurnoverCny: item.prevAuctionTurnover,
        prevFullDayTurnoverCny: item.prevFullDayTurnover,
      })),
    };
  }

  private async runPluginEvalFrame(
    state: MarketDashboardState,
    watchlistItems: readonly WatchlistItemRow[],
    nowMs: number,
    barsDirty: boolean
  ): Promise<void> {
    if (!this.pluginHost || this.stopped) return;

    const tradeDate = state.status.tradeDate;
    const symbolsSig = [
      `MT:${state.marketTotal.todaySeries.length}:${state.marketTotal.prevSeries.length}`,
      ...state.indices.map((i) => `${i.symbol}:${i.todaySeries.length}:${i.prevSeries.length}`),
      ...state.watchlist.map((w) => `${w.symbol}:${w.todaySeries.length}:${w.prevSeries.length}`),
    ].join('|');
    if (
      barsDirty ||
      this.lastPluginBarsSyncedDate !== tradeDate ||
      symbolsSig !== this.lastPluginSyncedSymbolsSignature
    ) {
      this.pluginHost.syncBars(this.buildPluginSyncBarsPayload(state));
      this.lastPluginBarsSyncedDate = tradeDate;
      this.lastPluginSyncedSymbolsSignature = symbolsSig;
    }
    this.pluginHost.updateMarketSummary(mapDashboardToPluginMarketSummary(state));

    const frame = this.buildWorkerLiveFrame(state, nowMs);
    const evalRes = await this.pluginHost.evaluateLiveFrame(frame);
    if (this.stopped) return;

    // 将跨插件全局截断告警（12 条曲线 / 3 个胶囊）写入插件日志避免静默丢失
    if (evalRes.warnings.length > 0) {
      const globalTruncationWarnings = evalRes.warnings.filter(
        (w) => w.includes('全局上限') || w.includes('跨插件')
      );
      if (globalTruncationWarnings.length > 0) {
        this.pluginHost.recordCrossPluginWarnings(globalTruncationWarnings);
      }
    }

    // 超时或子进程重启期间：保留上一帧叠加层与胶囊，显式标为 stale: true
    if (evalRes.timedOut || evalRes.stale) {
      const staleOverlays: LivePluginOverlaysPayload = {
        tradeDate,
        asOfTimestampMs: this.latestPluginOverlays?.asOfTimestampMs ?? nowMs,
        stale: true,
        bySymbol: this.latestPluginOverlays?.bySymbol ?? {},
      };
      const staleBadges: LivePluginBadgesPayload = {
        tradeDate,
        asOfTimestampMs: this.latestPluginBadges?.asOfTimestampMs ?? nowMs,
        stale: true,
        bySymbol: this.latestPluginBadges?.bySymbol ?? {},
      };
      this.latestPluginOverlays = staleOverlays;
      this.latestPluginBadges = staleBadges;
      this.onPluginOverlaysUpdated?.(staleOverlays);
      this.onPluginBadgesUpdated?.(staleBadges);
      return;
    }

    // 派发经守卫与 PluginSignalGate 校验通过的实盘插件信号
    if (
      state.status.mode === 'LIVE' &&
      this.alertsEnabled &&
      !state.status.stale &&
      tradeDate &&
      evalRes.signals.length > 0
    ) {
      const watchlistMap = new Map(watchlistItems.map((w) => [w.symbol.toUpperCase(), w]));
      const indexMap = new Map(state.indices.map((i) => [i.symbol.toUpperCase(), i]));
      const symbolNameMap = new Map<string, string>([
        [MARKET_TOTAL_SYMBOL, state.marketTotal.name],
        ...state.indices.map((i) => [i.symbol.toUpperCase(), i.name] as const),
        ...state.watchlist.map((w) => [w.symbol.toUpperCase(), w.name] as const),
      ]);

      const isAuctionPhase =
        frame.phase === 'OPEN_AUCTION' || frame.phase === 'AUCTION_GAP';

      for (const sig of evalRes.signals) {
        const manifest = this.pluginHost.getManifest(sig.pluginId);
        const allowAuction = Boolean(manifest?.allowAuctionSignals);
        const isAuctionSignal = !frame.isContinuousTrading && isAuctionPhase && allowAuction;

        if (!frame.isContinuousTrading && !isAuctionSignal) {
          continue;
        }

        // 标的级提醒开关守卫
        const upperSym = sig.symbol.toUpperCase();
        if (upperSym !== MARKET_TOTAL_SYMBOL) {
          if (indexMap.has(upperSym)) {
            const idxRule = this.indexThresholds[upperSym as keyof ManagedIndexThresholdMap];
            if (idxRule?.enabled === false) continue;
          } else {
            const wl = watchlistMap.get(upperSym);
            if (!wl || !wl.alertEnabled) continue;
          }
        }

        // 若为 09:25 集合竞价信号，校验该标的具备有效竞价锚点
        if (isAuctionSignal) {
          let hasAuctionAnchor = false;
          if (upperSym === MARKET_TOTAL_SYMBOL) {
            hasAuctionAnchor =
              state.marketTotal.auctionTurnover !== null && state.marketTotal.auctionTurnover > 0;
          } else {
            const targetSnap =
              state.indices.find((i) => i.symbol.toUpperCase() === upperSym) ??
              state.watchlist.find((w) => w.symbol.toUpperCase() === upperSym);
            hasAuctionAnchor =
              targetSnap !== undefined &&
              targetSnap.auctionTurnover !== null &&
              targetSnap.auctionTurnover > 0;
          }
          if (!hasAuctionAnchor) continue;
        }

        const gateDecision = this.pluginHost.signalGate.evaluate(sig, nowMs);
        if (!gateDecision.allowed) {
          if (
            gateDecision.reason === 'rate_limit_window' ||
            gateDecision.reason === 'rate_limit_day'
          ) {
            const reasonLabel =
              gateDecision.reason === 'rate_limit_window'
                ? '触发 60 秒窗口限流上限'
                : '触发单日告警总数上限';
            this.pluginHost.recordHostWarning(
              sig.pluginId,
              `信号 ${sig.symbol}/${sig.signalKey} 被宿主门控拦截：${reasonLabel}`,
              'LIVE'
            );
          }
          continue;
        }

        const event: AlertEventInput = {
          symbol: upperSym,
          name: symbolNameMap.get(upperSym) ?? upperSym,
          tradeDate,
          minuteIndex: isAuctionSignal ? -1 : (frame.minuteIndex ?? 0),
          eventType: 'PLUGIN_SIGNAL',
          direction: null,
          slope: null,
          windowMultiple: null,
          cumRatio: null,
          ruleKey: gateDecision.ruleKey,
          thresholdMeta: null,
          pluginMeta: {
            pluginId: sig.pluginId,
            pluginName: sig.pluginName,
            tag: sig.tag,
            tone: sig.tone,
            chartMarker: sig.chartMarker,
          },
          message: sig.message,
          createdAt: nowMs,
        };
        this.onAlertTriggered?.(event);
      }
    }

    const nextOverlays: LivePluginOverlaysPayload = {
      tradeDate,
      asOfTimestampMs: nowMs,
      stale: false,
      bySymbol: evalRes.overlaysBySymbol,
    };
    const nextBadges: LivePluginBadgesPayload = {
      tradeDate,
      asOfTimestampMs: nowMs,
      stale: false,
      bySymbol: evalRes.badgesBySymbol,
    };
    this.latestPluginOverlays = nextOverlays;
    this.latestPluginBadges = nextBadges;
    this.onPluginOverlaysUpdated?.(nextOverlays);
    this.onPluginBadgesUpdated?.(nextBadges);
  }

  private async pollAndIngestSnapshots(
    symbols: readonly string[],
    nameLookup: ReadonlyMap<string, string>,
    nowMs: number,
    phase: MarketPhase
  ): Promise<void> {
    const snapshots = await this.failover.pollSnapshots({
      symbols,
      nameLookup,
      nowMs,
      isStopped: () => this.stopped,
    });
    if (!snapshots || this.stopped) return;
    this.minuteAggregator.ingestSnapshots({
      snapshots,
      displayTradeDate: this.displayTradeDate,
      nowMs,
      phase,
    });
  }

  private collectSymbols(watchlistItems: readonly WatchlistItemRow[]): string[] {
    return collectMonitoredSymbols(
      this.enabledOptionalIndices,
      this.enabledCoreIndices,
      watchlistItems
    );
  }

  private flushRecordedDataNotifications(): void {
    if (this.dirtyRecordedDates.size === 0 || this.stopped) return;
    const dates = [...this.dirtyRecordedDates];
    this.dirtyRecordedDates.clear();
    this.onRecordedDataUpdated?.(dates);
  }
}
