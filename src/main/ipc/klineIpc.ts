import type { KlineRequest, MultiKlineRequest } from '../../shared/kline';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { MainIpcContext } from './types';
export function registerKlineIpcHandlers(ctx: MainIpcContext): void {
  ctx.ipcMain.handle(IPC_CHANNELS.KLINE_GET, async (_event, request: KlineRequest) => {
    const service = ctx.runtime.klineCacheService;
    if (!service) throw new Error('Kline service is not initialized');
    return request.period === 'day' ? service.fetchDaily(request.symbol) : service.fetchMinute(request.symbol, request.period);
  });
  ctx.ipcMain.handle(IPC_CHANNELS.KLINE_GET_MULTI, async (_event, request: MultiKlineRequest) => {
    const service = ctx.runtime.klineCacheService;
    if (!service) throw new Error('Kline service is not initialized');
    const entries = await Promise.all((request.periods ?? []).map(async (period) => [period, period === 'day' ? await service.fetchDaily(request.symbol) : await service.fetchMinute(request.symbol, period)] as const));
    return Object.fromEntries(entries);
  });
}
