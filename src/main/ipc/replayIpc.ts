import type { ReplaySpeedMultiplier } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { ReplayPluginUpdatePatch } from '../../shared/pluginTypes';
import type { ReplayApplyParamsResult, ReplayMonitorParams } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册独立复盘回放控制台 IPC（全异步适配插件防前视回放与 computeGeneration 竞态保护） */
export function registerReplayIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_DATES, () => {
    return runtime.interactiveReplayController?.getAvailableDates() ?? [];
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_STATE, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.getState();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_LOAD_DATE, async (_event, tradeDate?: string | null) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.loadDate(tradeDate);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PLAY, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.play();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PAUSE, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.pause();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESTART, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.restart();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SEEK, async (_event, stepIndex: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.seek(stepIndex);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_STEP, async (_event, delta: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.step(delta);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SET_SPEED, (_event, speed: ReplaySpeedMultiplier) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.setSpeed(speed);
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_UPDATE_PARAMS,
    async (_event, patch: Partial<ReplayMonitorParams>) => {
      if (!runtime.interactiveReplayController) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      return await runtime.interactiveReplayController.updateParams(patch);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESET_PARAMS, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.resetParams();
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_UPDATE_PLUGINS,
    async (_event, patch: ReplayPluginUpdatePatch) => {
      if (!runtime.interactiveReplayController) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      return await runtime.interactiveReplayController.updateReplayPlugins(patch);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_APPLY_PARAMS_TO_LIVE,
    async (): Promise<ReplayApplyParamsResult> => {
      if (!runtime.interactiveReplayController || !runtime.monitorSettingsStore) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      const effectiveParams = runtime.interactiveReplayController.getEffectiveParams();
      const next = runtime.monitorSettingsStore.update(effectiveParams);
      ctx.applyMonitorConfigToScheduler(next);
      runtime.windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);

      // 若回放中试调过插件非敏感参数，一并写回实盘并热通知实盘插件
      const pluginOverrides = runtime.interactiveReplayController.getReplayPluginConfigOverrides();
      if (runtime.pluginHost) {
        for (const [pluginId, cfg] of Object.entries(pluginOverrides)) {
          await runtime.pluginHost.savePluginConfig(pluginId, cfg).catch(() => {});
        }
      }

      void runtime.scheduler?.refreshNow().catch(() => {});
      const replayState = await runtime.interactiveReplayController.markAppliedToLive(next);
      return { replayState, monitorConfig: next };
    }
  );
}
