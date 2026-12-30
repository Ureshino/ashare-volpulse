import { registerAlertIpcHandlers } from './alertIpc';
import { registerCleanupIpcHandlers } from './cleanupIpc';
import { registerCustomProviderIpcHandlers } from './customProviderIpc';
import { registerMarketIpcHandlers } from './marketIpc';
import { registerKlineIpcHandlers } from './klineIpc';
import { registerPluginIpcHandlers } from './pluginIpc';
import { registerReplayIpcHandlers } from './replayIpc';
import { registerSecretIpcHandlers } from './secretIpc';
import { registerShellIpcHandlers } from './shellIpc';
import type { MainIpcContext } from './types';
import { registerUpdateIpcHandlers } from './updateIpc';
import { registerWatchlistIpcHandlers } from './watchlistIpc';

export * from './types';
export {
  registerAlertIpcHandlers,
  registerCleanupIpcHandlers,
  registerCustomProviderIpcHandlers,
  registerMarketIpcHandlers,
  registerKlineIpcHandlers,
  registerPluginIpcHandlers,
  registerReplayIpcHandlers,
  registerSecretIpcHandlers,
  registerShellIpcHandlers,
  registerUpdateIpcHandlers,
  registerWatchlistIpcHandlers,
};

/** 统一按 8 个业务领域注册全部主进程 IPC 处理器 */
export function registerAllIpcHandlers(ctx: MainIpcContext): void {
  registerMarketIpcHandlers(ctx);
  registerKlineIpcHandlers(ctx);
  registerWatchlistIpcHandlers(ctx);
  registerShellIpcHandlers(ctx);
  registerSecretIpcHandlers(ctx);
  registerCustomProviderIpcHandlers(ctx);
  registerAlertIpcHandlers(ctx);
  registerReplayIpcHandlers(ctx);
  registerUpdateIpcHandlers(ctx);
  registerCleanupIpcHandlers(ctx);
  registerPluginIpcHandlers(ctx);
}
