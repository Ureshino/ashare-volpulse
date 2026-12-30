import { IPC_CHANNELS } from '../../shared/ipc';
import { isSafeExternalHttpsUrl } from '../updater';
import type { MainIpcContext } from './types';

/** 注册应用自动更新检查、断点下载与安装 IPC */
export function registerUpdateIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.getState();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK_NOW, async () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.checkForUpdates({ silent: false });
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_SET_AUTO_CHECK, (_event, enabled: boolean) => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.setAutoCheckOnStartup(Boolean(enabled));
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_START_DOWNLOAD, async () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.startDownload();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_PAUSE_DOWNLOAD, async () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.pauseDownload();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_CANCEL_DOWNLOAD, async () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.cancelDownload();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_APPLY_INSTALL, async () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.applyInstall();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_OPEN_DOWNLOAD_FOLDER, async () => {
    if (!runtime.updateService) return false;
    return runtime.updateService.openDownloadFolder();
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_OPEN_EXTERNAL_URL, async (_event, rawUrl: string) => {
    if (!isSafeExternalHttpsUrl(rawUrl)) {
      return false;
    }
    await ctx.openExternalUrl(rawUrl.trim());
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_DISMISS_LAST_ERROR, () => {
    if (!runtime.updateService) {
      throw new Error('UpdateService is not initialized.');
    }
    return runtime.updateService.dismissLastError();
  });
}
