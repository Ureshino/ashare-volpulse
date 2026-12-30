import { IPC_CHANNELS } from '../../shared/ipc';
import type { ProviderHealthStatus } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册同花顺 API Key 凭据安全存储与连接测试 IPC */
export function registerSecretIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.SECRET_GET_STATUS, async () => {
    if (!runtime.secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    return runtime.secretStore.getStatusAsync();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_SAVE_KEY, async (_event, apiKey: string) => {
    if (!runtime.secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    await runtime.secretStore.setStoredApiKeyAsync(apiKey);
    // 凭据更新后即时重拉权威交易日历并刷新状态，无需重启解除日历降级
    void runtime.scheduler?.refreshCalendarNow().catch(() => {});
    return runtime.secretStore.getStatusAsync();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_CLEAR_KEY, async () => {
    if (!runtime.secretStore) {
      throw new Error('SecretStore is not initialized.');
    }
    runtime.secretStore.clearStoredApiKey();
    void runtime.scheduler?.handleHithinkKeyCleared().catch(() => {});
    return runtime.secretStore.getStatusAsync();
  });

  ipcMain.handle(IPC_CHANNELS.SECRET_TEST_CONNECTION, async (): Promise<ProviderHealthStatus> => {
    if (!runtime.hithinkProvider) {
      return {
        provider: 'hithink',
        ok: false,
        latencyMs: 0,
        error: 'HithinkProvider is not initialized.',
      };
    }
    const result = await runtime.hithinkProvider.healthCheck();
    return {
      ...result,
      error: ctx.sanitizeErrorText(result.error),
    };
  });
}
