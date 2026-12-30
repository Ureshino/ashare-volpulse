import { IPC_CHANNELS } from '../../shared/ipc';
import type { UninstallCleanupPreview, UninstallCleanupResult } from '../../shared/types';
import { buildUninstallCleanupPreview, executeUninstallCleanup } from '../cleanup';
import type { MainIpcContext } from './types';

/** 注册应用内卸载全量清理预览与执行 IPC */
export function registerCleanupIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(
    IPC_CHANNELS.APP_GET_UNINSTALL_CLEANUP_PREVIEW,
    async (): Promise<UninstallCleanupPreview> => {
      return buildUninstallCleanupPreview(ctx.createUninstallCleanupContext());
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.APP_EXECUTE_UNINSTALL_CLEANUP,
    async (): Promise<UninstallCleanupResult> => {
      if (runtime.isCleanupInProgress) {
        return {
          ok: false,
          willQuit: false,
          irreversible: runtime.isCleanupQuitting,
          removedTargets: [],
          scheduledDeferredUserDataCleanup: false,
          errors: ['卸载清理正在执行中，请稍候。'],
        };
      }
      runtime.isCleanupInProgress = true;
      let shouldQuit = false;
      try {
        const result = await executeUninstallCleanup(ctx.createUninstallCleanupContext());
        shouldQuit = result.willQuit;
        if (!result.irreversible) {
          runtime.isCleanupQuitting = false;
        }
        if (result.willQuit) {
          setTimeout(() => {
            ctx.requestQuit({ skipFlush: true });
          }, 180);
        }
        return result;
      } finally {
        if (!shouldQuit) {
          runtime.isCleanupInProgress = false;
        }
      }
    }
  );
}
