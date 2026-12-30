import path from 'node:path';
import { app, ipcMain, safeStorage, shell, utilityProcess } from 'electron';
import { getMarketPhase, getPrevTradingDate, getShanghaiParts } from '../core/tradingClock';
import {
  APP_USER_MODEL_ID,
  DATABASE_FILENAME,
  DEFAULT_RETENTION_TRADING_DAYS,
  ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME,
  ENCRYPTED_KEY_FILENAME,
  ENCRYPTED_PLUGIN_SECRETS_FILENAME,
} from '../shared/constants';
import { IPC_CHANNELS } from '../shared/ipc';
import { AlertDispatcher } from './alerts';
import { registerAllIpcHandlers } from './ipc';
import {
  PluginHost,
  createElectronUtilityProcessTransportFactory,
} from './plugins';
import {
  CustomHttpProvider,
  EastmoneyProvider,
  HithinkProvider,
  SinaProvider,
  TencentProvider,
  KlineProvider,
} from './providers';
import {
  DayReplayEngine,
  InteractiveReplayController,
  parseReplayArgs,
  type ReplayCliOptions,
} from './replay';
import { PollingScheduler } from './scheduler';
import {
  applyAutoLaunchSetting,
  applyMonitorConfigToScheduler,
  broadcastMarketState,
  buildShellState,
  createMainRuntimeContainer,
  createUninstallCleanupContext,
  disposeRuntimeServices,
  handleAlertTriggered,
  handleUiZoomShortcut,
  requestQuit,
  resolveDetailWindowIcon,
  sanitizeErrorText,
  setupApplicationMenu,
  syncShellState,
  updateAlwaysOnTop,
  updateAutoLaunch,
  updateHudMode,
  updateHudOpacity,
  updateMuted,
  updateUiZoomFactor,
} from './shellController';
import { CustomProviderSettingsStore } from './storage/customProviderSettingsStore';
import { CustomProviderTokenStore } from './storage/customProviderTokenStore';
import { KlineCacheStore, KLINE_CACHE_DIRNAME } from './storage/klineCacheStore';
import { KlineCacheService } from './providers/klineCacheService';
import { AppDatabase } from './storage/database';
import { migrateLegacyUserDataDir } from './storage/legacyDataMigration';
import { MonitorSettingsStore } from './storage/monitorSettingsStore';
import { PluginSecretStore } from './storage/pluginSecretStore';
import { SecretStore } from './storage/secretStore';
import { WatchlistService } from './storage/watchlistService';
import { BossKeyManager, TrayManager } from './tray';
import { UpdateService } from './updater';
import {
  ShellSettingsStore,
  WindowManager,
  resolvePreloadPath,
  resolveRendererHtmlPath,
} from './windows';

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
// 允许无用户点击手势前在常驻 HUD 播放 Web Audio 告警提示音
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const isDevMode = !app.isPackaged;
const singleInstanceLock = app.requestSingleInstanceLock();
const runtime = createMainRuntimeContainer(isDevMode);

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

