/**
 * 单文件 JS 插件系统共享类型契约（与 docs/plugin-sdk/volpulse-plugin.d.ts 严格对齐）
 *
 * 包含两部分：
 * 1. 插件 ABI 与只读行情 DTO（与主程序内部结构解耦）
 * 2. 宿主管理、导入预览、Worker 运维、实盘增量推送与复盘稀疏存储契约
 */

// ============================================================================
// 1. 插件 ABI 与只读行情 DTO（权威源：docs/plugin-sdk/volpulse-plugin.d.ts）
// ============================================================================

export type PluginRuntimeMode = 'LIVE' | 'REPLAY';

export type PluginMarketPhase =
  | 'PRE_MARKET'
  | 'OPEN_AUCTION'
  | 'AUCTION_GAP'
  | 'MORNING_SESSION'
  | 'LUNCH_BREAK'
  | 'AFTERNOON_SESSION'
  | 'POST_MARKET'
  | 'CLOSED_DAY';

export type PluginVolumeState = 'EXPANDING' | 'FLAT' | 'SHRINKING' | 'UNAVAILABLE';

export type PluginVolumePriceQuadrant =
  | 'EXPANDING_UP'
  | 'EXPANDING_DOWN'
  | 'SHRINKING_UP'
  | 'SHRINKING_DOWN';

export type PluginScopeTarget = 'market_total' | 'indices' | 'watchlist';

export type PluginAlertSubscription = 'none' | 'self' | 'all';

export type PluginSemanticTone = 'up' | 'down' | 'warn' | 'accent' | 'neutral';

export type PluginSignalTone = 'up' | 'down' | 'neutral';

export type PluginLineStyle = 'solid' | 'dashed' | 'dotted';

export type PluginMarkerShape = 'triangleUp' | 'triangleDown' | 'circle' | 'diamond';

export interface PluginBarPoint {
  readonly minuteIndex: number;
  readonly minuteLabel: string;
  readonly price: number;
  readonly cumVolumeShares: number;
  readonly cumTurnoverCny: number;
  readonly barTurnoverCny: number | null;
}

export interface PluginMarketTotalBarPoint {
  readonly minuteIndex: number;
  readonly cumTurnoverCny: number;
  readonly barTurnoverCny: number | null;
}

export interface PluginQuoteView {
  readonly price: number;
  readonly prevClose: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly changeAmt: number;
  readonly changePct: number;
  readonly volumeShares: number;
  readonly turnoverCny: number;
  readonly tradeDate: string;
  readonly timestampMs: number;
}

export interface PluginEnergyMetricsView {
  readonly minuteIndex: number;
  readonly elapsedSeconds: number;
  readonly todayCumTurnoverCny: number | null;
  readonly baselineAlignedCumTurnoverCny: number | null;
  readonly cumDiffCny: number | null;
  readonly cumRatio: number | null;
  readonly cumRatioPct: number | null;
  readonly predictedFullDayTurnoverCny: number | null;
  readonly volumeState: PluginVolumeState;
  readonly slope: number | null;
  readonly windowMultiple: number | null;
  readonly windowDeviationPct: number | null;
  readonly slopeWindow: number;
}

export interface PluginSymbolView {
  readonly symbol: string;
  readonly name: string;
  readonly isIndex: boolean;
  readonly quote: Readonly<PluginQuoteView> | null;
  readonly metrics: Readonly<PluginEnergyMetricsView> | null;
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
  readonly todaySeries: readonly Readonly<PluginBarPoint>[];
  readonly prevSeries: readonly Readonly<PluginBarPoint>[];
  readonly degraded: boolean;
}

export interface PluginMarketTotalView {
  readonly symbol: 'MARKET_TOTAL';
  readonly name: string;
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  readonly cumTurnoverCny: number | null;
  readonly shTurnoverCny: number | null;
  readonly szTurnoverCny: number | null;
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
  readonly metrics: Readonly<PluginEnergyMetricsView> | null;
  readonly todaySeries: readonly Readonly<PluginMarketTotalBarPoint>[];
  readonly prevSeries: readonly Readonly<PluginMarketTotalBarPoint>[];
  readonly degraded: boolean;
}

export interface PluginMarketSummary {
  readonly phase: PluginMarketPhase;
  readonly tradeDate: string | null;
  readonly stale: boolean;
  readonly marketTotalCumTurnoverCny: number | null;
  readonly symbols: readonly Readonly<{
    symbol: string;
    name: string;
    isIndex: boolean;
    price: number | null;
    changePct: number | null;
    turnoverCny: number | null;
  }>[];
}

