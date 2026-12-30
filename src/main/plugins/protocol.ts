import type {
  PluginAlertCallbackEvent,
  PluginBarPoint,
  PluginConfigValues,
  PluginEnergyMetricsView,
  PluginLogEntry,
  PluginManifestSummary,
  PluginMarketPhase,
  PluginMarketSummary,
  PluginMarketTotalBarPoint,
  PluginModuleFormat,
  PluginQuoteView,
  PluginSecretsMap,
  SanitizedPluginEvaluateResult,
  SparseReplayPluginResult,
} from '../../shared/pluginTypes';
import type { IntradayBarRow, MarketTotalState, SymbolEnergyMetricsView } from '../../shared/types';

export interface WorkerLoadPluginSpec {
  readonly id: string;
  readonly filePath: string;
  readonly format: PluginModuleFormat;
  readonly revision: number;
  readonly config: PluginConfigValues;
  readonly secrets: PluginSecretsMap;
  readonly dataDir: string;
  readonly enabled: boolean;
  readonly replayEnabled: boolean;
}

export interface WorkerSyncedSymbolSeries {
  readonly todaySeries: readonly PluginBarPoint[];
  readonly prevSeries: readonly PluginBarPoint[];
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
}

export interface WorkerSyncedMarketTotalSeries {
  readonly todaySeries: readonly PluginMarketTotalBarPoint[];
  readonly prevSeries: readonly PluginMarketTotalBarPoint[];
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
}

export interface WorkerSyncBarsPayload {
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  readonly bySymbol: Readonly<Record<string, WorkerSyncedSymbolSeries>>;
  readonly marketTotal: WorkerSyncedMarketTotalSeries;
}

export interface WorkerLiveSymbolSnapshotInput {
  readonly symbol: string;
  readonly name: string;
  readonly isIndex: boolean;
  readonly quote: Readonly<PluginQuoteView> | null;
  readonly metrics: Readonly<PluginEnergyMetricsView> | null;
  readonly degraded: boolean;
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
}

export interface WorkerLiveFrameInput {
  readonly phase: PluginMarketPhase;
  readonly isContinuousTrading: boolean;
  readonly stale: boolean;
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  readonly minuteIndex: number | null;
  readonly slotIndex: number;
  readonly elapsedSeconds: number;
  readonly timestampMs: number;
  readonly marketTotal: {
    readonly name: string;
    readonly cumTurnoverCny: number | null;
    readonly shTurnoverCny: number | null;
    readonly szTurnoverCny: number | null;
    readonly auctionTurnoverCny: number | null;
    readonly prevAuctionTurnoverCny: number | null;
    readonly prevFullDayTurnoverCny: number | null;
    readonly metrics: Readonly<PluginEnergyMetricsView> | null;
    readonly degraded: boolean;
  };
  readonly indices: readonly WorkerLiveSymbolSnapshotInput[];
  readonly watchlist: readonly WorkerLiveSymbolSnapshotInput[];
}

export interface WorkerPluginEvalOutcome {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly durationMs: number;
  readonly error: string | null;
  readonly result: SanitizedPluginEvaluateResult | null;
}

export interface WorkerEvaluateLiveFrameResponse {
  readonly seq: number;
  readonly outcomes: WorkerPluginEvalOutcome[];
}

export interface WorkerReplaySymbolDayData {
  readonly symbol: string;
  readonly name: string;
  readonly isIndex: boolean;
  readonly allTodayBars: readonly IntradayBarRow[];
  readonly todayAuction: { readonly openPrice: number; readonly auctionTurnover: number } | null;
  readonly prevBars: readonly IntradayBarRow[];
  readonly prevAuctionTurnover: number | null;
  readonly prevFullDayTurnover: number | null;
  readonly prevClose: number | null;
  readonly alertEnabled: boolean;
}

export interface WorkerReplayStepFrameInput {
  readonly stepIndex: number;
  readonly minuteIndex: number | null;
  readonly phase: PluginMarketPhase;
  readonly isContinuousTrading: boolean;
  readonly timestampMs: number;
  readonly elapsedSeconds: number;
  readonly marketTotal: MarketTotalState;
  readonly symbolMetrics: Readonly<
    Record<string, { readonly metrics: SymbolEnergyMetricsView | null; readonly degraded: boolean }>
  >;
}

export interface WorkerReplayPluginSpec {
  readonly id: string;
  readonly filePath: string;
  readonly format: PluginModuleFormat;
  readonly revision: number;
  readonly config: PluginConfigValues;
  readonly dataDir: string;
}

export interface WorkerReplayDayRequest {
  readonly generation: number;
  readonly tradeDate: string;
  readonly prevTradeDate: string | null;
  readonly alertsEnabled: boolean;
  readonly plugins: readonly WorkerReplayPluginSpec[];
  readonly indices: readonly WorkerReplaySymbolDayData[];
  readonly watchlist: readonly WorkerReplaySymbolDayData[];
  readonly steps: readonly WorkerReplayStepFrameInput[];
}

export interface WorkerValidateModuleResponse {
  readonly manifest: PluginManifestSummary;
}

export interface WorkerLoadPluginsResponse {
  readonly loaded: Array<{
    readonly id: string;
    readonly ok: boolean;
    readonly manifest?: PluginManifestSummary;
    readonly error?: string;
  }>;
}

export type HostToWorkerMessage =
  | {
      readonly type: 'validate-module';
      readonly reqId: number;
      readonly filePath: string;
      readonly format: PluginModuleFormat;
    }
  | {
      readonly type: 'load-plugins';
      readonly reqId: number;
      readonly plugins: readonly WorkerLoadPluginSpec[];
    }
  | {
      readonly type: 'run-day-start';
      readonly reqId: number;
      readonly tradeDate: string;
      readonly prevTradeDate: string | null;
      readonly activePluginIds: readonly string[];
    }
  | {
      readonly type: 'unload-plugin';
      readonly reqId: number;
      readonly pluginId: string;
    }
  | {
      readonly type: 'sync-bars';
      readonly payload: WorkerSyncBarsPayload;
    }
  | {
      readonly type: 'evaluate-live-frame';
      readonly reqId: number;
      readonly seq: number;
      readonly frame: WorkerLiveFrameInput;
      readonly activePluginIds: readonly string[];
    }
  | {
      readonly type: 'dispatch-live-alert';
      readonly event: PluginAlertCallbackEvent;
    }
  | {
      readonly type: 'update-market-summary';
      readonly summary: PluginMarketSummary;
    }
  | {
      readonly type: 'run-replay-day';
      readonly reqId: number;
      readonly payload: WorkerReplayDayRequest;
    }
  | {
      readonly type: 'shutdown';
      readonly reqId: number;
    };

export type WorkerToHostMessage =
  | { readonly type: 'ready' }
  | {
      readonly type: 'eval-enter';
      readonly pluginId: string;
      readonly seq: number;
      readonly kind: 'live' | 'replay' | 'lifecycle';
    }
  | {
      readonly type: 'eval-leave';
      readonly pluginId: string;
      readonly seq: number;
    }
  | {
      readonly type: 'log';
      readonly pluginId: string;
      readonly entry: PluginLogEntry;
    }
  | {
      readonly type: 'response';
      readonly reqId: number;
      readonly ok: true;
      readonly data:
        | WorkerValidateModuleResponse
        | WorkerLoadPluginsResponse
        | WorkerEvaluateLiveFrameResponse
        | SparseReplayPluginResult
        | Record<string, unknown>;
    }
  | {
      readonly type: 'response';
      readonly reqId: number;
      readonly ok: false;
      readonly error: string;
    };