async function initServices(): Promise<void> {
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

  const database = new AppDatabase(dbPath);
  runtime.database = database;
  if (!replayCliOptions) {
    const todayShanghai = getShanghaiParts(Date.now()).dateStr;
    database.pruneOlderThanTradingDays(DEFAULT_RETENTION_TRADING_DAYS, todayShanghai);
  }

  const secretStore = new SecretStore({
    encryptedFilePath: encryptedKeyPath,
    safeStorage,
  });
  await secretStore.initialize();
  runtime.secretStore = secretStore;

  const customProviderTokenStore = new CustomProviderTokenStore({
    encryptedFilePath: path.join(userDataDir, ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME),
    safeStorage,
  });
  await customProviderTokenStore.initialize();
  runtime.customProviderTokenStore = customProviderTokenStore;

  const pluginSecretStore = new PluginSecretStore({
    encryptedFilePath: path.join(userDataDir, ENCRYPTED_PLUGIN_SECRETS_FILENAME),
    safeStorage,
  });
  await pluginSecretStore.initialize();
  runtime.pluginSecretStore = pluginSecretStore;

  const pluginHost = new PluginHost({
    userDataDir,
    database,
    secretStore: pluginSecretStore,
    workerEntryPath: path.join(__dirname, 'pluginWorker.js'),
    transportFactory: createElectronUtilityProcessTransportFactory(utilityProcess),
    onStateChanged: (snapshot) => {
      runtime.windowManager?.sendToDetail(IPC_CHANNELS.PLUGIN_STATE_UPDATED, snapshot);
    },
  });
  await pluginHost.initialize(getShanghaiParts(Date.now()).dateStr);
  runtime.pluginHost = pluginHost;

  runtime.customProviderSettingsStore = new CustomProviderSettingsStore(database);
  const initialCustomProviderConfig = runtime.customProviderSettingsStore.load();

  runtime.settingsStore = new ShellSettingsStore(database);
  runtime.shellSettings = runtime.settingsStore.load();

  runtime.monitorSettingsStore = new MonitorSettingsStore(database);
  const initialMonitorConfig = runtime.monitorSettingsStore.load();

  runtime.watchlistService = new WatchlistService(database);
  runtime.klineProvider = new KlineProvider();
  const klineStore = new KlineCacheStore({ dir: path.join(userDataDir, KLINE_CACHE_DIRNAME) });
  runtime.klineCacheService = new KlineCacheService({
    provider: runtime.klineProvider,
    store: klineStore,
    resolveClockContext: () => {
      const nowMs = Date.now();
      const parts = getShanghaiParts(nowMs);
      const openDays = database.getTradingDays(true).map((row) => row.date);
      const days = openDays.length ? openDays : [parts.dateStr];
      return { nowMs, phase: getMarketPhase(nowMs, days), todayStr: parts.dateStr, prevTradingDate: getPrevTradingDate(parts.dateStr, days) };
    },
    isCacheable: (symbol) => runtime.watchlistService?.list().some((item) => item.symbol === symbol.trim().toUpperCase()) ?? false,
  });

  runtime.windowManager = new WindowManager({
    preloadPath: resolvePreloadPath(__dirname),
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
    initialSettings: runtime.shellSettings,
    detailWindowIcon: resolveDetailWindowIcon(__dirname),
    onHudPositionCommitted: (pos) => {
      if (!runtime.settingsStore || !runtime.shellSettings) return;
      const saved = runtime.settingsStore.setHudPosition(pos);
      runtime.shellSettings = { ...runtime.shellSettings, hudPosition: saved };
      syncShellState(runtime);
    },
    onHudSizeCommitted: (size) => {
      if (!runtime.settingsStore || !runtime.shellSettings) return;
      const saved = runtime.settingsStore.setHudSize(size, runtime.shellSettings.uiZoomFactor);
      runtime.shellSettings = { ...runtime.shellSettings, hudSize: saved };
      syncShellState(runtime);
    },
    onZoomShortcut: (action, view) => {
      handleUiZoomShortcut(runtime, action, view);
    },
    onStateChanged: () => {
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        syncShellState(runtime);
      }
    },
    onDetailHidden: () => {
      void runtime.interactiveReplayController?.pause().catch(() => {});
    },
    onWindowReady: (win) => {
      if (win.isDestroyed()) return;
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        win.webContents.send(IPC_CHANNELS.SHELL_STATE_UPDATED, buildShellState(runtime));
      }
      const latestMarket =
        runtime.replayEngine?.getLatestState() ?? runtime.scheduler?.getLatestState();
      if (latestMarket) {
        win.webContents.send(IPC_CHANNELS.MARKET_STATE_UPDATED, latestMarket);
      }
      if (runtime.updateService) {
        win.webContents.send(IPC_CHANNELS.UPDATE_STATE_UPDATED, runtime.updateService.getState());
      }
      const latestBadges =
        runtime.scheduler?.getLatestPluginBadges() ?? runtime.latestPluginBadges;
      if (latestBadges) {
        win.webContents.send(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, latestBadges);
      }
      // overlays 仅补发给详情浮层窗口，绝不发给 HUD
      const latestOverlays =
        runtime.scheduler?.getLatestPluginOverlays() ?? runtime.latestPluginOverlays;
      if (latestOverlays && runtime.windowManager?.isDetailWindow(win)) {
        win.webContents.send(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, latestOverlays);
      }
    },
  });

  runtime.alertDispatcher = new AlertDispatcher({
    database,
    isMuted: () => Boolean(runtime.shellSettings?.muted),
    broadcastAlert: (payload) => {
      runtime.windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
    },
    onDispatched: (payload) => {
      if (!runtime.pluginHost || payload.isReplay) return;
      runtime.pluginHost.notifyLiveAlert({
        id: payload.id,
        eventType: payload.eventType ?? 'VOLUME_SLOPE',
        symbol: payload.symbol,
        name: payload.name,
        tradeDate: payload.tradeDate,
        minuteIndex: payload.minuteIndex,
        direction: payload.direction,
        slope: payload.slope,
        windowMultiple: payload.windowMultiple,
        cumRatio: payload.cumRatio,
        ruleKey: payload.ruleKey ?? null,
        thresholdMeta: payload.thresholdMeta ?? null,
        pluginMeta: payload.pluginMeta ?? null,
        message: payload.message,
        createdAt: payload.createdAt,
        isSimulated: payload.isSimulated,
      });
    },
    onNotificationClick: (symbol) => {
      runtime.windowManager?.openDetail({ symbol, tab: 'alerts' });
    },
    allowSimulation: isDevMode,
  });

  runtime.bossKeyManager = new BossKeyManager({
    onTrigger: () => {
      runtime.windowManager?.toggleBossKeyVisibility();
    },
    onConflict: (status) => {
      runtime.alertDispatcher?.notifyBossKeyConflict(status);
    },
  });

  runtime.trayManager = new TrayManager({
    onToggleHud: () => runtime.windowManager?.toggleHud(),
    onToggleDetail: () => runtime.windowManager?.toggleDetail(),
    onToggleMinimalMode: (next) => {
      updateHudMode(runtime, next ? 'minimal' : 'standard');
    },
    onToggleAlwaysOnTop: (next) => {
      updateAlwaysOnTop(runtime, next);
    },
    onToggleMuted: (next) => {
      updateMuted(runtime, next);
    },
    onToggleAutoLaunch: (next) => {
      updateAutoLaunch(runtime, next);
    },
    onSetUiZoomFactor: (zoomFactor) => {
      updateUiZoomFactor(runtime, zoomFactor);
    },
    onRefreshNow: () => {
      if (runtime.replayEngine) {
        runtime.replayEngine.start();
      } else {
        void runtime.scheduler?.refreshNow({ forceReconcile: true });
      }
    },
    onOpenSettings: () => {
      runtime.windowManager?.openDetail({ tab: 'settings' });
    },
    onRequestUninstallCleanup: () => {
      runtime.windowManager?.openDetail({ tab: 'settings', openCleanupConfirm: true });
    },
    onSimulateAlert:
      isDevMode && !replayCliOptions
        ? (direction) => {
            runtime.alertDispatcher?.dispatchSimulated(direction);
          }
        : undefined,
    onQuit: () => requestQuit(runtime),
    onStatusChange: () => {
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        runtime.windowManager.broadcast(
          IPC_CHANNELS.SHELL_STATE_UPDATED,
          buildShellState(runtime)
        );
      }
    },
  });

  const energyConfig = {
    expandThresholdPct: initialMonitorConfig.expandThresholdPct,
    shrinkThresholdPct: initialMonitorConfig.shrinkThresholdPct,
    slopeWindow: initialMonitorConfig.slopeWindow,
  };
  const alertConfig = {
    enabled: initialMonitorConfig.alertsEnabled,
    surgeSlopeThreshold: initialMonitorConfig.surgeSlopeThreshold,
    surgeMultipleThreshold: initialMonitorConfig.surgeMultipleThreshold,
    shrinkSlopeThreshold: initialMonitorConfig.shrinkSlopeThreshold,
    shrinkMultipleThreshold: initialMonitorConfig.shrinkMultipleThreshold,
    matchMode: initialMonitorConfig.matchMode,
    cooldownMinutes: initialMonitorConfig.cooldownMinutes,
    slopeWindow: initialMonitorConfig.slopeWindow,
  };

  if (replayCliOptions) {
    runtime.replayEngine = new DayReplayEngine({
      database,
      tradeDate: replayCliOptions.tradeDate,
      stepIntervalMs: replayCliOptions.stepIntervalMs,
      baselineMode: initialMonitorConfig.baselineMode,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      energyConfig,
      alertConfig,
      onStateUpdate: (state) => broadcastMarketState(runtime, state),
      onReplayAlert: (payload) => {
        // 回放告警仅驱动界面呼吸高亮与事件流展示，不入实盘库、不弹系统通知
        runtime.windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
      },
    });
  } else {
    const tencentProvider = new TencentProvider();
    const sinaProvider = new SinaProvider();
    const eastmoneyProvider = new EastmoneyProvider();
    runtime.hithinkProvider = new HithinkProvider({ secretStore });
    runtime.customHttpProvider = new CustomHttpProvider({
      getConfig: () => runtime.customProviderSettingsStore!.load(),
      getToken: () => runtime.customProviderTokenStore?.getToken() ?? null,
    });

    runtime.scheduler = new PollingScheduler({
      database,
      primarySnapshotProvider: tencentProvider,
      secondarySnapshotProvider: sinaProvider,
      hithinkProvider: runtime.hithinkProvider,
      primaryIntradayProvider: tencentProvider,
      secondaryIntradayProvider: eastmoneyProvider,
      customHttpProvider: runtime.customHttpProvider,
      initialCustomProviderConfig,
      configuredIntervalSec: initialMonitorConfig.pollingIntervalSec,
      baselineMode: initialMonitorConfig.baselineMode,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      energyConfig,
      alertConfig,
      marketThresholds: initialMonitorConfig.marketThresholds,
      indexThresholds: initialMonitorConfig.indexThresholds,
      onStateUpdate: (state) => broadcastMarketState(runtime, state),
      onAlertTriggered: (event) => handleAlertTriggered(runtime, event),
      onRecordedDataUpdated: (dates) => {
        runtime.interactiveReplayController?.notifyRecordedDataUpdated(dates);
      },
      pluginHost,
      onPluginOverlaysUpdated: (payload) => {
        runtime.latestPluginOverlays = payload;
        // 仅推送给详情浮层窗口，绝不广播给 HUD
        runtime.windowManager?.sendToDetail(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, payload);
      },
      onPluginBadgesUpdated: (payload) => {
        runtime.latestPluginBadges = payload;
        runtime.windowManager?.broadcast(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, payload);
      },
    });
  }

  runtime.interactiveReplayController = new InteractiveReplayController({
    database,
    getLiveMonitorConfig: () => runtime.monitorSettingsStore!.load(),
    pluginHost,
    onStateUpdate: (state) => {
      runtime.windowManager?.sendToDetail(IPC_CHANNELS.REPLAY_STATE_UPDATED, state);
    },
  });

  runtime.updateService = new UpdateService({
    database,
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    userDataDir,
    pid: process.pid,
    openPath: (targetPath) => shell.openPath(targetPath),
    showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
    beforeQuitForUpdate: () => {
      runtime.cleanupSuppressAlerts = true;
      runtime.windowManager?.prepareForQuit({ skipFlush: false });
      disposeRuntimeServices(runtime, { destroyWindows: false, disposeUpdater: false });
    },
    requestQuit: () => {
      requestQuit(runtime, { skipFlush: true });
    },
    onStateChange: (state) => {
      runtime.windowManager?.broadcast(IPC_CHANNELS.UPDATE_STATE_UPDATED, state);
    },
  });
}