export type PluginConfigField =
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'number';
      readonly default: number | null;
      readonly min?: number;
      readonly max?: number;
      readonly step?: number;
      readonly nullable?: boolean;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'boolean';
      readonly default: boolean;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'string';
      readonly default: string;
      readonly placeholder?: string;
      readonly maxLength?: number;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'select';
      readonly default: string;
      readonly options: readonly Readonly<{ value: string; label: string }>[];
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'secret';
      readonly default?: '';
      readonly placeholder?: string;
    };

export interface PluginConfigSchema {
  readonly global?: readonly PluginConfigField[];
  readonly perSymbol?: readonly PluginConfigField[];
}

export type PluginConfigPrimitive = number | boolean | string | null;

export interface PluginConfigValues {
  readonly global: Readonly<Record<string, PluginConfigPrimitive>>;
  readonly perSymbol: Readonly<Record<string, Readonly<Record<string, PluginConfigPrimitive>>>>;
}

export type PluginSecretsMap = Readonly<Record<string, string | null>>;

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PluginHelpers {
  calcVwapSeries(symbolView: PluginSymbolView): Array<number | null>;
  calcMa(values: ReadonlyArray<number | null>, window: number): Array<number | null>;
  minuteIndexToLabel(minuteIndex: number): string;
  slotIndexToLabel(slotIndex: number): string;
  formatTurnover(cny: number | null): string;
  calcVolumePriceQuadrant(symbolView: PluginSymbolView): PluginVolumePriceQuadrant | null;
}

export interface PluginBaseContext {
  readonly pluginId: string;
  readonly mode: PluginRuntimeMode;
  readonly isReplay: boolean;
  readonly config: PluginConfigValues;
  readonly state: Record<string, unknown>;
  readonly store: Record<string, unknown>;
  readonly dataDir: string;
  readonly helpers: PluginHelpers;
  readonly log: PluginLogger;
}

export interface PluginLifecycleContext extends PluginBaseContext {
  readonly secrets: PluginSecretsMap;
  readonly tradeDate: string | null;
}

export interface PluginDayStartContext extends PluginBaseContext {
  readonly tradeDate: string;
  readonly prevTradeDate: string | null;
  readonly secrets: PluginSecretsMap;
}

export interface PluginScheduleContext extends PluginBaseContext {
  readonly mode: 'LIVE';
  readonly isReplay: false;
  readonly timestampMs: number;
  readonly secrets: PluginSecretsMap;
  readonly marketSummary: Readonly<PluginMarketSummary>;
}

export interface PluginEvaluateContext extends PluginBaseContext {
  readonly phase: PluginMarketPhase;
  readonly isContinuousTrading: boolean;
  readonly stale: boolean;
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  readonly minuteIndex: number | null;
  readonly slotIndex: number;
  readonly elapsedSeconds: number;
  readonly timestampMs: number;
  readonly marketTotal: Readonly<PluginMarketTotalView>;
  readonly indices: readonly Readonly<PluginSymbolView>[];
  readonly watchlist: readonly Readonly<PluginSymbolView>[];
}

export interface PluginAlertContext extends PluginBaseContext {
  readonly mode: 'LIVE';
  readonly isReplay: false;
  readonly secrets: PluginSecretsMap;
}

export interface PluginChartMarker {
  readonly label: string;
  readonly shape?: PluginMarkerShape;
  readonly color?: string;
  readonly price?: number;
}

export interface PluginAlertMeta {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly tag: string;
  readonly tone: PluginSignalTone;
  readonly chartMarker?: Readonly<PluginChartMarker> | null;
}

export interface PluginAlertCallbackEvent {
  readonly id: number;
  readonly eventType:
    | 'VOLUME_SLOPE'
    | 'MARKET_MILESTONE'
    | 'MARKET_PREDICT_ABOVE'
    | 'MARKET_PREDICT_BELOW'
    | 'PRICE_ABOVE'
    | 'PRICE_BELOW'
    | 'CHANGE_PCT_ABOVE'
    | 'CHANGE_PCT_BELOW'
    | 'PLUGIN_SIGNAL';
  readonly symbol: string;
  readonly name: string;
  readonly tradeDate: string;
  readonly minuteIndex: number;
  readonly direction: 'SURGE' | 'SHRINK' | null;
  readonly slope: number | null;
  readonly windowMultiple: number | null;
  readonly cumRatio: number | null;
  readonly ruleKey: string | null;
  readonly thresholdMeta: Readonly<{
    ruleType: string;
    thresholdValue: number;
    actualValue: number;
    unit: 'CNY' | 'PRICE' | 'PCT';
    tone: 'up' | 'down';
  }> | null;
  readonly pluginMeta: Readonly<PluginAlertMeta> | null;
  readonly message: string;
  readonly createdAt: number;
  readonly isSimulated: boolean;
}

