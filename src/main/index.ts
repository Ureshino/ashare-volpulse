import path from 'node:path';
import { recordFusion } from './storage/fusionManual';
import { app, ipcMain, safeStorage } from 'electron';
import { getMarketPhase, getPrevTradingDate, getShanghaiParts } from '../core/tradingClock';
import {
  APP_USER_MODEL_ID,
  DATABASE_FILENAME,
  DEFAULT_RETENTION_TRADING_DAYS,
  ENCRYPTED_KEY_FILENAME,
  MARKET_TOTAL_SYMBOL,
} from '../shared/constants';
import { IPC_CHANNELS } from '../shared/ipc';
import { isValidMinutePeriod } from '../shared/kline';
import type { KlineRequest, KlineResponse, MultiKlineRequest, MultiKlineResponse } from '../shared/kline';
import type {
  AlertDirection,
  AlertEventInput,
  BootstrapState,
  DesktopShellSettings,
  DesktopShellState,
  HudMode,
  MarketDashboardState,
  MonitorConfig,
  OpenDetailOptions,
  ProviderHealthStatus,
  WatchlistAddInput,
  WatchlistUpdateInput,
} from '../shared/types';
import { AlertDispatcher } from './alerts';
import {
  EastmoneyProvider,
  HithinkProvider,
  KlineCacheService,
  KlineProvider,
  SinaProvider,
  TencentProvider,
} from './providers';
import type { KlineCacheClockContext } from './providers';
import { DayReplayEngine, parseReplayArgs, type ReplayCliOptions } from './replay';
import { PollingScheduler } from './scheduler';
import { AppDatabase } from './storage/database';
import { KlineCacheStore, KLINE_CACHE_DIRNAME } from './storage/klineCacheStore';
import { migrateLegacyUserDataDir } from './storage/legacyDataMigration';
import { MonitorSettingsStore } from './storage/monitorSettingsStore';
import { SecretStore } from './storage/secretStore';
import { WatchlistService } from './storage/watchlistService';
import { BossKeyManager, TrayManager } from './tray';
import {
  ShellSettingsStore,
  WindowManager,
  resolvePreloadPath,
  resolveRendererHtmlPath,
} from './windows';
import { resolveAutoLaunchSettings } from './windows/autoLaunch';

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
// 允许无用户点击手势前在常驻 HUD 播放 Web Audio 告警提示音
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const isDevMode = !app.isPackaged;
const singleInstanceLock = app.requestSingleInstanceLock();

let database: AppDatabase | null = null;
let secretStore: SecretStore | null = null;
let settingsStore: ShellSettingsStore | null = null;
let monitorSettingsStore: MonitorSettingsStore | null = null;
let watchlistService: WatchlistService | null = null;
let hithinkProvider: HithinkProvider | null = null;
let shellSettings: DesktopShellSettings | null = null;
let windowManager: WindowManager | null = null;
let trayManager: TrayManager | null = null;
let bossKeyManager: BossKeyManager | null = null;
let alertDispatcher: AlertDispatcher | null = null;
let scheduler: PollingScheduler | null = null;
let klineProvider: KlineProvider | null = null;
let klineCacheService: KlineCacheService | null = null;
let replayEngine: DayReplayEngine | null = null;
let replayCliOptions: ReplayCliOptions | null = null;

let replayCliParseError: string | null = null;

if (isDevMode) {
  try {
    replayCliOptions = parseReplayArgs(process.argv);
  } catch (err: unknown) {
    replayCliParseError = err instanceof Error ? err.message : String(err);
    console.error('[main] Invalid --replay argument:', replayCliParseError);
  }
}

function buildShellState(): DesktopShellState {
  if (!shellSettings || !windowManager || !bossKeyManager) {
    throw new Error('Desktop shell services are not initialized.');
  }
  return {
    settings: { ...shellSettings },
    bossKeyStatus: bossKeyManager.getStatus(),
    trayStatus: trayManager?.getStatus() ?? {
      state: 'ready',
      available: true,
      attempts: 0,
      message: null,
    },
    hudVisible: windowManager.isHudVisible(),
    detailVisible: windowManager.isDetailVisible(),
    activeDetailSymbol: windowManager.getActiveDetailSymbol(),
    activeDetailTab: windowManager.getActiveDetailTab(),
    detailFocusSeq: windowManager.getDetailFocusSeq(),
    isDev: isDevMode,
  };
}