function registerIpc(): void {
  registerAllIpcHandlers({
    ipcMain,
    runtime,
    getAppVersion: () => app.getVersion(),
    openExternalUrl: (url) => shell.openExternal(url),
    buildShellState: () => buildShellState(runtime),
    syncShellState: () => syncShellState(runtime),
    applyMonitorConfigToScheduler: (config) => applyMonitorConfigToScheduler(runtime, config),
    sanitizeErrorText: (text) => sanitizeErrorText(runtime, text),
    updateHudOpacity: (opacity) => updateHudOpacity(runtime, opacity),
    updateAlwaysOnTop: (alwaysOnTop) => updateAlwaysOnTop(runtime, alwaysOnTop),
    updateMuted: (muted) => updateMuted(runtime, muted),
    updateAutoLaunch: (enabled) => updateAutoLaunch(runtime, enabled),
    updateHudMode: (mode) => updateHudMode(runtime, mode),
    updateUiZoomFactor: (zoomFactor) => updateUiZoomFactor(runtime, zoomFactor),
    createUninstallCleanupContext: () => createUninstallCleanupContext(runtime),
    requestQuit: (options) => requestQuit(runtime, options),
  });
}

if (replayCliParseError) {
  // --replay 参数非法时快速失败退出，严禁静默降级为实盘实时轮询
  app.exit(1);
} else if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    runtime.windowManager?.showHud();
  });

  app
    .whenReady()
    .then(async () => {
      setupApplicationMenu(runtime);
      // macOS 作为菜单栏 + 悬浮窗驻留工具运行，不占用 Dock 图标
      if (process.platform === 'darwin') {
        app.dock?.hide();
      }
      await initServices();
      registerIpc();

      if (runtime.shellSettings) {
        runtime.bossKeyManager?.registerInitial(runtime.shellSettings.bossKey);
        if (runtime.shellSettings.autoLaunch) {
          applyAutoLaunchSetting(true);
        }
      }

      runtime.windowManager?.createHudWindow();
      runtime.trayManager?.init(
        buildShellState(runtime),
        runtime.replayEngine?.getLatestState() ?? runtime.scheduler?.getLatestState() ?? null
      );

      if (runtime.replayEngine) {
        runtime.replayEngine.start();
      } else {
        void runtime.scheduler?.start().catch((err: unknown) => {
          console.error(
            '[main] PollingScheduler start failed:',
            err instanceof Error ? err.message : String(err)
          );
        });
      }

      app.on('activate', () => {
        runtime.windowManager?.showHud();
      });
    })
    .catch((err: unknown) => {
      console.error(
        '[main] Startup failed:',
        err instanceof Error ? err.message : String(err)
      );
      disposeRuntimeServices(runtime, { destroyWindows: true });
      app.exit(1);
    });

  // 关闭窗口仅隐藏至托盘，不自动退出应用；只有托盘「退出」触发真正退出
  app.on('window-all-closed', () => {
    // 刻意保持驻留系统托盘
  });

  app.on('before-quit', () => {
    runtime.windowManager?.prepareForQuit({ skipFlush: runtime.isCleanupQuitting });
  });

  app.on('will-quit', () => {
    disposeRuntimeServices(runtime, { destroyWindows: true });
  });
}