export interface PluginSignalOutput {
  readonly symbol: string;
  readonly signalKey: string;
  readonly tone?: PluginSignalTone;
  readonly tag?: string;
  readonly message: string;
  readonly cooldownMinutes?: number;
  readonly oncePerDay?: boolean;
  readonly chartMarker?: PluginChartMarker;
}

export interface PluginOverlayLine {
  readonly id: string;
  readonly name: string;
  readonly axis: 'price' | 'marginal';
  readonly color: string;
  readonly width?: number;
  readonly style?: PluginLineStyle;
  readonly data: ReadonlyArray<number | null>;
  readonly repaintable?: boolean;
}

export interface PluginPriceLine {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly axis?: 'price' | 'marginal';
  readonly color?: string;
  readonly style?: PluginLineStyle;
}

export interface PluginOverlayMarker {
  readonly id?: string;
  readonly slotIndex?: number;
  readonly minuteIndex?: number;
  readonly axis?: 'price' | 'marginal';
  readonly value?: number;
  readonly label: string;
  readonly detail?: string;
  readonly shape?: PluginMarkerShape;
  readonly color?: string;
}

export interface PluginSymbolOverlay {
  readonly lines?: readonly PluginOverlayLine[];
  readonly priceLines?: readonly PluginPriceLine[];
  readonly markers?: readonly PluginOverlayMarker[];
}

export interface PluginBadgeOutput {
  readonly text: string;
  readonly tone: PluginSemanticTone;
  readonly tooltip?: string;
}

export interface PluginEvaluateResult {
  readonly signals?: readonly PluginSignalOutput[];
  readonly overlays?: Readonly<Record<string, PluginSymbolOverlay>>;
  readonly badges?: Readonly<Record<string, readonly PluginBadgeOutput[]>>;
}

export interface VolpulsePluginV1 {
  readonly apiVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author?: string;
  readonly scope?: readonly PluginScopeTarget[];
  readonly supportsReplay?: boolean;
  readonly subscribeAlerts?: PluginAlertSubscription;
  readonly allowAuctionSignals?: boolean;
  readonly scheduleIntervalSec?: number;
  readonly configSchema?: PluginConfigSchema;

  onInit?(ctx: PluginLifecycleContext): void | Promise<void>;
  onDayStart?(ctx: PluginDayStartContext): void | Promise<void>;
  onConfigChange?(ctx: PluginLifecycleContext): void | Promise<void>;
  onSchedule?(ctx: PluginScheduleContext): void | Promise<void>;
  evaluate?(ctx: PluginEvaluateContext): PluginEvaluateResult | void;
  onAlert?(event: PluginAlertCallbackEvent, ctx: PluginAlertContext): void | Promise<void>;
  onDispose?(ctx: PluginLifecycleContext): void | Promise<void>;
}

export type VolpulsePluginModule = VolpulsePluginV1 | { readonly default: VolpulsePluginV1 };

// ============================================================================
// 2. 宿主管理、导入预览、清洗输出与增量推送契约
// ============================================================================

export type PluginModuleFormat = 'esm' | 'cjs';

export type PluginRuntimeStatus =
  | 'ACTIVE'
  | 'DISABLED'
  | 'FAULTED'
  | 'MODIFIED_PENDING_CONFIRM';

export interface PluginHookCapabilities {
  readonly onInit: boolean;
  readonly onDayStart: boolean;
  readonly onConfigChange: boolean;
  readonly onSchedule: boolean;
  readonly evaluate: boolean;
  readonly onAlert: boolean;
  readonly onDispose: boolean;
}

export interface PluginManifestSummary {
  readonly apiVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author: string | null;
  readonly scope: readonly PluginScopeTarget[];
  readonly supportsReplay: boolean;
  readonly subscribeAlerts: PluginAlertSubscription;
  readonly allowAuctionSignals: boolean;
  readonly scheduleIntervalSec: number | null;
  readonly configSchema: PluginConfigSchema | null;
  readonly hooks: PluginHookCapabilities;
}

/** SQLite installed_plugins 表记录 */
export interface InstalledPluginRecord {
  readonly id: string;
  readonly fileName: string;
  readonly moduleFormat: PluginModuleFormat;
  readonly enabled: boolean;
  readonly replayEnabled: boolean;
  readonly configJson: string;
  readonly manifestJson?: string | null;
  readonly sha256: string;
  readonly installedAt: number;
  readonly updatedAt: number;
}