function syncShellState(): DesktopShellState {
  const state = buildShellState();
  trayManager?.updateShellState(state);
  windowManager?.broadcast(IPC_CHANNELS.SHELL_STATE_UPDATED, state);
  return state;
}

function broadcastMarketState(state: MarketDashboardState): void {
  trayManager?.updateMarketState(state);
  windowManager?.broadcast(IPC_CHANNELS.MARKET_STATE_UPDATED, state);
}

function handleAlertTriggered(event: AlertEventInput): void {
  if (event.eventType === 'FUSION_BUY' || event.eventType === 'FUSION_SELL') database?.insertFusionTrade(event);
  const dispatched = alertDispatcher?.dispatch(event);
  if (dispatched && (event.eventType === 'FUSION_BUY' || event.eventType === 'FUSION_SELL')) {
    const action = event.eventType === 'FUSION_BUY' ? '买入候选' : '卖出候选';
    alertDispatcher?.notifyResearch(`Fusion ${action} · ${event.name}`, event.fusionMeta?.ruleSummary ?? event.message, event.symbol);
  }
}

function applyAutoLaunchSetting(enabled: boolean): boolean {
  const loginItemOptions = resolveAutoLaunchSettings({
    platform: process.platform,
    isPackaged: app.isPackaged,
    enabled,
    execPath: process.execPath,
    argv: process.argv,
    cwd: process.cwd(),
    portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
  });
  if (!loginItemOptions) {
    return false;
  }
  try {
    app.setLoginItemSettings(loginItemOptions);
    return true;
  } catch (err: unknown) {
    console.warn(
      '[main] setLoginItemSettings failed:',
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

function applyMonitorConfigToScheduler(config: MonitorConfig): void {
  if (replayEngine) {
    replayEngine.updateEnabledCoreIndices(config.enabledCoreIndices);
    replayEngine.updateEnabledOptionalIndices(config.enabledOptionalIndices);
    replayEngine.updateEnergyConfig({
      expandThresholdPct: config.expandThresholdPct,
      shrinkThresholdPct: config.shrinkThresholdPct,
      slopeWindow: config.slopeWindow,
    });
    replayEngine.updateAlertConfig({
      enabled: config.alertsEnabled,
      surgeSlopeThreshold: config.surgeSlopeThreshold,
      surgeMultipleThreshold: config.surgeMultipleThreshold,
      shrinkSlopeThreshold: config.shrinkSlopeThreshold,
      shrinkMultipleThreshold: config.shrinkMultipleThreshold,
      matchMode: config.matchMode,
      cooldownMinutes: config.cooldownMinutes,
      slopeWindow: config.slopeWindow,
    });
  }
  if (!scheduler) return;
  scheduler.updateEnabledCoreIndices(config.enabledCoreIndices);
  scheduler.updateEnabledOptionalIndices(config.enabledOptionalIndices);
  scheduler.updatePollingInterval(config.pollingIntervalSec);
  scheduler.updateEnergyConfig({
    expandThresholdPct: config.expandThresholdPct,
    shrinkThresholdPct: config.shrinkThresholdPct,
    slopeWindow: config.slopeWindow,
  });
  scheduler.updateAlertConfig({
    enabled: config.alertsEnabled,
    surgeSlopeThreshold: config.surgeSlopeThreshold,
    surgeMultipleThreshold: config.surgeMultipleThreshold,
    shrinkSlopeThreshold: config.shrinkSlopeThreshold,
    shrinkMultipleThreshold: config.shrinkMultipleThreshold,
    matchMode: config.matchMode,
    cooldownMinutes: config.cooldownMinutes,
    slopeWindow: config.slopeWindow,
  });
}

function sanitizeErrorText(text: string | null): string | null {
  if (!text) return null;
  const activeKey = secretStore?.getApiKey();
  if (activeKey && text.includes(activeKey)) {
    return text.split(activeKey).join('***');
  }
  return text;
}

function updateAlwaysOnTop(alwaysOnTop: boolean): DesktopShellState {
  if (!settingsStore || !shellSettings || !windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = settingsStore.setAlwaysOnTop(alwaysOnTop);
  shellSettings = { ...shellSettings, alwaysOnTop: normalized };
  windowManager.applyAlwaysOnTop(normalized);
  return syncShellState();
}

function updateMuted(muted: boolean): DesktopShellState {
  if (!settingsStore || !shellSettings) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = settingsStore.setMuted(muted);
  shellSettings = { ...shellSettings, muted: normalized };
  return syncShellState();
}

function updateHudOpacity(opacity: number): DesktopShellState {
  if (!settingsStore || !shellSettings || !windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const clamped = settingsStore.setHudOpacity(opacity);
  shellSettings = { ...shellSettings, hudOpacity: clamped };
  windowManager.applyOpacity(clamped);
  return syncShellState();
}

function updateAutoLaunch(enabled: boolean): DesktopShellState {
  if (!settingsStore || !shellSettings) {
    throw new Error('Desktop shell is not ready.');
  }
  const applied = applyAutoLaunchSetting(Boolean(enabled));
  if (applied) {
    const normalized = settingsStore.setAutoLaunch(enabled);
    shellSettings = { ...shellSettings, autoLaunch: normalized };
  }
  return syncShellState();
}

function updateHudMode(mode: HudMode): DesktopShellState {
  if (!settingsStore || !shellSettings || !windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = settingsStore.setHudMode(mode);
  shellSettings = { ...shellSettings, hudMode: normalized };
  windowManager.applyHudMode(normalized);
  return syncShellState();
}

function requestQuit(): void {
  windowManager?.prepareForQuit();
  app.quit();
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.APP_GET_BOOTSTRAP_STATE, (): BootstrapState => {
    if (!database || !secretStore) {
      throw new Error('Core storage services are not initialized.');
    }
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      dbReady: true,
      retention: database.getRetentionStats(),
      secretStatus: secretStore.getStatus(),
    };
  });

  ipcMain.handle(IPC_CHANNELS.DB_GET_RETENTION_STATS, () => {
    if (!database) {
      throw new Error('Database is not initialized.');
    }
    return database.getRetentionStats();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_GET_STATUS, () => {
    if (!secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    return secretStore.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_SAVE_KEY, (_event, apiKey: string) => {
    if (!secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    secretStore.setStoredApiKey(apiKey);
    // 凭据更新后即时重拉权威交易日历并刷新状态，无需重启解除日历降级
    void scheduler?.refreshCalendarNow().catch(() => {});
    return secretStore.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_CLEAR_KEY, () => {
    if (!secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    secretStore.clearStoredApiKey();
    return secretStore.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_TEST_CONNECTION, async (): Promise<ProviderHealthStatus> => {
    if (!hithinkProvider) {
      return {
        provider: 'hithink',
        ok: false,
        latencyMs: 0,
        error: 'HithinkProvider is not initialized.',
      };
    }
    const result = await hithinkProvider.healthCheck();
    return {
      ...result,
      error: sanitizeErrorText(result.error),
    };
  });

  ipcMain.handle(IPC_CHANNELS.MARKET_GET_STATE, () => {
    if (replayEngine) return replayEngine.getLatestState();
    return scheduler?.getLatestState() ?? null;
  });

  ipcMain.handle(IPC_CHANNELS.MARKET_REFRESH_NOW, async () => {
    // 回放模式下禁止发起实时轮询，改为从头重播当前回放交易日
    if (replayEngine) {
      replayEngine.start();
      return replayEngine.getLatestState();
    }
    if (!scheduler) return null;
    return scheduler.refreshNow({ forceReconcile: true });
  });

  ipcMain.handle(
    IPC_CHANNELS.TICKER_SEARCH,
    async (_event, keyword: string, limit?: number) => {
      if (!scheduler) return [];
      return scheduler.searchTickers(keyword, limit);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.KLINE_GET,
    async (_event, request: KlineRequest): Promise<KlineResponse> => {
      if (!klineCacheService) {
        throw new Error('KlineCacheService is not initialized.');
      }
      const symbol = typeof request?.symbol === 'string' ? request.symbol.trim() : '';
      const period = request?.period;
      if (!symbol) {
        throw new Error('Kline request requires a symbol.');
      }
      const forceRefresh = request?.forceRefresh === true;
      if (period === 'day') {
        return klineCacheService.fetchDaily(symbol, { forceRefresh });
      }
      if (!isValidMinutePeriod(period)) {
        throw new Error(`Unsupported kline period: ${String(period)}`);
      }
      return klineCacheService.fetchMinute(symbol, period, { forceRefresh });
    }
  );

  ipcMain.handle(IPC_CHANNELS.KLINE_GET_MULTI, async (_event, request: MultiKlineRequest): Promise<MultiKlineResponse> => {
    if (!klineCacheService) throw new Error('KlineCacheService is not initialized.');
    const symbol = typeof request?.symbol === 'string' ? request.symbol.trim() : '';
    if (!symbol) throw new Error('Kline request requires a symbol.');
    const allowed = new Set(['day', 'm5', 'm15', 'm30', 'm60', 'm120'] as const);
    const periods = [...new Set((Array.isArray(request?.periods) ? request.periods : ['day', 'm5', 'm15', 'm30', 'm60']) .filter((p): p is KlineRequest['period'] => allowed.has(p as never)))];
    const results = await Promise.all(periods.map(async (period) => [period, period === 'day'
      ? await klineCacheService!.fetchDaily(symbol, { forceRefresh: request?.forceRefresh === true })
      : await klineCacheService!.fetchMinute(symbol, period, { forceRefresh: request?.forceRefresh === true })] as const));
    return Object.fromEntries(results);
  });

  ipcMain.handle(IPC_CHANNELS.STRATEGY_GET_ETF_T_SIGNALS, () => replayEngine?.getEtfTSignals() ?? []);
  ipcMain.handle(IPC_CHANNELS.STRATEGY_GET_ETF_T_SUMMARY, () => replayEngine?.getEtfTSummary() ?? { tradeCount: 0, totalReturn: 0, winRate: null, maxDrawdown: 0, averageReturn: null });
  ipcMain.handle(IPC_CHANNELS.FUSION_GET_CONFIG, () => monitorSettingsStore?.load().fusionStrategy);
  ipcMain.handle(IPC_CHANNELS.FUSION_UPDATE_CONFIG, (_event, patch: Record<string, unknown>) => {
    if (!monitorSettingsStore) throw new Error('MonitorSettingsStore is not initialized.');
    const current = monitorSettingsStore.load();
    const next = monitorSettingsStore.update({ fusionStrategy: { ...(current.fusionStrategy ?? {}), ...patch } } as never);
    windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);
    return next.fusionStrategy;
  });
  ipcMain.handle(IPC_CHANNELS.FUSION_GET_POSITIONS, () => database?.getFusionPositions() ?? []);
  ipcMain.handle(IPC_CHANNELS.FUSION_GET_TRADES, () => database?.getFusionTrades() ?? []);
  ipcMain.handle(IPC_CHANNELS.FUSION_DELETE_TRADE, (_event, id: number) => { if (!database || !Number.isInteger(id)) throw new Error('无效的做T记录'); database.deleteFusionTrade(id); });
  ipcMain.handle(IPC_CHANNELS.FUSION_DELETE_SYMBOL_TRADES, (_event, symbol: string) => { if (!database || typeof symbol !== 'string') throw new Error('无效的标的'); database.deleteFusionSymbolTrades(symbol); });
  ipcMain.handle(IPC_CHANNELS.FUSION_DELETE_POSITION, (_event, symbol: string) => { if (!database || typeof symbol !== 'string') throw new Error('无效的标的'); database.deleteFusionPosition(symbol); });
  ipcMain.handle(IPC_CHANNELS.FUSION_MANUAL, (_event, action: import('../shared/types').FusionManualAction) => {
    if (!database || replayEngine) throw new Error('当前无法修改研究持仓，回放期间仅可查看');
    return recordFusion(database, action);
  });

  ipcMain.handle(IPC_CHANNELS.MONITOR_GET_CONFIG, (): MonitorConfig => {
    if (!monitorSettingsStore) {
      throw new Error('MonitorSettingsStore is not initialized.');
    }
    return monitorSettingsStore.load();
  });

  ipcMain.handle(
    IPC_CHANNELS.MONITOR_UPDATE_CONFIG,
    async (_event, patch: Partial<MonitorConfig>): Promise<MonitorConfig> => {
      if (!monitorSettingsStore) {
        throw new Error('MonitorSettingsStore is not initialized.');
      }
      const next = monitorSettingsStore.update(patch);
      applyMonitorConfigToScheduler(next);
      windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);
      // 触发即时重算与广播，使阈值/斜率窗口/刷新周期改动无需重启即刻生效
      void scheduler?.refreshNow().catch(() => {});
      return next;
    }
  );

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_GET_ALL, () => {
    if (!watchlistService) return [];
    return watchlistService.list();
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_ADD, (_event, input: WatchlistAddInput) => {
    if (!watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = watchlistService.add(input);
    void scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REMOVE, (_event, symbol: string) => {
    if (!watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = watchlistService.remove(symbol);
    void scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REORDER, (_event, symbols: string[]) => {
    if (!watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = watchlistService.reorder(symbols);
    void scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_UPDATE, (_event, input: WatchlistUpdateInput) => {
    if (!watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = watchlistService.update(input);
    void scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_GET_STATE, (): DesktopShellState => {
    return buildShellState();
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_OPEN_DETAIL,
    (_event, options?: OpenDetailOptions): DesktopShellState => {
      windowManager?.openDetail(options);
      return buildShellState();
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_DETAIL, (): DesktopShellState => {
    windowManager?.hideDetail();
    return buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_HUD, (): DesktopShellState => {
    windowManager?.hideHud();
    return buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_OPACITY, (_event, opacity: number): DesktopShellState => {
    return updateHudOpacity(opacity);
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_ALWAYS_ON_TOP,
    (_event, alwaysOnTop: boolean): DesktopShellState => {
      return updateAlwaysOnTop(alwaysOnTop);
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_MUTED, (_event, muted: boolean): DesktopShellState => {
    return updateMuted(muted);
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_BOSS_KEY, (_event, accelerator: string) => {
    if (!bossKeyManager || !settingsStore || !shellSettings) {
      throw new Error('BossKeyManager is not initialized.');
    }
    const result = bossKeyManager.rebind(accelerator);
    if (result.success && result.committedAccelerator) {
      const saved = settingsStore.setBossKey(result.committedAccelerator);
      shellSettings = { ...shellSettings, bossKey: saved };
    }
    syncShellState();
    return result.status;
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_AUTO_LAUNCH,
    (_event, enabled: boolean): DesktopShellState => {
      return updateAutoLaunch(enabled);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_HUD_MODE,
    (_event, mode: HudMode): DesktopShellState => {
      return updateHudMode(mode);
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_DETAIL_MODAL_OPEN, (_event, open: boolean): void => {
    windowManager?.setDetailEscapeSuppressed(Boolean(open));
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_RETRY_TRAY, (): DesktopShellState => {
    trayManager?.retry();
    return syncShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_QUIT_APP, (): void => {
    requestQuit();
  });

  ipcMain.handle(
    IPC_CHANNELS.ALERT_GET_RECENT,
    (_event, tradeDate?: string, limit?: number) => {
      if (replayEngine) {
        return replayEngine.getReplayAlerts();
      }
      if (!database) return [];
      const safeLimit =
        typeof limit === 'number' && Number.isFinite(limit)
          ? Math.max(1, Math.min(500, Math.round(limit)))
          : 100;
      return database.getAlertEvents(tradeDate, safeLimit);
    }
  );

  ipcMain.handle(IPC_CHANNELS.ALERT_MARK_READ, (_event, id: number): boolean => {
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      return false;
    }
    if (replayEngine) {
      return replayEngine.markReplayAlertRead(id);
    }
    if (!database) return false;
    return database.markAlertEventRead(id);
  });

  ipcMain.handle(IPC_CHANNELS.ALERT_MARK_ALL_READ, (_event, tradeDate?: string): number => {
    const normalizedDate = typeof tradeDate === 'string' && tradeDate.trim() ? tradeDate.trim() : undefined;
    if (replayEngine) {
      return replayEngine.markAllReplayAlertsRead(normalizedDate);
    }
    if (!database) return 0;
    return database.markAllAlertEventsRead(normalizedDate);
  });

  ipcMain.handle(
    IPC_CHANNELS.ALERT_SIMULATE,
    (_event, direction: AlertDirection, symbol?: string) => {
      if (replayEngine) {
        throw new Error('回放模式下禁止触发模拟实盘告警，防止写入 alert_events 或弹出系统通知。');
      }
      if (!alertDispatcher) {
        throw new Error('AlertDispatcher is not initialized.');
      }
      if (direction !== 'SURGE' && direction !== 'SHRINK' && direction !== 'PULLBACK') {
        throw new Error(`Invalid alert direction: ${String(direction)}`);
      }
      const targetSymbol = symbol?.trim() || MARKET_TOTAL_SYMBOL;
      const watchlistName = database
        ?.getWatchlist()
        .find((item) => item.symbol.toUpperCase() === targetSymbol.toUpperCase())?.name;
      return alertDispatcher.dispatchSimulated(direction, {
        symbol: targetSymbol,
        name: watchlistName,
      });
    }
  );
}

/**
 * 供 K 线缓存判断「当前数据应该到哪一天」的时钟上下文。
 *
 * 每次请求现算：跨午休、跨收盘后 phase 会变，缓存 TTL 与应有日期都跟着变，
 * 固定一次会在阶段切换后给出错误判断。
 *
 * 交易日历读自本地 trading_days 表。**表为空时必须退化处理**：日历为空时
 * getMarketPhase 会把任何一天都判成 CLOSED_DAY，而 CLOSED_DAY 的缓存有效期为无穷 ——
 * 那会让盘中取到的分钟K 被永久当成新鲜数据，图表直接冻住。因此日历缺失时按
 * 「今天开市」处理，只信时间窗：盘中正常走增量，非交易时段缓存照样能命中
 * （此时最后一根日期会自然对不上，回源一次即可，绝不会拿旧数据当实时数据）。
 */
function buildKlineClockContext(): KlineCacheClockContext {
  const nowMs = Date.now();
  const parts = getShanghaiParts(nowMs);
  const openDays = database ? database.getTradingDays(true).map((row) => row.date) : [];
  const calendarDays = openDays.length > 0 ? openDays : [parts.dateStr];
  const phase = getMarketPhase(nowMs, calendarDays);
  return {
    nowMs,
    phase,
    todayStr: parts.dateStr,
    prevTradingDate: getPrevTradingDate(parts.dateStr, calendarDays),
  };
}

/** 是否自选股（缓存只服务自选股，避免随手搜索的标的把缓存目录撑大） */
function isWatchlistSymbol(symbol: string): boolean {
  if (!watchlistService) return false;
  const target = symbol.trim().toUpperCase();
  return watchlistService
    .list()
    .some((item) => item.symbol.trim().toUpperCase() === target);
}

function initServices(): void {
  const userDataDir = app.getPath('userData');
  try {
    migrateLegacyUserDataDir(userDataDir);
  } catch (err: unknown) {
    console.warn(
      '[main] Legacy userData migration skipped:',
      err instanceof Error ? err.message : String(err)
    );
  }
  const dbPath = path.join(userDataDir, DATABASE_FILENAME);
  const encryptedKeyPath = path.join(userDataDir, ENCRYPTED_KEY_FILENAME);

  database = new AppDatabase(dbPath);
  if (!replayCliOptions) {
    const todayShanghai = getShanghaiParts(Date.now()).dateStr;
    database.pruneOlderThanTradingDays(DEFAULT_RETENTION_TRADING_DAYS, todayShanghai);
  }

  secretStore = new SecretStore({
    encryptedFilePath: encryptedKeyPath,
    safeStorage,
  });

  settingsStore = new ShellSettingsStore(database);
  shellSettings = settingsStore.load();

  monitorSettingsStore = new MonitorSettingsStore(database);
  const initialMonitorConfig = monitorSettingsStore.load();

  watchlistService = new WatchlistService(database);
  // 分时页 K 线取数：日K 走东财 kline(fqt=1)，分钟K 走腾讯 mkline，与主看板轮询完全解耦
  klineProvider = new KlineProvider();

  // 自选股 K 线本地缓存：文件存放于 userData/kline-cache，按「代码_周期.json」一份。
  // 目的不是省掉刷新，而是省掉 500/800 根整车重取（见 core/klineCachePolicy）。
  const klineCacheStore = new KlineCacheStore({
    dir: path.join(userDataDir, KLINE_CACHE_DIRNAME),
  });
  klineCacheService = new KlineCacheService({
    provider: klineProvider,
    store: klineCacheStore,
    resolveClockContext: () => buildKlineClockContext(),
    // 只缓存自选股：临时搜索出来的非自选股不落盘，避免缓存目录被随意点击撑大
    isCacheable: (symbol) => isWatchlistSymbol(symbol),
  });
  try {
    const removed = klineCacheStore.pruneStale(Date.now());
    if (removed > 0) {
      console.info(`[kline-cache] 清理 ${removed} 个过期缓存文件`);
    }
  } catch (err: unknown) {
    console.warn(
      '[kline-cache] 过期缓存清理跳过：',
      err instanceof Error ? err.message : String(err)
    );
  }

  windowManager = new WindowManager({
    preloadPath: resolvePreloadPath(__dirname),
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
    initialSettings: shellSettings,
    onHudPositionCommitted: (pos) => {
      if (!settingsStore || !shellSettings) return;
      const saved = settingsStore.setHudPosition(pos);
      shellSettings = { ...shellSettings, hudPosition: saved };
      syncShellState();
    },
    onHudSizeCommitted: (size) => {
      if (!settingsStore || !shellSettings) return;
      const saved = settingsStore.setHudSize(size);
      shellSettings = { ...shellSettings, hudSize: saved };
      syncShellState();
    },
    onStateChanged: () => {
      if (shellSettings && windowManager && bossKeyManager) {
        syncShellState();
      }
    },
    onWindowReady: (win) => {
      if (win.isDestroyed()) return;
      if (shellSettings && windowManager && bossKeyManager) {
        win.webContents.send(IPC_CHANNELS.SHELL_STATE_UPDATED, buildShellState());
      }
      const latestMarket = replayEngine?.getLatestState() ?? scheduler?.getLatestState();
      if (latestMarket) {
        win.webContents.send(IPC_CHANNELS.MARKET_STATE_UPDATED, latestMarket);
      }
    },
  });

  alertDispatcher = new AlertDispatcher({
    database,
    isMuted: () => Boolean(shellSettings?.muted),
    broadcastAlert: (payload) => {
      windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
    },
    onNotificationClick: (symbol) => {
      windowManager?.openDetail({ symbol, tab: 'alerts' });
    },
    allowSimulation: isDevMode,
  });

  bossKeyManager = new BossKeyManager({
    onTrigger: () => {
      windowManager?.toggleBossKeyVisibility();
    },
    onConflict: (status) => {
      alertDispatcher?.notifyBossKeyConflict(status);
    },
  });

  trayManager = new TrayManager({
    onToggleHud: () => windowManager?.toggleHud(),
    onToggleDetail: () => windowManager?.toggleDetail(),
    onToggleMinimalMode: (next) => {
      updateHudMode(next ? 'minimal' : 'standard');
    },
    onToggleAlwaysOnTop: (next) => {
      updateAlwaysOnTop(next);
    },
    onToggleMuted: (next) => {
      updateMuted(next);
    },
    onToggleAutoLaunch: (next) => {
      updateAutoLaunch(next);
    },
    onRefreshNow: () => {
      if (replayEngine) {
        replayEngine.start();
      } else {
        void scheduler?.refreshNow({ forceReconcile: true });
      }
    },
    onOpenSettings: () => {
      windowManager?.openDetail({ tab: 'settings' });
    },
    onSimulateAlert:
      isDevMode && !replayCliOptions
        ? (direction) => {
            alertDispatcher?.dispatchSimulated(direction);
          }
        : undefined,
    onQuit: requestQuit,
    onStatusChange: () => {
      if (shellSettings && windowManager && bossKeyManager) {
        windowManager.broadcast(IPC_CHANNELS.SHELL_STATE_UPDATED, buildShellState());
      }
    },
  });

  if (replayCliOptions) {
    replayEngine = new DayReplayEngine({
      database,
      tradeDate: replayCliOptions.tradeDate,
      stepIntervalMs: replayCliOptions.stepIntervalMs,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      energyConfig: {
        expandThresholdPct: initialMonitorConfig.expandThresholdPct,
        shrinkThresholdPct: initialMonitorConfig.shrinkThresholdPct,
        slopeWindow: initialMonitorConfig.slopeWindow,
      },
      alertConfig: {
        enabled: initialMonitorConfig.alertsEnabled,
        surgeSlopeThreshold: initialMonitorConfig.surgeSlopeThreshold,
        surgeMultipleThreshold: initialMonitorConfig.surgeMultipleThreshold,
        shrinkSlopeThreshold: initialMonitorConfig.shrinkSlopeThreshold,
        shrinkMultipleThreshold: initialMonitorConfig.shrinkMultipleThreshold,
        matchMode: initialMonitorConfig.matchMode,
        cooldownMinutes: initialMonitorConfig.cooldownMinutes,
        slopeWindow: initialMonitorConfig.slopeWindow,
      },
      onStateUpdate: broadcastMarketState,
      onReplayAlert: (payload) => {
        // 回放告警仅驱动界面呼吸高亮与事件流展示，不入实盘库、不弹系统通知
        windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
      },
      onStrategySignal: (signal) => {
        alertDispatcher?.notifyResearch(
          `${signal.direction === 'LONG_T' ? '正T' : '反T'}候选 · ${signal.symbol}`,
          signal.reasons.join(' · ') || '策略条件满足',
          signal.symbol
        );
      },
    });
  } else {
    const tencentProvider = new TencentProvider();
    const sinaProvider = new SinaProvider();
    const eastmoneyProvider = new EastmoneyProvider();
    hithinkProvider = new HithinkProvider({ secretStore });

    scheduler = new PollingScheduler({
      database,
      primarySnapshotProvider: tencentProvider,
      secondarySnapshotProvider: sinaProvider,
      hithinkProvider,
      primaryIntradayProvider: tencentProvider,
      secondaryIntradayProvider: eastmoneyProvider,
      configuredIntervalSec: initialMonitorConfig.pollingIntervalSec,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      energyConfig: {
        expandThresholdPct: initialMonitorConfig.expandThresholdPct,
        shrinkThresholdPct: initialMonitorConfig.shrinkThresholdPct,
        slopeWindow: initialMonitorConfig.slopeWindow,
      },
      alertConfig: {
        enabled: initialMonitorConfig.alertsEnabled,
        surgeSlopeThreshold: initialMonitorConfig.surgeSlopeThreshold,
        surgeMultipleThreshold: initialMonitorConfig.surgeMultipleThreshold,
        shrinkSlopeThreshold: initialMonitorConfig.shrinkSlopeThreshold,
        shrinkMultipleThreshold: initialMonitorConfig.shrinkMultipleThreshold,
        matchMode: initialMonitorConfig.matchMode,
        cooldownMinutes: initialMonitorConfig.cooldownMinutes,
        slopeWindow: initialMonitorConfig.slopeWindow,
      },
      onStateUpdate: broadcastMarketState,
      onAlertTriggered: handleAlertTriggered,
      klineProvider,
    });
  }
}

if (replayCliParseError) {
  // --replay 参数非法时快速失败退出，严禁静默降级为实盘实时轮询
  app.exit(1);
} else if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    windowManager?.showHud();
  });

  app
    .whenReady()
    .then(() => {
      // macOS 作为菜单栏 + 悬浮窗驻留工具运行，不占用 Dock 图标
      if (process.platform === 'darwin') {
        app.dock?.hide();
      }
      initServices();
      registerIpcHandlers();

      if (shellSettings) {
        bossKeyManager?.registerInitial(shellSettings.bossKey);
        if (shellSettings.autoLaunch) {
          applyAutoLaunchSetting(true);
        }
      }

      windowManager?.createHudWindow();
      trayManager?.init(
        buildShellState(),
        replayEngine?.getLatestState() ?? scheduler?.getLatestState() ?? null
      );

      if (replayEngine) {
        replayEngine.start();
      } else {
        void scheduler?.start().catch((err: unknown) => {
          console.error(
            '[main] PollingScheduler start failed:',
            err instanceof Error ? err.message : String(err)
          );
        });
      }

      app.on('activate', () => {
        windowManager?.showHud();
      });
    })
    .catch((err: unknown) => {
      console.error(
        '[main] Startup failed:',
        err instanceof Error ? err.message : String(err)
      );
      replayEngine?.stop();
      replayEngine = null;
      scheduler?.stop();
      scheduler = null;
      windowManager?.destroyAll();
      windowManager = null;
      database?.close();
      database = null;
      app.exit(1);
    });

  // 关闭窗口仅隐藏至托盘，不自动退出应用；只有托盘「退出」触发真正退出
  app.on('window-all-closed', () => {
    // 刻意保持驻留系统托盘
  });

  app.on('before-quit', () => {
    windowManager?.prepareForQuit();
  });

  app.on('will-quit', () => {
    bossKeyManager?.unregister();
    bossKeyManager = null;
    trayManager?.destroy();
    trayManager = null;
    replayEngine?.stop();
    replayEngine = null;
    scheduler?.stop();
    scheduler = null;
    hithinkProvider = null;
    windowManager?.destroyAll();
    windowManager = null;
    database?.close();
    database = null;
  });
}
