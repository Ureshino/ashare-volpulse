import type { ReplaySpeedMultiplier } from './constants';
import type { KlinePeriod, KlineResponse, MultiKlineResponse } from './kline';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
  PluginCommitImportOptions,
  PluginCommitImportResult,
  PluginImportPreview,
  PluginLogEntry,
  PluginManagerSnapshot,
  ReplayPluginUpdatePatch,
} from './pluginTypes';
import type {
  AlertDirection,
  AlertDispatchPayload,
  AlertEventRow,
  BootstrapState,
  BossKeyStatus,
  CustomHttpProviderConfig,
  CustomProviderHealthDetail,
  CustomProviderTestInput,
  CustomProviderTokenStatus,
  DatabaseRetentionStats,
  DesktopShellState,
  HudMode,
  MarketDashboardState,
  MonitorConfig,
  OpenDetailOptions,
  ProviderHealthStatus,
  ReplayApplyParamsResult,
  ReplayAvailableDateInfo,
  ReplayMonitorParams,
  ReplaySessionState,
  SecretStatus,
  TickerSearchResult,
  UiZoomToastPayload,
  UninstallCleanupPreview,
  UninstallCleanupResult,
  UpdateState,
  WatchlistAddInput,
  WatchlistItemRow,
  WatchlistUpdateInput,
} from './types';