/** 静态源码预览提取结果（零执行阶段） */
export interface PluginStaticMetaPreview {
  readonly id: string | null;
  readonly name: string | null;
  readonly version: string | null;
  readonly description: string | null;
  readonly author: string | null;
  readonly apiVersion: number | null;
  readonly detectedFormat: PluginModuleFormat;
}

/** 两阶段防 TOCTOU 导入预览载荷 */
export interface PluginImportPreview {
  readonly previewToken: string;
  readonly fileName: string;
  readonly fileSizeBytes: number;
  readonly sha256: string;
  readonly sourcePreview: string;
  readonly staticMeta: PluginStaticMetaPreview;
  readonly isExisting?: boolean;
  readonly existingVersion: string | null;
  readonly inheritedSecretCount: number;
  readonly expiresAt: number;
}

export interface PluginCommitImportOptions {
  readonly confirmMismatch?: boolean;
  readonly enabled?: boolean;
  readonly replayEnabled?: boolean;
}

export interface PluginImportMismatchInfo {
  readonly staticId: string | null;
  readonly runtimeId: string;
  readonly staticVersion: string | null;
  readonly runtimeVersion: string;
  readonly isExisting?: boolean;
  readonly existingVersion?: string | null;
  readonly inheritedSecretCount?: number;
}

export interface PluginCommitImportResult {
  readonly ok: boolean;
  readonly mismatch?: PluginImportMismatchInfo;
  readonly plugin?: PluginItemView;
  readonly error?: string;
}

export type PluginLogLevel = 'info' | 'warn' | 'error';

export interface PluginLogEntry {
  readonly timestampMs: number;
  readonly level: PluginLogLevel;
  readonly message: string;
  readonly mode?: PluginRuntimeMode;
}

export interface PluginSecretFieldStatus {
  readonly key: string;
  readonly configured: boolean;
}

export interface PluginItemView {
  readonly id: string;
  readonly fileName: string;
  readonly filePath: string;
  readonly moduleFormat: PluginModuleFormat;
  readonly enabled: boolean;
  readonly replayEnabled: boolean;
  readonly sha256: string;
  readonly diskSha256: string | null;
  readonly installedAt: number;
  readonly updatedAt: number;
  readonly status: PluginRuntimeStatus;
  readonly manifest: PluginManifestSummary | null;
  readonly configValues: PluginConfigValues;
  readonly secretStatuses: readonly PluginSecretFieldStatus[];
  readonly avgEvalMs: number | null;
  readonly lastEvalMs: number | null;
  readonly consecutiveFaults: number;
  readonly todaySignalCount: number;
  readonly lastError: string | null;
}

export interface PluginWorkerHealthState {
  readonly running: boolean;
  readonly pid: number | null;
  readonly crashRestartCount: number;
  readonly crashLimitReached: boolean;
  readonly lastCrashError: string | null;
}

export interface PluginManagerSnapshot {
  readonly plugins: readonly PluginItemView[];
  readonly worker: PluginWorkerHealthState;
  readonly pluginsDir: string;
  readonly encryptionAvailable: boolean;
}

// ============================================================================
// 3. 清洗后的结构化输出与增量 IPC 载荷
// ============================================================================

export interface SanitizedPluginSignal {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly symbol: string;
  readonly signalKey: string;
  readonly tone: PluginSignalTone;
  readonly tag: string;
  readonly message: string;
  readonly cooldownMinutes: number;
  readonly oncePerDay: boolean;
  readonly chartMarker: PluginChartMarker | null;
}

export interface SanitizedPluginOverlayLine {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly id: string;
  /** ECharts 内部防撞名命名空间：plugin:<pluginId>:<id> */
  readonly seriesKey: string;
  readonly name: string;
  readonly axis: 'price' | 'marginal';
  readonly color: string;
  readonly width: number;
  readonly style: PluginLineStyle;
  readonly data: Array<number | null>;
  readonly repaintable: boolean;
}

export interface SanitizedPluginPriceLine {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly axis: 'price' | 'marginal';
  readonly color: string;
  readonly style: PluginLineStyle;
}

export interface SanitizedPluginOverlayMarker {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly id: string;
  readonly slotIndex: number;
  readonly axis: 'price' | 'marginal';
  readonly value: number | null;
  readonly label: string;
  readonly detail: string | null;
  readonly shape: PluginMarkerShape;
  readonly color: string;
}

export interface SanitizedPluginSymbolOverlay {
  readonly lines: SanitizedPluginOverlayLine[];
  readonly priceLines: SanitizedPluginPriceLine[];
  readonly markers: SanitizedPluginOverlayMarker[];
}

export interface SanitizedPluginBadge {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly text: string;
  readonly tone: PluginSemanticTone;
  readonly tooltip: string | null;
}

