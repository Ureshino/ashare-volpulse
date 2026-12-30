import { IPC_CHANNELS } from '../../shared/ipc';
import type { WatchlistAddInput, WatchlistUpdateInput } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册自选股增删改排 IPC */
export function registerWatchlistIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_GET_ALL, () => {
    if (!runtime.watchlistService) return [];
    return runtime.watchlistService.list();
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_ADD, (_event, input: WatchlistAddInput) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = runtime.watchlistService.add(input);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REMOVE, (_event, symbol: string) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = runtime.watchlistService.remove(symbol);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REORDER, (_event, symbols: string[]) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = runtime.watchlistService.reorder(symbols);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_UPDATE, (_event, input: WatchlistUpdateInput) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const list = runtime.watchlistService.update(input);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });
}