/** 主进程与渲染进程共享 IPC 通道定义 */
export const IPC_CHANNELS = {
  APP_GET_BOOTSTRAP_STATE: 'app:get-bootstrap-state',
  APP_GET_UNINSTALL_CLEANUP_PREVIEW: 'app:get-uninstall-cleanup-preview',
  APP_EXECUTE_UNINSTALL_CLEANUP: 'app:execute-uninstall-cleanup',
  SECRET_GET_STATUS: 'secret:get-status',
  SECRET_SAVE_KEY: 'secret:save-key',
  SECRET_CLEAR_KEY: 'secret:clear-key',
  SECRET_TEST_CONNECTION: 'secret:test-connection',
  CUSTOM_PROVIDER_GET_CONFIG: 'custom-provider:get-config',
  CUSTOM_PROVIDER_SAVE_CONFIG: 'custom-provider:save-config',
  CUSTOM_PROVIDER_GET_TOKEN_STATUS: 'custom-provider:get-token-status',
  CUSTOM_PROVIDER_SAVE_TOKEN: 'custom-provider:save-token',
  CUSTOM_PROVIDER_CLEAR_TOKEN: 'custom-provider:clear-token',
  CUSTOM_PROVIDER_TEST_CONNECTION: 'custom-provider:test-connection',
  DB_GET_RETENTION_STATS: 'db:get-retention-stats',
  MARKET_GET_STATE: 'market:get-state',
  MARKET_REFRESH_NOW: 'market:refresh-now',
  KLINE_GET: 'kline:get',
  KLINE_GET_MULTI: 'kline:get-multi',
  MARKET_STATE_UPDATED: 'market:state-updated',
  ALERT_TRIGGERED: 'alert:triggered',
  ALERT_GET_RECENT: 'alert:get-recent',
  ALERT_MARK_READ: 'alert:mark-read',
  ALERT_MARK_ALL_READ: 'alert:mark-all-read',
  ALERT_SIMULATE: 'alert:simulate',
  TICKER_SEARCH: 'ticker:search',
  MONITOR_GET_CONFIG: 'monitor:get-config',
  MONITOR_UPDATE_CONFIG: 'monitor:update-config',
  MONITOR_CONFIG_UPDATED: 'monitor:config-updated',
  WATCHLIST_GET_ALL: 'watchlist:get-all',
  WATCHLIST_ADD: 'watchlist:add',
  WATCHLIST_REMOVE: 'watchlist:remove',
  WATCHLIST_REORDER: 'watchlist:reorder',
  WATCHLIST_UPDATE: 'watchlist:update',
  SHELL_GET_STATE: 'shell:get-state',
  SHELL_STATE_UPDATED: 'shell:state-updated',
  SHELL_OPEN_DETAIL: 'shell:open-detail',
  SHELL_HIDE_DETAIL: 'shell:hide-detail',
  SHELL_HIDE_HUD: 'shell:hide-hud',
  SHELL_SET_OPACITY: 'shell:set-opacity',
  SHELL_SET_ALWAYS_ON_TOP: 'shell:set-always-on-top',
  SHELL_SET_MUTED: 'shell:set-muted',
  SHELL_SET_BOSS_KEY: 'shell:set-boss-key',
  SHELL_SET_AUTO_LAUNCH: 'shell:set-auto-launch',
  SHELL_SET_HUD_MODE: 'shell:set-hud-mode',
  SHELL_SET_UI_ZOOM_FACTOR: 'shell:set-ui-zoom-factor',
  SHELL_UI_ZOOM_TOAST: 'shell:ui-zoom-toast',
  SHELL_SET_DETAIL_MODAL_OPEN: 'shell:set-detail-modal-open',
  SHELL_RETRY_TRAY: 'shell:retry-tray',
  SHELL_QUIT_APP: 'shell:quit-app',
  REPLAY_GET_DATES: 'replay:get-dates',
  REPLAY_GET_STATE: 'replay:get-state',
  REPLAY_LOAD_DATE: 'replay:load-date',
  REPLAY_PLAY: 'replay:play',
  REPLAY_PAUSE: 'replay:pause',
  REPLAY_RESTART: 'replay:restart',
  REPLAY_SEEK: 'replay:seek',
  REPLAY_STEP: 'replay:step',
  REPLAY_SET_SPEED: 'replay:set-speed',
  REPLAY_UPDATE_PARAMS: 'replay:update-params',
  REPLAY_RESET_PARAMS: 'replay:reset-params',
  REPLAY_UPDATE_PLUGINS: 'replay:update-plugins',
  REPLAY_APPLY_PARAMS_TO_LIVE: 'replay:apply-params-to-live',
  REPLAY_STATE_UPDATED: 'replay:state-updated',
  UPDATE_GET_STATE: 'update:get-state',
  UPDATE_CHECK_NOW: 'update:check-now',
  UPDATE_SET_AUTO_CHECK: 'update:set-auto-check',
  UPDATE_START_DOWNLOAD: 'update:start-download',
  UPDATE_PAUSE_DOWNLOAD: 'update:pause-download',
  UPDATE_CANCEL_DOWNLOAD: 'update:cancel-download',
  UPDATE_APPLY_INSTALL: 'update:apply-install',
  UPDATE_OPEN_DOWNLOAD_FOLDER: 'update:open-download-folder',
  UPDATE_OPEN_EXTERNAL_URL: 'update:open-external-url',
  UPDATE_DISMISS_LAST_ERROR: 'update:dismiss-last-error',
  UPDATE_STATE_UPDATED: 'update:state-updated',
  PLUGIN_GET_ALL: 'plugin:get-all',
  PLUGIN_PICK_AND_PREVIEW: 'plugin:pick-and-preview',
  PLUGIN_COMMIT_IMPORT: 'plugin:commit-import',
  PLUGIN_SET_ENABLED: 'plugin:set-enabled',
  PLUGIN_SET_REPLAY_ENABLED: 'plugin:set-replay-enabled',
  PLUGIN_SAVE_CONFIG: 'plugin:save-config',
  PLUGIN_SAVE_SECRET: 'plugin:save-secret',
  PLUGIN_CLEAR_SECRET: 'plugin:clear-secret',
  PLUGIN_RELOAD: 'plugin:reload',
  PLUGIN_RESTART_WORKER: 'plugin:restart-worker',
  PLUGIN_UNINSTALL: 'plugin:uninstall',
  PLUGIN_GET_LOGS: 'plugin:get-logs',
  PLUGIN_OPEN_DIR: 'plugin:open-dir',
  PLUGIN_STATE_UPDATED: 'plugin:state-updated',
  PLUGIN_GET_LIVE_OVERLAYS: 'plugin:get-live-overlays',
  PLUGIN_GET_LIVE_BADGES: 'plugin:get-live-badges',
  PLUGIN_OVERLAYS_UPDATED: 'plugin:overlays-updated',
  PLUGIN_BADGES_UPDATED: 'plugin:badges-updated',
} as const;

