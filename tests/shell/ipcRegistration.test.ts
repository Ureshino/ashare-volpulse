import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import type { DesktopShellState } from '../../src/shared/types';
import { registerAllIpcHandlers, type MainIpcContext } from '../../src/main/ipc';
import type { MainRuntimeContainer } from '../../src/main/shellController';

const PUSH_ONLY_CHANNELS = new Set<string>([
  IPC_CHANNELS.MARKET_STATE_UPDATED,
  IPC_CHANNELS.ALERT_TRIGGERED,
  IPC_CHANNELS.MONITOR_CONFIG_UPDATED,
  IPC_CHANNELS.SHELL_STATE_UPDATED,
  IPC_CHANNELS.SHELL_UI_ZOOM_TOAST,
  IPC_CHANNELS.REPLAY_STATE_UPDATED,
  IPC_CHANNELS.UPDATE_STATE_UPDATED,
  IPC_CHANNELS.PLUGIN_STATE_UPDATED,
  IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED,
  IPC_CHANNELS.PLUGIN_BADGES_UPDATED,
]);

type RegisteredHandler = (event: unknown, ...args: unknown[]) => unknown;

function createMockRuntime(): MainRuntimeContainer {
  return {
    isDevMode: true,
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

function createMockIpcHarness(runtime: MainRuntimeContainer = createMockRuntime()) {
  const handlers = new Map<string, RegisteredHandler>();
  const duplicates: string[] = [];
  const openExternalUrl = vi.fn(async () => {});

  const dummyShellState = {} as DesktopShellState;
  const ctx: MainIpcContext = {
    ipcMain: {
      handle: (channel: string, listener: RegisteredHandler) => {
        if (handlers.has(channel)) {
          duplicates.push(channel);
        }
        handlers.set(channel, listener);
      },
    } as MainIpcContext['ipcMain'],
    runtime,
    getAppVersion: () => '0.2.2',
    openExternalUrl,
    buildShellState: () => dummyShellState,
    syncShellState: () => dummyShellState,
    applyMonitorConfigToScheduler: vi.fn(),
    sanitizeErrorText: (text) => (text ? text.replaceAll('SECRET_API_KEY', '***') : null),
    updateHudOpacity: () => dummyShellState,
    updateAlwaysOnTop: () => dummyShellState,
    updateMuted: () => dummyShellState,
    updateAutoLaunch: () => dummyShellState,
    updateHudMode: () => dummyShellState,
    updateUiZoomFactor: () => dummyShellState,
    createUninstallCleanupContext: () => ({}) as ReturnType<MainIpcContext['createUninstallCleanupContext']>,
    requestQuit: vi.fn(),
  };

  registerAllIpcHandlers(ctx);
  return { handlers, duplicates, openExternalUrl, runtime };
}

describe('Main IPC domain registration', () => {
  it('registers every request/response channel in IPC_CHANNELS exactly once with zero duplicates', () => {
    const { handlers, duplicates } = createMockIpcHarness();
    expect(duplicates).toEqual([]);

    const expectedChannels = Object.values(IPC_CHANNELS).filter(
      (ch) => !PUSH_ONLY_CHANNELS.has(ch)
    );
    expect([...handlers.keys()].sort()).toEqual([...expectedChannels].sort());
  });

  it('keeps src/main/index.ts free of direct ipcMain.handle calls', () => {
    const mainIndexSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/index.ts'),
      'utf8'
    );
    expect(mainIndexSource).not.toMatch(/\bipcMain\.handle\s*\(/);
  });

  it('preserves key IPC security and concurrency guards', async () => {
    const runtime = createMockRuntime();
    runtime.hithinkProvider = {
      healthCheck: vi.fn(async () => ({
        provider: 'hithink' as const,
        ok: false,
        latencyMs: 12,
        error: 'auth failed for SECRET_API_KEY',
      })),
    } as unknown as MainRuntimeContainer['hithinkProvider'];
    runtime.replayEngine = {} as MainRuntimeContainer['replayEngine'];
    runtime.isCleanupInProgress = true;

    const { handlers, openExternalUrl } = createMockIpcHarness(runtime);

    // 1. 凭据连接测试错误文本脱敏
    const health = (await handlers.get(IPC_CHANNELS.SECRET_TEST_CONNECTION)!({})) as {
      error: string | null;
    };
    expect(health.error).toBe('auth failed for ***');

    // 2. 回放模式下禁止触发模拟实盘告警
    expect(() => handlers.get(IPC_CHANNELS.ALERT_SIMULATE)!({}, 'SURGE')).toThrow(/回放模式下禁止/);

    // 3. 外链仅允许安全 HTTPS URL
    expect(await handlers.get(IPC_CHANNELS.UPDATE_OPEN_EXTERNAL_URL)!({}, 'file:///C:/Windows')).toBe(
      false
    );
    expect(openExternalUrl).not.toHaveBeenCalled();

    // 4. 卸载清理防重入
    const cleanupRes = (await handlers.get(IPC_CHANNELS.APP_EXECUTE_UNINSTALL_CLEANUP)!({})) as {
      ok: boolean;
      errors: string[];
    };
    expect(cleanupRes.ok).toBe(false);
    expect(cleanupRes.errors[0]).toContain('卸载清理正在执行中');

    // 5. 插件 IPC 入口严格拦截路径穿越 pluginId 与原型污染 fieldKey
    await expect(
      handlers.get(IPC_CHANNELS.PLUGIN_SET_ENABLED)!({}, '../escape', true)
    ).rejects.toThrow();
    await expect(
      handlers.get(IPC_CHANNELS.PLUGIN_SAVE_SECRET)!({}, 'community.demo', '__proto__', 'val')
    ).rejects.toThrow();
  });
});
