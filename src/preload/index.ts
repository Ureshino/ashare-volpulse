import { contextBridge, ipcRenderer } from 'electron';
import type { ReplaySpeedMultiplier } from '../shared/constants';
import type { KlineRequest, MultiKlineRequest } from '../shared/kline';
import { IPC_CHANNELS, type PreloadApi } from '../shared/ipc';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
  PluginCommitImportOptions,
  PluginManagerSnapshot,
  ReplayPluginUpdatePatch,
} from '../shared/pluginTypes';
import type {
  AlertDirection,
  AlertDispatchPayload,
  CustomHttpProviderConfig,
  CustomProviderTestInput,
  DesktopShellState,
  HudMode,
  MarketDashboardState,
  MonitorConfig,
  OpenDetailOptions,
  ReplayMonitorParams,
  ReplaySessionState,
  UiZoomToastPayload,
  UpdateState,
  WatchlistAddInput,
  WatchlistUpdateInput,
} from '../shared/types';

const api: PreloadApi = {
  getBootstrapState: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_BOOTSTRAP_STATE),
  getUninstallCleanupPreview: () =>
    ipcRenderer.invoke(IPC_CHANNELS.APP_GET_UNINSTALL_CLEANUP_PREVIEW),
  executeUninstallCleanup: () => ipcRenderer.invoke(IPC_CHANNELS.APP_EXECUTE_UNINSTALL_CLEANUP),
  getSecretStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SECRET_GET_STATUS),
  saveSecretApiKey: (apiKey: string) => ipcRenderer.invoke(IPC_CHANNELS.SECRET_SAVE_KEY, apiKey),
  clearSecretApiKey: () => ipcRenderer.invoke(IPC_CHANNELS.SECRET_CLEAR_KEY),
  testHithinkConnection: () => ipcRenderer.invoke(IPC_CHANNELS.SECRET_TEST_CONNECTION),
  getCustomProviderConfig: () => ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_GET_CONFIG),
  saveCustomProviderConfig: (patch: Partial<CustomHttpProviderConfig>) =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_SAVE_CONFIG, patch),
  getCustomProviderTokenStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_GET_TOKEN_STATUS),
  saveCustomProviderToken: (token: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_SAVE_TOKEN, token),
  clearCustomProviderToken: () => ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_CLEAR_TOKEN),
  testCustomProviderConnection: (input?: CustomProviderTestInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.CUSTOM_PROVIDER_TEST_CONNECTION, input),
  getDatabaseRetentionStats: () => ipcRenderer.invoke(IPC_CHANNELS.DB_GET_RETENTION_STATS),

  getMarketState: () => ipcRenderer.invoke(IPC_CHANNELS.MARKET_GET_STATE),
  refreshMarketNow: () => ipcRenderer.invoke(IPC_CHANNELS.MARKET_REFRESH_NOW),
  getKline: (request: KlineRequest) => ipcRenderer.invoke(IPC_CHANNELS.KLINE_GET, request),
  getMultiKline: (request: MultiKlineRequest) => ipcRenderer.invoke(IPC_CHANNELS.KLINE_GET_MULTI, request),
  searchTickers: (keyword: string, limit?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.TICKER_SEARCH, keyword, limit),

  getMonitorConfig: () => ipcRenderer.invoke(IPC_CHANNELS.MONITOR_GET_CONFIG),
  updateMonitorConfig: (patch: Partial<MonitorConfig>) =>
    ipcRenderer.invoke(IPC_CHANNELS.MONITOR_UPDATE_CONFIG, patch),

  getWatchlist: () => ipcRenderer.invoke(IPC_CHANNELS.WATCHLIST_GET_ALL),
  addWatchlistItem: (input: WatchlistAddInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.WATCHLIST_ADD, input),
  removeWatchlistItem: (symbol: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.WATCHLIST_REMOVE, symbol),
  reorderWatchlist: (symbols: string[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.WATCHLIST_REORDER, symbols),
  updateWatchlistItem: (input: WatchlistUpdateInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.WATCHLIST_UPDATE, input),

  getShellState: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_GET_STATE),
  openDetail: (options?: OpenDetailOptions) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_DETAIL, options),
  hideDetail: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_HIDE_DETAIL),
  hideHud: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_HIDE_HUD),
  setHudOpacity: (opacity: number) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_OPACITY, opacity),
  setAlwaysOnTop: (alwaysOnTop: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_ALWAYS_ON_TOP, alwaysOnTop),
  setMuted: (muted: boolean) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_MUTED, muted),
  setBossKey: (accelerator: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_BOSS_KEY, accelerator),
  setAutoLaunch: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_AUTO_LAUNCH, enabled),
  setHudMode: (mode: HudMode) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_HUD_MODE, mode),
  setUiZoomFactor: (zoomFactor: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_UI_ZOOM_FACTOR, zoomFactor),
  setDetailModalOpen: (open: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHELL_SET_DETAIL_MODAL_OPEN, open),
  retryTray: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_RETRY_TRAY),
  quitApp: () => ipcRenderer.invoke(IPC_CHANNELS.SHELL_QUIT_APP),

  getRecentAlerts: (tradeDate?: string, limit?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.ALERT_GET_RECENT, tradeDate, limit),
  markAlertRead: (id: number) => ipcRenderer.invoke(IPC_CHANNELS.ALERT_MARK_READ, id),
  markAllAlertsRead: (tradeDate?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.ALERT_MARK_ALL_READ, tradeDate),
  simulateAlert: (direction: AlertDirection, symbol?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.ALERT_SIMULATE, direction, symbol),

  getReplayAvailableDates: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_GET_DATES),
  getReplayState: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_GET_STATE),
  loadReplayDate: (tradeDate?: string | null) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAY_LOAD_DATE, tradeDate),
  playReplay: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_PLAY),
  pauseReplay: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_PAUSE),
  restartReplay: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_RESTART),
  seekReplay: (stepIndex: number) => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_SEEK, stepIndex),
  stepReplay: (delta: number) => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_STEP, delta),
  setReplaySpeed: (speed: ReplaySpeedMultiplier) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAY_SET_SPEED, speed),
  updateReplayParams: (patch: Partial<ReplayMonitorParams>) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAY_UPDATE_PARAMS, patch),
  resetReplayParams: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_RESET_PARAMS),
  updateReplayPlugins: (patch: ReplayPluginUpdatePatch) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAY_UPDATE_PLUGINS, patch),
  applyReplayParamsToLive: () => ipcRenderer.invoke(IPC_CHANNELS.REPLAY_APPLY_PARAMS_TO_LIVE),

  getUpdateState: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATE),
  checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK_NOW),
  setAutoCheckUpdate: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SET_AUTO_CHECK, enabled),
  startUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_START_DOWNLOAD),
  pauseUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_PAUSE_DOWNLOAD),
  cancelUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CANCEL_DOWNLOAD),
  applyUpdateInstall: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_APPLY_INSTALL),
  openUpdateDownloadFolder: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_OPEN_DOWNLOAD_FOLDER),
  openExternalUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_OPEN_EXTERNAL_URL, url),
  dismissLastUpdateError: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DISMISS_LAST_ERROR),
  getPluginsSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_ALL),
  pickAndPreviewPlugin: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_PICK_AND_PREVIEW),
  commitImportPlugin: (previewToken: string, options?: PluginCommitImportOptions) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_COMMIT_IMPORT, previewToken, options),
  setPluginEnabled: (pluginId: string, enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SET_ENABLED, pluginId, enabled),
  setPluginReplayEnabled: (pluginId: string, replayEnabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SET_REPLAY_ENABLED, pluginId, replayEnabled),
  savePluginConfig: (pluginId: string, config: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SAVE_CONFIG, pluginId, config),
  savePluginSecret: (pluginId: string, fieldKey: string, plainValue: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_SAVE_SECRET, pluginId, fieldKey, plainValue),
  clearPluginSecret: (pluginId: string, fieldKey: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_CLEAR_SECRET, pluginId, fieldKey),
  reloadPlugin: (pluginId: string) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_RELOAD, pluginId),
  restartPluginWorker: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_RESTART_WORKER),
  uninstallPlugin: (pluginId: string, removeDataDir?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_UNINSTALL, pluginId, removeDataDir),
  getPluginLogs: (pluginId: string) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_LOGS, pluginId),
  openPluginsDir: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_OPEN_DIR),
  getLivePluginOverlays: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_LIVE_OVERLAYS),
  getLivePluginBadges: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_LIVE_BADGES),

  onMarketStateUpdated: (listener: (state: MarketDashboardState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: MarketDashboardState) => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.MARKET_STATE_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.MARKET_STATE_UPDATED, handler);
    };
  },

  onAlertTriggered: (listener: (event: AlertDispatchPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, alertEvent: AlertDispatchPayload) => {
      listener(alertEvent);
    };
    ipcRenderer.on(IPC_CHANNELS.ALERT_TRIGGERED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.ALERT_TRIGGERED, handler);
    };
  },

  onShellStateUpdated: (listener: (state: DesktopShellState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopShellState) => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.SHELL_STATE_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SHELL_STATE_UPDATED, handler);
    };
  },

  onUiZoomToast: (listener: (payload: UiZoomToastPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: UiZoomToastPayload) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.SHELL_UI_ZOOM_TOAST, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SHELL_UI_ZOOM_TOAST, handler);
    };
  },

  onMonitorConfigUpdated: (listener: (config: MonitorConfig) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, config: MonitorConfig) => {
      listener(config);
    };
    ipcRenderer.on(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, handler);
    };
  },

  onReplayStateUpdated: (listener: (state: ReplaySessionState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: ReplaySessionState) => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.REPLAY_STATE_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.REPLAY_STATE_UPDATED, handler);
    };
  },

  onUpdateStateUpdated: (listener: (state: UpdateState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.UPDATE_STATE_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATE_UPDATED, handler);
    };
  },

  onPluginStateUpdated: (listener: (snapshot: PluginManagerSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: PluginManagerSnapshot) => {
      listener(snapshot);
    };
    ipcRenderer.on(IPC_CHANNELS.PLUGIN_STATE_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_STATE_UPDATED, handler);
    };
  },

  onPluginOverlaysUpdated: (listener: (payload: LivePluginOverlaysPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LivePluginOverlaysPayload) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, handler);
    };
  },

  onPluginBadgesUpdated: (listener: (payload: LivePluginBadgesPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LivePluginBadgesPayload) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, handler);
    };
  },
};

contextBridge.exposeInMainWorld('api', api);
