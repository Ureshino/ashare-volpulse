import { IPC_CHANNELS } from '../../shared/ipc';
import type { DesktopShellState, HudMode, OpenDetailOptions } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册桌面外壳、悬浮窗、详情浮层、老板键与托盘控制 IPC */
export function registerShellIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.SHELL_GET_STATE, (): DesktopShellState => {
    return ctx.buildShellState();
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_OPEN_DETAIL,
    (_event, options?: OpenDetailOptions): DesktopShellState => {
      runtime.windowManager?.openDetail(options);
      return ctx.buildShellState();
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_DETAIL, (): DesktopShellState => {
    runtime.windowManager?.hideDetail();
    return ctx.buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_HUD, (): DesktopShellState => {
    runtime.windowManager?.hideHud();
    return ctx.buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_OPACITY, (_event, opacity: number): DesktopShellState => {
    return ctx.updateHudOpacity(opacity);
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_ALWAYS_ON_TOP,
    (_event, alwaysOnTop: boolean): DesktopShellState => {
      return ctx.updateAlwaysOnTop(alwaysOnTop);
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_MUTED, (_event, muted: boolean): DesktopShellState => {
    return ctx.updateMuted(muted);
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_BOSS_KEY, (_event, accelerator: string) => {
    if (!runtime.bossKeyManager || !runtime.settingsStore || !runtime.shellSettings) {
      throw new Error('BossKeyManager is not initialized.');
    }
    const result = runtime.bossKeyManager.rebind(accelerator);
    if (result.success && result.committedAccelerator) {
      const saved = runtime.settingsStore.setBossKey(result.committedAccelerator);
      runtime.shellSettings = { ...runtime.shellSettings, bossKey: saved };
    }
    ctx.syncShellState();
    return result.status;
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_AUTO_LAUNCH,
    (_event, enabled: boolean): DesktopShellState => {
      return ctx.updateAutoLaunch(enabled);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_HUD_MODE,
    (_event, mode: HudMode): DesktopShellState => {
      return ctx.updateHudMode(mode);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_UI_ZOOM_FACTOR,
    (_event, zoomFactor: number): DesktopShellState => {
      return ctx.updateUiZoomFactor(zoomFactor);
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_DETAIL_MODAL_OPEN, (_event, open: boolean): void => {
    runtime.windowManager?.setDetailEscapeSuppressed(Boolean(open));
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_RETRY_TRAY, (): DesktopShellState => {
    runtime.trayManager?.retry();
    return ctx.syncShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_QUIT_APP, (): void => {
    ctx.requestQuit();
  });
}