export interface SanitizedPluginEvaluateResult {
  readonly signals: SanitizedPluginSignal[];
  readonly overlays: Record<string, SanitizedPluginSymbolOverlay>;
  readonly badges: Record<string, SanitizedPluginBadge[]>;
  readonly warnings: string[];
}

/** 仅向详情浮层推送的实盘插件叠加层载荷（不广播给 HUD） */
export interface LivePluginOverlaysPayload {
  readonly tradeDate: string | null;
  readonly asOfTimestampMs: number;
  readonly stale: boolean;
  readonly bySymbol: Record<string, SanitizedPluginSymbolOverlay>;
}

/** 向详情浮层与 HUD 推送的实盘插件轻量胶囊载荷 */
export interface LivePluginBadgesPayload {
  readonly tradeDate: string | null;
  readonly asOfTimestampMs: number;
  readonly stale: boolean;
  readonly bySymbol: Record<string, SanitizedPluginBadge[]>;
}

// ============================================================================
// 4. 独立复盘回放稀疏存储与会话态契约
// ============================================================================

export type SparseReplayOverlayLine =
  | {
      readonly pluginId: string;
      readonly pluginName: string;
      readonly id: string;
      readonly seriesKey: string;
      readonly name: string;
      readonly axis: 'price' | 'marginal';
      readonly color: string;
      readonly width: number;
      readonly style: PluginLineStyle;
      readonly repaintable: false;
      /** 非重绘曲线：保存终态 241 序列，展示时按 slot <= stepIndex 截断 */
      readonly finalData: Array<number | null>;
    }
  | {
      readonly pluginId: string;
      readonly pluginName: string;
      readonly id: string;
      readonly seriesKey: string;
      readonly name: string;
      readonly axis: 'price' | 'marginal';
      readonly color: string;
      readonly width: number;
      readonly style: PluginLineStyle;
      readonly repaintable: true;
      /** 重绘曲线：按变化帧稀疏存储 */
      readonly frames: Array<{
        readonly stepIndex: number;
        readonly data: Array<number | null>;
      }>;
    };

export interface SparseReplaySymbolData {
  readonly lines: SparseReplayOverlayLine[];
  readonly priceLineFrames: Array<{
    readonly stepIndex: number;
    readonly items: SanitizedPluginPriceLine[];
  }>;
  readonly markerFrames: Array<{
    readonly stepIndex: number;
    readonly items: SanitizedPluginOverlayMarker[];
  }>;
  readonly badgeFrames: Array<{
    readonly stepIndex: number;
    readonly items: SanitizedPluginBadge[];
  }>;
}

export interface ReplayPluginTriggeredSignal {
  readonly stepIndex: number;
  readonly minuteIndex: number;
  readonly timestampMs: number;
  readonly symbol: string;
  readonly name: string;
  readonly pluginId: string;
  readonly pluginName: string;
  readonly signalKey: string;
  readonly ruleKey: string;
  readonly tag: string;
  readonly tone: PluginSignalTone;
  readonly message: string;
  readonly chartMarker: PluginChartMarker | null;
}

export interface ReplayPluginRunStat {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly triggerCount: number;
  readonly totalEvalMs: number;
  readonly avgEvalMs: number;
  readonly error: string | null;
}

export interface SparseReplayPluginResult {
  readonly generation: number;
  readonly tradeDate: string;
  readonly bySymbol: Record<string, SparseReplaySymbolData>;
  readonly signals: ReplayPluginTriggeredSignal[];
  readonly stats: ReplayPluginRunStat[];
  readonly error: string | null;
}

export interface ReplayAvailablePluginMeta {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly configSchema: PluginConfigSchema | null;
  readonly defaultConfig: PluginConfigValues;
}

/** 独立复盘回放会话态中的插件状态片段 */
export interface ReplayPluginSessionState {
  readonly availablePlugins: readonly ReplayAvailablePluginMeta[];
  readonly enabledPluginIds: readonly string[];
  readonly configOverrides: Readonly<Record<string, PluginConfigValues>>;
  readonly isCustomConfig: boolean;
  readonly stats: readonly ReplayPluginRunStat[];
  readonly error: string | null;
  readonly overlaysBySymbol: Record<string, SanitizedPluginSymbolOverlay>;
  readonly badgesBySymbol: Record<string, SanitizedPluginBadge[]>;
}

export interface ReplayPluginUpdatePatch {
  readonly enabledPluginIds?: readonly string[];
  readonly configOverrides?: Readonly<Record<string, PluginConfigValues>>;
  readonly resetConfigOverrides?: boolean;
}