/** 通过 contextBridge 暴露给渲染进程的严格类型化 API */
export interface PreloadApi {
  getBootstrapState(): Promise<BootstrapState>;
  getUninstallCleanupPreview(): Promise<UninstallCleanupPreview>;
  executeUninstallCleanup(): Promise<UninstallCleanupResult>;
  getSecretStatus(): Promise<SecretStatus>;
  saveSecretApiKey(apiKey: string): Promise<SecretStatus>;
  clearSecretApiKey(): Promise<SecretStatus>;
  testHithinkConnection(): Promise<ProviderHealthStatus>;
  getCustomProviderConfig(): Promise<CustomHttpProviderConfig>;
  saveCustomProviderConfig(
    patch: Partial<CustomHttpProviderConfig>
  ): Promise<CustomHttpProviderConfig>;
  getCustomProviderTokenStatus(): Promise<CustomProviderTokenStatus>;
  saveCustomProviderToken(token: string): Promise<CustomProviderTokenStatus>;
  clearCustomProviderToken(): Promise<CustomProviderTokenStatus>;
  testCustomProviderConnection(
    input?: CustomProviderTestInput
  ): Promise<CustomProviderHealthDetail>;
  getDatabaseRetentionStats(): Promise<DatabaseRetentionStats>;
  getMarketState(): Promise<MarketDashboardState | null>;
  refreshMarketNow(): Promise<MarketDashboardState | null>;
  getKline(request: { symbol: string; period: KlinePeriod; forceRefresh?: boolean }): Promise<KlineResponse>;
  getMultiKline(request: { symbol: string; periods: KlinePeriod[]; forceRefresh?: boolean }): Promise<MultiKlineResponse>;
  searchTickers(keyword: string, limit?: number): Promise<TickerSearchResult[]>;
  getMonitorConfig(): Promise<MonitorConfig>;
  updateMonitorConfig(patch: Partial<MonitorConfig>): Promise<MonitorConfig>;
  getWatchlist(): Promise<WatchlistItemRow[]>;
  addWatchlistItem(input: WatchlistAddInput): Promise<WatchlistItemRow[]>;
  removeWatchlistItem(symbol: string): Promise<WatchlistItemRow[]>;
  reorderWatchlist(symbols: string[]): Promise<WatchlistItemRow[]>;
  updateWatchlistItem(input: WatchlistUpdateInput): Promise<WatchlistItemRow[]>;
  getShellState(): Promise<DesktopShellState>;
  openDetail(options?: OpenDetailOptions): Promise<DesktopShellState>;
  hideDetail(): Promise<DesktopShellState>;
  hideHud(): Promise<DesktopShellState>;
  setHudOpacity(opacity: number): Promise<DesktopShellState>;
  setAlwaysOnTop(alwaysOnTop: boolean): Promise<DesktopShellState>;
  setMuted(muted: boolean): Promise<DesktopShellState>;
  setBossKey(accelerator: string): Promise<BossKeyStatus>;
  setAutoLaunch(enabled: boolean): Promise<DesktopShellState>;
  setHudMode(mode: HudMode): Promise<DesktopShellState>;
  setUiZoomFactor(zoomFactor: number): Promise<DesktopShellState>;
  setDetailModalOpen(open: boolean): Promise<void>;
  retryTray(): Promise<DesktopShellState>;
  quitApp(): Promise<void>;
  getRecentAlerts(tradeDate?: string, limit?: number): Promise<AlertEventRow[]>;
  markAlertRead(id: number): Promise<boolean>;
  markAllAlertsRead(tradeDate?: string): Promise<number>;
  simulateAlert(direction: AlertDirection, symbol?: string): Promise<AlertDispatchPayload>;
  getReplayAvailableDates(): Promise<ReplayAvailableDateInfo[]>;
  getReplayState(): Promise<ReplaySessionState>;
  loadReplayDate(tradeDate?: string | null): Promise<ReplaySessionState>;
  playReplay(): Promise<ReplaySessionState>;
  pauseReplay(): Promise<ReplaySessionState>;
  restartReplay(): Promise<ReplaySessionState>;
  seekReplay(stepIndex: number): Promise<ReplaySessionState>;
  stepReplay(delta: number): Promise<ReplaySessionState>;
  setReplaySpeed(speed: ReplaySpeedMultiplier): Promise<ReplaySessionState>;
  updateReplayParams(patch: Partial<ReplayMonitorParams>): Promise<ReplaySessionState>;
  resetReplayParams(): Promise<ReplaySessionState>;
  updateReplayPlugins(patch: ReplayPluginUpdatePatch): Promise<ReplaySessionState>;
  applyReplayParamsToLive(): Promise<ReplayApplyParamsResult>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateState>;
  setAutoCheckUpdate(enabled: boolean): Promise<UpdateState>;
  startUpdateDownload(): Promise<UpdateState>;
  pauseUpdateDownload(): Promise<UpdateState>;
  cancelUpdateDownload(): Promise<UpdateState>;
  applyUpdateInstall(): Promise<UpdateState>;
  openUpdateDownloadFolder(): Promise<boolean>;
  openExternalUrl(url: string): Promise<boolean>;
  dismissLastUpdateError(): Promise<UpdateState>;
  getPluginsSnapshot(): Promise<PluginManagerSnapshot>;
  pickAndPreviewPlugin(): Promise<PluginImportPreview | null>;
  commitImportPlugin(
    previewToken: string,
    options?: PluginCommitImportOptions
  ): Promise<PluginCommitImportResult>;
  setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginManagerSnapshot>;
  setPluginReplayEnabled(pluginId: string, replayEnabled: boolean): Promise<PluginManagerSnapshot>;
  savePluginConfig(pluginId: string, config: unknown): Promise<PluginManagerSnapshot>;
  savePluginSecret(
    pluginId: string,
    fieldKey: string,
    plainValue: string
  ): Promise<PluginManagerSnapshot>;
  clearPluginSecret(pluginId: string, fieldKey: string): Promise<PluginManagerSnapshot>;
  reloadPlugin(pluginId: string): Promise<PluginManagerSnapshot>;
  restartPluginWorker(): Promise<PluginManagerSnapshot>;
  uninstallPlugin(pluginId: string, removeDataDir?: boolean): Promise<PluginManagerSnapshot>;
  getPluginLogs(pluginId: string): Promise<PluginLogEntry[]>;
  openPluginsDir(): Promise<boolean>;
  getLivePluginOverlays(): Promise<LivePluginOverlaysPayload | null>;
  getLivePluginBadges(): Promise<LivePluginBadgesPayload | null>;
  onMarketStateUpdated(listener: (state: MarketDashboardState) => void): () => void;
  onAlertTriggered(listener: (event: AlertDispatchPayload) => void): () => void;
  onShellStateUpdated(listener: (state: DesktopShellState) => void): () => void;
  onUiZoomToast(listener: (payload: UiZoomToastPayload) => void): () => void;
  onMonitorConfigUpdated(listener: (config: MonitorConfig) => void): () => void;
  onReplayStateUpdated(listener: (state: ReplaySessionState) => void): () => void;
  onUpdateStateUpdated(listener: (state: UpdateState) => void): () => void;
  onPluginStateUpdated(listener: (snapshot: PluginManagerSnapshot) => void): () => void;
  onPluginOverlaysUpdated(listener: (payload: LivePluginOverlaysPayload) => void): () => void;
  onPluginBadgesUpdated(listener: (payload: LivePluginBadgesPayload) => void): () => void;
}
