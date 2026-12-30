import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Menu,
  app,
  nativeImage,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import {
  DEFAULT_UI_ZOOM_FACTOR,
  stepUiZoomFactor,
} from '../shared/constants';
import { IPC_CHANNELS } from '../shared/ipc';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
} from '../shared/pluginTypes';
import type {
  AlertEventInput,
  DesktopShellSettings,
  DesktopShellState,
  HudMode,
  MarketDashboardState,
  MonitorConfig,
  UiZoomShortcutAction,
  UiZoomToastPayload,
} from '../shared/types';
import type { AlertDispatcher } from './alerts';
import type { UninstallCleanupContext } from './cleanup';
import type { PluginHost } from './plugins';
import type { CustomHttpProvider, HithinkProvider } from './providers';
import type { DayReplayEngine, InteractiveReplayController } from './replay';
import type { PollingScheduler } from './scheduler';
import type { CustomProviderSettingsStore } from './storage/customProviderSettingsStore';
import type { CustomProviderTokenStore } from './storage/customProviderTokenStore';
import type { AppDatabase } from './storage/database';
import type { MonitorSettingsStore } from './storage/monitorSettingsStore';
import type { PluginSecretStore } from './storage/pluginSecretStore';
import type { SecretStore } from './storage/secretStore';
import type { WatchlistService } from './storage/watchlistService';
import { getTrayNativeImage, type BossKeyManager, type TrayManager } from './tray';
import type { UpdateService } from './updater';
import type { ShellSettingsStore, WindowManager } from './windows';
import { resolveAutoLaunchSettings } from './windows/autoLaunch';

/** 主进程全量运行时服务与可变状态容器 */
export interface MainRuntimeContainer {
  readonly isDevMode: boolean;
  database: AppDatabase | null;
  secretStore: SecretStore | null;
  settingsStore: ShellSettingsStore | null;
  monitorSettingsStore: MonitorSettingsStore | null;
  customProviderSettingsStore: CustomProviderSettingsStore | null;
  customProviderTokenStore: CustomProviderTokenStore | null;
  pluginSecretStore: PluginSecretStore | null;
  pluginHost: PluginHost | null;
  latestPluginOverlays: LivePluginOverlaysPayload | null;
  latestPluginBadges: LivePluginBadgesPayload | null;
  watchlistService: WatchlistService | null;
  hithinkProvider: HithinkProvider | null;
  customHttpProvider: CustomHttpProvider | null;
  klineProvider?: import('./providers/klineProvider').KlineProvider | null;
  klineCacheService?: import('./providers/klineCacheService').KlineCacheService | null;
  shellSettings: DesktopShellSettings | null;
  windowManager: WindowManager | null;
  trayManager: TrayManager | null;
  bossKeyManager: BossKeyManager | null;
  alertDispatcher: AlertDispatcher | null;
  scheduler: PollingScheduler | null;
  replayEngine: DayReplayEngine | null;
  interactiveReplayController: InteractiveReplayController | null;
  updateService: UpdateService | null;
  isCleanupInProgress: boolean;
  isCleanupQuitting: boolean;
  cleanupSuppressAlerts: boolean;
}

export function createMainRuntimeContainer(isDevMode: boolean): MainRuntimeContainer {
  return {
    isDevMode,
    database: null,
    secretStore: null,
    settingsStore: null,
    monitorSettingsStore: null,
    customProviderSettingsStore: null,
    customProviderTokenStore: null,
    pluginSecretStore: null,
    pluginHost: null,
    latestPluginOverlays: null,
    latestPluginBadges: null,
    watchlistService: null,
    hithinkProvider: null,
    customHttpProvider: null,
    klineProvider: null,
    klineCacheService: null,
    shellSettings: null,
    windowManager: null,
    trayManager: null,
    bossKeyManager: null,
    alertDispatcher: null,
    scheduler: null,
    replayEngine: null,
    interactiveReplayController: null,
    updateService: null,
    isCleanupInProgress: false,
    isCleanupQuitting: false,
    cleanupSuppressAlerts: false,
  };
}

