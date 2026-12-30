import { MARKET_TOTAL_SYMBOL } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { AlertDirection } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册异动告警查询、已读标记与开发态模拟告警 IPC */
export function registerAlertIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(
    IPC_CHANNELS.ALERT_GET_RECENT,
    (_event, tradeDate?: string, limit?: number) => {
      if (runtime.replayEngine) {
        return runtime.replayEngine.getReplayAlerts();
      }
      if (!runtime.database) return [];
      const safeLimit =
        typeof limit === 'number' && Number.isFinite(limit)
          ? Math.max(1, Math.min(500, Math.round(limit)))
          : 100;
      return runtime.database.getAlertEvents(tradeDate, safeLimit);
    }
  );

  ipcMain.handle(IPC_CHANNELS.ALERT_MARK_READ, (_event, id: number): boolean => {
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      return false;
    }
    if (runtime.replayEngine) {
      return runtime.replayEngine.markReplayAlertRead(id);
    }
    if (!runtime.database) return false;
    return runtime.database.markAlertEventRead(id);
  });

  ipcMain.handle(IPC_CHANNELS.ALERT_MARK_ALL_READ, (_event, tradeDate?: string): number => {
    const normalizedDate =
      typeof tradeDate === 'string' && tradeDate.trim() ? tradeDate.trim() : undefined;
    if (runtime.replayEngine) {
      return runtime.replayEngine.markAllReplayAlertsRead(normalizedDate);
    }
    if (!runtime.database) return 0;
    return runtime.database.markAllAlertEventsRead(normalizedDate);
  });

  ipcMain.handle(
    IPC_CHANNELS.ALERT_SIMULATE,
    (_event, direction: AlertDirection, symbol?: string) => {
      if (runtime.replayEngine) {
        throw new Error('回放模式下禁止触发模拟实盘告警，防止写入 alert_events 或弹出系统通知。');
      }
      if (!runtime.alertDispatcher) {
        throw new Error('AlertDispatcher is not initialized.');
      }
      if (direction !== 'SURGE' && direction !== 'SHRINK') {
        throw new Error(`Invalid alert direction: ${String(direction)}`);
      }
      const targetSymbol = symbol?.trim() || MARKET_TOTAL_SYMBOL;
      const watchlistName = runtime.database
        ?.getWatchlist()
        .find((item) => item.symbol.toUpperCase() === targetSymbol.toUpperCase())?.name;
      return runtime.alertDispatcher.dispatchSimulated(direction, {
        symbol: targetSymbol,
        name: watchlistName,
      });
    }
  );
}
