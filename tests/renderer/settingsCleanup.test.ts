import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  SettingsPanel,
  UninstallCleanupConfirmModal,
} from '../../src/renderer/src/detail/SettingsPanel';
import type {
  DesktopShellState,
  MonitorConfig,
  UninstallCleanupPreview,
} from '../../src/shared/types';

function makeShellState(isDev = false): DesktopShellState {
  return {
    settings: {
      hudPosition: null,
      hudSize: null,
      hudOpacity: 0.9,
      uiZoomFactor: 1,
      alwaysOnTop: true,
      muted: false,
      bossKey: 'Alt+Shift+A',
      autoLaunch: false,
      hudMode: 'standard',
    },
    bossKeyStatus: {
      accelerator: 'Alt+Shift+A',
      registered: true,
      conflictMessage: null,
    },
    trayStatus: {
      state: 'ready',
      available: true,
      attempts: 1,
      message: null,
    },
    hudVisible: true,
    detailVisible: true,
    activeDetailSymbol: 'MARKET_TOTAL',
    activeDetailTab: 'settings',
    detailFocusSeq: 1,
    cleanupPromptSeq: 0,
    isDev,
  };
}

const sampleMonitorConfig: MonitorConfig = {
  pollingIntervalSec: 3,
  baselineMode: 'prev_day',
  expandThresholdPct: 5,
  shrinkThresholdPct: -5,
  slopeWindow: 5,
  alertsEnabled: true,
  surgeSlopeThreshold: 3,
  surgeMultipleThreshold: 1.5,
  shrinkSlopeThreshold: -3,
  shrinkMultipleThreshold: 0.65,
  matchMode: 'AND',
  cooldownMinutes: 5,
  enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
  enabledOptionalIndices: [],
};

const samplePreviewWinDev: UninstallCleanupPreview = {
  platform: 'win32',
  isDev: true,
  userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse',
  items: [
    {
      category: 'shortcut',
      label: 'Windows 开始菜单快捷方式（Electron 通知激活器）',
      target:
        'C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\A股能量看板.lnk',
      exists: true,
    },
    {
      category: 'database',
      label: '本地 SQLite 数据库（含 -wal / -shm）与加密凭据（API Key / 自定义数据源令牌）',
      target: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\ashare-volpulse.sqlite',
      exists: true,
    },
  ],
  protectedNotes: [
    '不会删除程序本体文件夹（退出后直接删除解压后的程序目录即可完成彻底卸载）。',
    '不会删除独立维护的同花顺全局凭据文件（%APPDATA%\\hithink-finance\\credentials.env）。',
  ],
};

describe('SettingsPanel uninstall cleanup UI and confirmation modal', () => {
  it('renders a single full-cleanup entry button in SettingsPanel system subpage without multi-tier or legacy options', () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(false),
        monitorConfig: sampleMonitorConfig,
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: makeShellState(false).bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(defaultHtml).not.toContain('全量清理并退出…');

    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(false),
        monitorConfig: sampleMonitorConfig,
        activeSubPage: 'system',
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: makeShellState(false).bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );

    expect(html).toContain('卸载与全量清理');
    expect(html).toContain('全量清理并退出…');
    expect(html).not.toContain('仅清理系统痕迹');
    expect(html).not.toContain('a-share-monitor');
  });

  it('renders dev-mode warning, target paths, and protected boundaries in confirmation modal', () => {
    const html = renderToStaticMarkup(
      createElement(UninstallCleanupConfirmModal, {
        preview: samplePreviewWinDev,
        loading: false,
        executing: false,
        loadError: null,
        result: null,
        onCancel: vi.fn(),
        onConfirm: vi.fn(),
        onQuit: vi.fn(),
      })
    );

    expect(html).toContain('当前处于本地开发模式');
    expect(html).toContain('A股能量看板.lnk');
    expect(html).toContain('ashare-volpulse.sqlite');
    expect(html).toContain('credentials.env');
    expect(html).toContain('确认全量清理并退出');
    expect(html).toContain('取消');
  });

  it('shows close+retry+quit on recoverable error, and hides close button on irreversible error', () => {
    const recoverableHtml = renderToStaticMarkup(
      createElement(UninstallCleanupConfirmModal, {
        preview: samplePreviewWinDev,
        loading: false,
        executing: false,
        loadError: null,
        result: {
          ok: false,
          willQuit: false,
          irreversible: false,
          removedTargets: [],
          scheduledDeferredUserDataCleanup: false,
          errors: ['删除通知激活器注册表项失败'],
        },
        onCancel: vi.fn(),
        onConfirm: vi.fn(),
        onQuit: vi.fn(),
      })
    );
    expect(recoverableHtml).toContain('删除通知激活器注册表项失败');
    expect(recoverableHtml).toContain('>关闭<');
    expect(recoverableHtml).toContain('重试清理');
    expect(recoverableHtml).toContain('退出应用');

    const irreversibleHtml = renderToStaticMarkup(
      createElement(UninstallCleanupConfirmModal, {
        preview: samplePreviewWinDev,
        loading: false,
        executing: false,
        loadError: null,
        result: {
          ok: false,
          willQuit: false,
          irreversible: true,
          removedTargets: [],
          scheduledDeferredUserDataCleanup: false,
          errors: ['删除本地文件失败'],
        },
        onCancel: vi.fn(),
        onConfirm: vi.fn(),
        onQuit: vi.fn(),
      })
    );
    expect(irreversibleHtml).toContain('本地服务已停止，请重试清理或直接退出应用');
    expect(irreversibleHtml).not.toContain('>关闭<');
    expect(irreversibleHtml).toContain('重试清理');
    expect(irreversibleHtml).toContain('退出应用');
  });
});
