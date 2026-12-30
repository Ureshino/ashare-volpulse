import { IPC_CHANNELS } from '../../shared/ipc';
import type { BootstrapState, MonitorConfig } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册市场行情、标的检索、监控配置与启动/留存统计 IPC */
export function registerMarketIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.APP_GET_BOOTSTRAP_STATE, async (): Promise<BootstrapState> => {
    if (!runtime.database || !runtime.secretStore) {
      throw new Error('Core storage services are not initialized.');
    }
    return {
      appVersion: ctx.getAppVersion(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      dbReady: true,
      retention: runtime.database.getRetentionStats(),
      secretStatus: await runtime.secretStore.getStatusAsync(),
    };
  });

  ipcMain.handle(IPC_CHANNELS.DB_GET_RETENTION_STATS, () => {
    if (!runtime.database) {
      throw new Error('Database is not initialized.');
    }
    return runtime.database.getRetentionStats();
  });

  ipcMain.handle(IPC_CHANNELS.MARKET_GET_STATE, () => {
    if (runtime.replayEngine) return runtime.replayEngine.getLatestState();
    return runtime.scheduler?.getLatestState() ?? null;
  });

  ipcMain.handle(IPC_CHANNELS.MARKET_REFRESH_NOW, async () => {
    // 回放模式下禁止发起实时轮询，改为从头重播当前回放交易日
    if (runtime.replayEngine) {
      runtime.replayEngine.start();
      return runtime.replayEngine.getLatestState();
    }
    if (!runtime.scheduler) return null;
    return runtime.scheduler.refreshNow({ forceReconcile: true });
  });

  ipcMain.handle(
    IPC_CHANNELS.TICKER_SEARCH,
    async (_event, keyword: string, limit?: number) => {
      if (!runtime.scheduler) return [];
      return runtime.scheduler.searchTickers(keyword, limit);
    }
  );

  ipcMain.handle(IPC_CHANNELS.MONITOR_GET_CONFIG, (): MonitorConfig => {
    if (!runtime.monitorSettingsStore) {
      throw new Error('MonitorSettingsStore is not initialized.');
    }
    return runtime.monitorSettingsStore.load();
  });

  ipcMain.handle(
    IPC_CHANNELS.MONITOR_UPDATE_CONFIG,
    async (_event, patch: Partial<MonitorConfig>): Promise<MonitorConfig> => {
      if (!runtime.monitorSettingsStore) {
        throw new Error('MonitorSettingsStore is not initialized.');
      }
      const next = runtime.monitorSettingsStore.update(patch);
      ctx.applyMonitorConfigToScheduler(next);
      runtime.interactiveReplayController?.syncLiveMonitorConfig(next);
      runtime.windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);
      // 触发即时重算与广播，使阈值/斜率窗口/刷新周期改动无需重启即刻生效
      void runtime.scheduler?.refreshNow().catch(() => {});
      return next;
    }
  );
}
