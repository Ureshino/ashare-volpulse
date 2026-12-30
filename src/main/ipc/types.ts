import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { UninstallCleanupContext } from '../cleanup';
import type {
  DesktopShellState,
  HudMode,
  MonitorConfig,
} from '../../shared/types';
import type { MainRuntimeContainer } from '../shellController';

export type IpcMainRegistrar = Pick<IpcMain, 'handle'>;
export type IpcInvokeEvent = IpcMainInvokeEvent;

/** IPC 领域注册模块共享依赖上下文 */
export interface MainIpcContext {
  readonly ipcMain: IpcMainRegistrar;
  readonly runtime: MainRuntimeContainer;
  readonly getAppVersion: () => string;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly buildShellState: () => DesktopShellState;
  readonly syncShellState: () => DesktopShellState;
  readonly applyMonitorConfigToScheduler: (config: MonitorConfig) => void;
  readonly sanitizeErrorText: (text: string | null) => string | null;
  readonly updateHudOpacity: (opacity: number) => DesktopShellState;
  readonly updateAlwaysOnTop: (alwaysOnTop: boolean) => DesktopShellState;
  readonly updateMuted: (muted: boolean) => DesktopShellState;
  readonly updateAutoLaunch: (enabled: boolean) => DesktopShellState;
  readonly updateHudMode: (mode: HudMode) => DesktopShellState;
  readonly updateUiZoomFactor: (zoomFactor: number) => DesktopShellState;
  readonly createUninstallCleanupContext: () => UninstallCleanupContext;
  readonly requestQuit: (options?: { skipFlush?: boolean }) => void;
}