export function buildShellState(rt: MainRuntimeContainer): DesktopShellState {
  if (!rt.shellSettings || !rt.windowManager || !rt.bossKeyManager) {
    throw new Error('Desktop shell services are not initialized.');
  }
  return {
    settings: { ...rt.shellSettings },
    bossKeyStatus: rt.bossKeyManager.getStatus(),
    trayStatus: rt.trayManager?.getStatus() ?? {
      state: 'ready',
      available: true,
      attempts: 0,
      message: null,
    },
    hudVisible: rt.windowManager.isHudVisible(),
    detailVisible: rt.windowManager.isDetailVisible(),
    activeDetailSymbol: rt.windowManager.getActiveDetailSymbol(),
    activeDetailTab: rt.windowManager.getActiveDetailTab(),
    detailFocusSeq: rt.windowManager.getDetailFocusSeq(),
    cleanupPromptSeq: rt.windowManager.getCleanupPromptSeq(),
    isDev: rt.isDevMode,
  };
}

export function syncShellState(rt: MainRuntimeContainer): DesktopShellState {
  const state = buildShellState(rt);
  rt.trayManager?.updateShellState(state);
  rt.windowManager?.broadcast(IPC_CHANNELS.SHELL_STATE_UPDATED, state);
  return state;
}

export function broadcastMarketState(
  rt: MainRuntimeContainer,
  state: MarketDashboardState
): void {
  rt.trayManager?.updateMarketState(state);
  rt.windowManager?.broadcast(IPC_CHANNELS.MARKET_STATE_UPDATED, state);
}

export function handleAlertTriggered(rt: MainRuntimeContainer, event: AlertEventInput): void {
  if (rt.cleanupSuppressAlerts) return;
  rt.alertDispatcher?.dispatch(event);
}

export function applyAutoLaunchSetting(enabled: boolean): boolean {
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

export function applyMonitorConfigToScheduler(
  rt: MainRuntimeContainer,
  config: MonitorConfig
): void {
  if (rt.replayEngine) {
    rt.replayEngine.updateBaselineMode(config.baselineMode);
    rt.replayEngine.updateEnabledCoreIndices(config.enabledCoreIndices);
    rt.replayEngine.updateEnabledOptionalIndices(config.enabledOptionalIndices);
    rt.replayEngine.updateEnergyConfig({
      expandThresholdPct: config.expandThresholdPct,
      shrinkThresholdPct: config.shrinkThresholdPct,
      slopeWindow: config.slopeWindow,
    });
    rt.replayEngine.updateAlertConfig({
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
  if (!rt.scheduler) return;
  rt.scheduler.updateBaselineMode(config.baselineMode);
  rt.scheduler.updateEnabledCoreIndices(config.enabledCoreIndices);
  rt.scheduler.updateEnabledOptionalIndices(config.enabledOptionalIndices);
  rt.scheduler.updatePollingInterval(config.pollingIntervalSec);
  rt.scheduler.updateEnergyConfig({
    expandThresholdPct: config.expandThresholdPct,
    shrinkThresholdPct: config.shrinkThresholdPct,
    slopeWindow: config.slopeWindow,
  });
  rt.scheduler.updateAlertConfig({
    enabled: config.alertsEnabled,
    surgeSlopeThreshold: config.surgeSlopeThreshold,
    surgeMultipleThreshold: config.surgeMultipleThreshold,
    shrinkSlopeThreshold: config.shrinkSlopeThreshold,
    shrinkMultipleThreshold: config.shrinkMultipleThreshold,
    matchMode: config.matchMode,
    cooldownMinutes: config.cooldownMinutes,
    slopeWindow: config.slopeWindow,
  });
  rt.scheduler.updateMarketThresholds(config.marketThresholds);
  rt.scheduler.updateIndexThresholds(config.indexThresholds);
}

export function sanitizeErrorText(rt: MainRuntimeContainer, text: string | null): string | null {
  if (!text) return null;
  let sanitized = text;
  const activeKey = rt.secretStore?.getApiKey();
  if (activeKey && sanitized.includes(activeKey)) {
    sanitized = sanitized.split(activeKey).join('***');
  }
  const customToken = rt.customProviderTokenStore?.getToken();
  if (customToken && sanitized.includes(customToken)) {
    sanitized = sanitized.split(customToken).join('***');
  }
  const pluginSecrets = rt.pluginSecretStore?.getAllPlainSecretValues() ?? [];
  for (const sec of pluginSecrets) {
    if (sec && sanitized.includes(sec)) {
      sanitized = sanitized.split(sec).join('[REDACTED]');
    }
  }
  return sanitized;
}

export function updateAlwaysOnTop(
  rt: MainRuntimeContainer,
  alwaysOnTop: boolean
): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings || !rt.windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = rt.settingsStore.setAlwaysOnTop(alwaysOnTop);
  rt.shellSettings = { ...rt.shellSettings, alwaysOnTop: normalized };
  rt.windowManager.applyAlwaysOnTop(normalized);
  return syncShellState(rt);
}

export function updateMuted(rt: MainRuntimeContainer, muted: boolean): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = rt.settingsStore.setMuted(muted);
  rt.shellSettings = { ...rt.shellSettings, muted: normalized };
  return syncShellState(rt);
}

export function updateHudOpacity(rt: MainRuntimeContainer, opacity: number): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings || !rt.windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const clamped = rt.settingsStore.setHudOpacity(opacity);
  rt.shellSettings = { ...rt.shellSettings, hudOpacity: clamped };
  rt.windowManager.applyOpacity(clamped);
  return syncShellState(rt);
}

export function updateAutoLaunch(rt: MainRuntimeContainer, enabled: boolean): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings) {
    throw new Error('Desktop shell is not ready.');
  }
  const applied = applyAutoLaunchSetting(Boolean(enabled));
  if (applied) {
    const normalized = rt.settingsStore.setAutoLaunch(enabled);
    rt.shellSettings = { ...rt.shellSettings, autoLaunch: normalized };
  }
  return syncShellState(rt);
}

