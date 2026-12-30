import { IPC_CHANNELS } from '../../shared/ipc';
import type {
  CustomHttpProviderConfig,
  CustomProviderHealthDetail,
  CustomProviderTestInput,
} from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册自定义 HTTP 数据源配置、加密令牌与连接测试 IPC */
export function registerCustomProviderIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.CUSTOM_PROVIDER_GET_CONFIG, async () => {
    if (!runtime.customProviderSettingsStore) {
      throw new Error('CustomProviderSettingsStore is not initialized.');
    }
    return runtime.customProviderSettingsStore.load();
  });

  ipcMain.handle(
    IPC_CHANNELS.CUSTOM_PROVIDER_SAVE_CONFIG,
    async (_event, patch: Partial<CustomHttpProviderConfig>) => {
      if (!runtime.customProviderSettingsStore) {
        throw new Error('CustomProviderSettingsStore is not initialized.');
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('自定义数据源配置参数无效。');
      }
      const prev = runtime.customProviderSettingsStore.load();
      const next = runtime.customProviderSettingsStore.update(patch);
      const reloadCalendar =
        prev.enabled !== next.enabled ||
        prev.baseUrl !== next.baseUrl ||
        prev.capabilities.calendar !== next.capabilities.calendar;
      if (runtime.scheduler) {
        void runtime.scheduler
          .applyCustomProviderConfig(next, { reloadCalendar })
          .catch(() => {});
      }
      return next;
    }
  );

  ipcMain.handle(IPC_CHANNELS.CUSTOM_PROVIDER_GET_TOKEN_STATUS, async () => {
    if (!runtime.customProviderTokenStore) {
      throw new Error('CustomProviderTokenStore is not initialized.');
    }
    return runtime.customProviderTokenStore.getStatusAsync();
  });

  ipcMain.handle(IPC_CHANNELS.CUSTOM_PROVIDER_SAVE_TOKEN, async (_event, token: string) => {
    if (!runtime.customProviderTokenStore) {
      throw new Error('CustomProviderTokenStore is not initialized.');
    }
    if (typeof token !== 'string') {
      throw new Error('认证令牌参数必须是字符串。');
    }
    await runtime.customProviderTokenStore.setTokenAsync(token);
    const config = runtime.customProviderSettingsStore?.load();
    if (config?.enabled && runtime.scheduler) {
      void runtime.scheduler
        .applyCustomProviderConfig(config, { reloadCalendar: config.capabilities.calendar })
        .catch(() => {});
    }
    return runtime.customProviderTokenStore.getStatusAsync();
  });

  ipcMain.handle(IPC_CHANNELS.CUSTOM_PROVIDER_CLEAR_TOKEN, async () => {
    if (!runtime.customProviderTokenStore) {
      throw new Error('CustomProviderTokenStore is not initialized.');
    }
    runtime.customProviderTokenStore.clearToken();
    const config = runtime.customProviderSettingsStore?.load();
    if (config?.enabled && runtime.scheduler) {
      void runtime.scheduler
        .applyCustomProviderConfig(config, { reloadCalendar: config.capabilities.calendar })
        .catch(() => {});
    }
    return runtime.customProviderTokenStore.getStatusAsync();
  });

  ipcMain.handle(
    IPC_CHANNELS.CUSTOM_PROVIDER_TEST_CONNECTION,
    async (_event, input?: CustomProviderTestInput): Promise<CustomProviderHealthDetail> => {
      if (!runtime.customHttpProvider) {
        return {
          provider: 'custom',
          ok: false,
          latencyMs: 0,
          error: 'CustomHttpProvider is not initialized.',
          protocolVersion: null,
          serverName: null,
          capabilities: null,
          cybScopeGroup: null,
        };
      }
      if (
        input !== undefined &&
        (input === null || typeof input !== 'object' || Array.isArray(input))
      ) {
        throw new Error('连接测试参数无效。');
      }
      const result = await runtime.customHttpProvider.probeHealth(input);
      const draftToken = typeof input?.token === 'string' ? input.token.trim() : '';
      let safeError = ctx.sanitizeErrorText(result.error);
      if (safeError && draftToken && safeError.includes(draftToken)) {
        safeError = safeError.split(draftToken).join('***');
      }
      return {
        ...result,
        error: safeError,
      };
    }
  );
}
