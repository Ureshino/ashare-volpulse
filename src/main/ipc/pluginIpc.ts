import fs from 'node:fs';
import { dialog, shell } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc';
import { assertValidFieldKey, assertValidPluginId } from '../../shared/pluginSanitizers';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
  PluginCommitImportOptions,
  PluginCommitImportResult,
  PluginImportPreview,
  PluginLogEntry,
  PluginManagerSnapshot,
} from '../../shared/pluginTypes';
import type { MainIpcContext } from './types';

/** 注册插件系统管理、两阶段防 TOCTOU 导入与实盘增量状态读取 IPC 处理器 */
export function registerPluginIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  const requireHost = () => {
    if (!runtime.pluginHost) {
      throw new Error('PluginHost is not initialized.');
    }
    return runtime.pluginHost;
  };

  ipcMain.handle(IPC_CHANNELS.PLUGIN_GET_ALL, (): PluginManagerSnapshot => {
    return requireHost().getSnapshot();
  });

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_PICK_AND_PREVIEW,
    async (): Promise<PluginImportPreview | null> => {
      const host = requireHost();
      const result = await dialog.showOpenDialog({
        title: '选择单文件 JS 插件（将先静态预览源码，确认后才执行校验）',
        properties: ['openFile'],
        filters: [
          { name: 'JavaScript 插件 (*.js, *.mjs, *.cjs)', extensions: ['js', 'mjs', 'cjs'] },
        ],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return host.previewImportFile(result.filePaths[0]);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_COMMIT_IMPORT,
    async (
      _event,
      previewToken: string,
      options?: PluginCommitImportOptions
    ): Promise<PluginCommitImportResult> => {
      const host = requireHost();
      const res = await host.commitImport(previewToken, options);
      if (res.ok) {
        void runtime.scheduler?.refreshNow().catch(() => {});
        runtime.interactiveReplayController?.syncPluginsChanged();
      }
      return res;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_SET_ENABLED,
    async (_event, pluginId: string, enabled: boolean): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const host = requireHost();
      const snap = await host.setPluginEnabled(safeId, Boolean(enabled));
      void runtime.scheduler?.refreshNow().catch(() => {});
      runtime.interactiveReplayController?.syncPluginsChanged();
      return snap;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_SET_REPLAY_ENABLED,
    (_event, pluginId: string, replayEnabled: boolean): PluginManagerSnapshot => {
      const safeId = assertValidPluginId(pluginId);
      const snap = requireHost().setPluginReplayEnabled(safeId, Boolean(replayEnabled));
      runtime.interactiveReplayController?.syncPluginsChanged();
      return snap;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_SAVE_CONFIG,
    async (_event, pluginId: string, config: unknown): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const host = requireHost();
      const snap = await host.savePluginConfig(safeId, config);
      void runtime.scheduler?.refreshNow().catch(() => {});
      runtime.interactiveReplayController?.syncPluginsChanged();
      return snap;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_SAVE_SECRET,
    async (
      _event,
      pluginId: string,
      fieldKey: string,
      plainValue: string
    ): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const safeKey = assertValidFieldKey(fieldKey);
      return await requireHost().savePluginSecret(safeId, safeKey, plainValue);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_CLEAR_SECRET,
    async (_event, pluginId: string, fieldKey: string): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const safeKey = assertValidFieldKey(fieldKey);
      return await requireHost().clearPluginSecret(safeId, safeKey);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_RELOAD,
    async (_event, pluginId: string): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const host = requireHost();
      const snap = await host.reloadPlugin(safeId);
      void runtime.scheduler?.refreshNow().catch(() => {});
      runtime.interactiveReplayController?.syncPluginsChanged();
      return snap;
    }
  );

  ipcMain.handle(IPC_CHANNELS.PLUGIN_RESTART_WORKER, async (): Promise<PluginManagerSnapshot> => {
    const host = requireHost();
    const snap = await host.restartWorker();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return snap;
  });

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_UNINSTALL,
    async (_event, pluginId: string, removeDataDir?: boolean): Promise<PluginManagerSnapshot> => {
      const safeId = assertValidPluginId(pluginId);
      const host = requireHost();
      const snap = await host.uninstallPlugin(safeId, Boolean(removeDataDir));
      void runtime.scheduler?.refreshNow().catch(() => {});
      runtime.interactiveReplayController?.syncPluginsChanged();
      return snap;
    }
  );

  ipcMain.handle(IPC_CHANNELS.PLUGIN_GET_LOGS, (_event, pluginId: string): PluginLogEntry[] => {
    const safeId = assertValidPluginId(pluginId);
    return requireHost().getLogs(safeId);
  });

  ipcMain.handle(IPC_CHANNELS.PLUGIN_OPEN_DIR, async (): Promise<boolean> => {
    const dir = requireHost().importService.getPluginsDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err === '';
  });

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_GET_LIVE_OVERLAYS,
    (): LivePluginOverlaysPayload | null => {
      return runtime.scheduler?.getLatestPluginOverlays() ?? runtime.latestPluginOverlays;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_GET_LIVE_BADGES,
    (): LivePluginBadgesPayload | null => {
      return runtime.scheduler?.getLatestPluginBadges() ?? runtime.latestPluginBadges;
    }
  );
}