export function updateHudMode(rt: MainRuntimeContainer, mode: HudMode): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings || !rt.windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = rt.settingsStore.setHudMode(mode);
  rt.shellSettings = { ...rt.shellSettings, hudMode: normalized };
  rt.windowManager.applyHudMode(normalized);
  return syncShellState(rt);
}

export function updateUiZoomFactor(
  rt: MainRuntimeContainer,
  zoomFactor: number
): DesktopShellState {
  if (!rt.settingsStore || !rt.shellSettings || !rt.windowManager) {
    throw new Error('Desktop shell is not ready.');
  }
  const normalized = rt.settingsStore.setUiZoomFactor(zoomFactor);
  rt.shellSettings = { ...rt.shellSettings, uiZoomFactor: normalized };
  rt.windowManager.applyUiZoomFactor(normalized);
  return syncShellState(rt);
}

export function handleUiZoomShortcut(
  rt: MainRuntimeContainer,
  action: UiZoomShortcutAction,
  sourceView: 'hud' | 'detail'
): void {
  if (!rt.settingsStore || !rt.shellSettings || !rt.windowManager) {
    return;
  }
  const current = rt.shellSettings.uiZoomFactor ?? DEFAULT_UI_ZOOM_FACTOR;
  const target =
    action === 'reset'
      ? DEFAULT_UI_ZOOM_FACTOR
      : stepUiZoomFactor(current, action === 'in' ? 1 : -1);
  const nextState = target !== current ? updateUiZoomFactor(rt, target) : buildShellState(rt);
  const payload: UiZoomToastPayload = {
    zoomFactor: nextState.settings.uiZoomFactor,
    action,
  };
  rt.windowManager.sendToView(sourceView, IPC_CHANNELS.SHELL_UI_ZOOM_TOAST, payload);
}

export function requestQuit(
  rt: MainRuntimeContainer,
  options?: { skipFlush?: boolean }
): void {
  rt.windowManager?.prepareForQuit({ skipFlush: options?.skipFlush || rt.isCleanupQuitting });
  app.quit();
}

export function disposeRuntimeServices(
  rt: MainRuntimeContainer,
  options?: { destroyWindows?: boolean; disposeUpdater?: boolean }
): void {
  if (options?.disposeUpdater !== false) {
    rt.updateService?.dispose();
    rt.updateService = null;
  }
  rt.bossKeyManager?.unregister();
  rt.bossKeyManager = null;
  rt.trayManager?.destroy();
  rt.trayManager = null;
  rt.replayEngine?.stop();
  rt.replayEngine = null;
  rt.interactiveReplayController?.dispose();
  rt.interactiveReplayController = null;
  rt.scheduler?.stop();
  rt.scheduler = null;
  if (rt.pluginHost) {
    void rt.pluginHost.dispose().catch(() => {});
    rt.pluginHost = null;
  }
  rt.alertDispatcher?.dispose();
  rt.alertDispatcher = null;
  rt.hithinkProvider = null;
  if (options?.destroyWindows) {
    rt.windowManager?.destroyAll();
    rt.windowManager = null;
  }
  rt.database?.close();
  rt.database = null;
}

export function resolveDetailWindowIcon(mainDir: string): string | NativeImage | undefined {
  if (process.platform !== 'win32') return undefined;
  const appPath = app.getAppPath();
  const unpackedAppPath = appPath.replace(/app\.asar$/i, 'app.asar.unpacked');
  const candidates = [
    path.join(unpackedAppPath, 'assets', 'icons', 'icon.ico'),
    path.resolve(mainDir, '../../assets/icons/icon.ico'),
  ];
  for (const candidate of candidates) {
    // Windows 原生 LoadImageW 无法读取 app.asar 归档内路径，必须指向真实磁盘文件并校验非空
    if (/app\.asar[\\/]/i.test(candidate) || !fs.existsSync(candidate)) {
      continue;
    }
    const img = nativeImage.createFromPath(candidate);
    if (!img.isEmpty()) {
      return candidate;
    }
  }
  return getTrayNativeImage('flat');
}

export function createUninstallCleanupContext(rt: MainRuntimeContainer): UninstallCleanupContext {
  const userDataDir = app.getPath('userData');
  let appDataDir: string | null = null;
  try {
    appDataDir = app.getPath('appData');
  } catch {
    appDataDir = process.env.APPDATA ?? null;
  }

  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    userDataDir,
    execPath: process.execPath,
    pid: process.pid,
    appDataDir,
    homeDir: os.homedir(),
    autoLaunchEnabled: Boolean(rt.shellSettings?.autoLaunch),
    portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
    disableAutoLaunch: () => applyAutoLaunchSetting(false),
    beforeExternalCleanup: () => {
      rt.cleanupSuppressAlerts = true;
      rt.scheduler?.stop();
      rt.replayEngine?.stop();
      void rt.interactiveReplayController?.pause().catch(() => {});
    },
    onExternalCleanupAborted: () => {
      rt.cleanupSuppressAlerts = false;
      if (rt.scheduler && !rt.isCleanupQuitting) {
        void rt.scheduler.start().catch(() => {});
      }
    },
    beforeDatabaseRemoval: async () => {
      rt.isCleanupQuitting = true;
      rt.cleanupSuppressAlerts = true;
      rt.windowManager?.prepareForQuit({ skipFlush: true });
      if (rt.pluginHost) {
        await rt.pluginHost.dispose().catch(() => {});
        rt.pluginHost = null;
      }
      disposeRuntimeServices(rt, { destroyWindows: false });
      rt.watchlistService = null;
      rt.monitorSettingsStore = null;
      rt.settingsStore = null;
      rt.secretStore = null;
      rt.pluginSecretStore = null;
    },
  };
}

export function setupApplicationMenu(rt: MainRuntimeContainer): void {
  if (process.platform === 'darwin') {
    // macOS 下用自定义应用菜单替换默认菜单，移除原生 zoomIn/zoomOut/resetZoom role 防止绕过主进程状态同步，同时保留标准编辑快捷键
    const routeMenuZoom = (action: UiZoomShortcutAction): void => {
      const targetView = rt.windowManager?.getFocusedView() ?? 'hud';
      handleUiZoomShortcut(rt, action, targetView);
    };
    const template: MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          {
            label: '退出',
            accelerator: 'Command+Q',
            click: () => requestQuit(rt),
          },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: '视图',
        submenu: [
          {
            label: '放大界面',
            accelerator: 'Command+=',
            click: () => routeMenuZoom('in'),
          },
          {
            label: '缩小界面',
            accelerator: 'Command+-',
            click: () => routeMenuZoom('out'),
          },
          {
            label: '恢复默认缩放 (100%)',
            accelerator: 'Command+0',
            click: () => routeMenuZoom('reset'),
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    return;
  }

  // Windows / Linux 无原生顶栏菜单需求，移除默认菜单防止其抢占 Ctrl + +/-/0 等缩放快捷键
  Menu.setApplicationMenu(null);
}
