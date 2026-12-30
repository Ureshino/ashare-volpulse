import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { formatZoomToastMessage } from '../../src/renderer/src/components/ZoomToast';
import {
  SettingsPanel,
  resolveClickedZoomPct,
  resolveDraggedZoomPct,
} from '../../src/renderer/src/detail/SettingsPanel';
import type { DesktopShellState, MonitorConfig } from '../../src/shared/types';

function makeShellState(uiZoomFactor: number): DesktopShellState {
  return {
    settings: {
      hudPosition: null,
      hudSize: null,
      hudOpacity: 0.9,
      uiZoomFactor,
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
    isDev: false,
  };
}

function makeMonitorConfig(): MonitorConfig {
  return {
    pollingIntervalSec: 3,
    baselineMode: 'prev_day',
    expandThresholdPct: 5,
    shrinkThresholdPct: -5,
    slopeWindow: 5,
    alertsEnabled: true,
    surgeSlopeThreshold: 3,
    surgeMultipleThreshold: 1.8,
    shrinkSlopeThreshold: -3,
    shrinkMultipleThreshold: 0.65,
    matchMode: 'AND',
    cooldownMinutes: 5,
    enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
    enabledOptionalIndices: [],
  };
}

describe('UI zoom rendering & toast formatting', () => {
  it('formats zoom shortcut toast messages for normal steps, reset, and min/max bounds', () => {
    expect(formatZoomToastMessage({ zoomFactor: 1.2, action: 'in' })).toBe('界面缩放 120%');
    expect(formatZoomToastMessage({ zoomFactor: 1.5, action: 'in' })).toBe('界面缩放 150%（已达最大）');
    expect(formatZoomToastMessage({ zoomFactor: 0.85, action: 'out' })).toBe('界面缩放 85%（已达最小）');
    expect(formatZoomToastMessage({ zoomFactor: 1.0, action: 'reset' })).toBe(
      '界面缩放已重置为 100%'
    );
  });

  it('renders UI zoom settings controls with current percentage, presets, slider, and reset state', () => {
    const html125 = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(1.25),
        monitorConfig: makeMonitorConfig(),
        activeSubPage: 'desktop',
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );

    expect(html125).toContain('界面缩放（125%）');
    expect(html125).toContain('85%–150%');
    expect(html125).toContain('class="seg-btn active">125%</button>');
    expect(html125).toContain('aria-valuenow="125"');
    expect(html125).not.toContain('disabled="">恢复默认 100%');

    const html100 = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(1.0),
        monitorConfig: makeMonitorConfig(),
        activeSubPage: 'desktop',
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(html100).toContain('界面缩放（100%）');
    expect(html100).toContain('disabled="">恢复默认 100%</button>');
  });

  it('computes real-time zoom steps strictly from screenX delta without viewport zoom feedback', () => {
    // 点击轨道中点（100..260 -> 180），在 85..150 范围内约为 117.5 -> 对齐 120%
    expect(resolveClickedZoomPct(180, 100, 160, 85, 150)).toBe(120);
    expect(resolveClickedZoomPct(100, 100, 160, 85, 150)).toBe(85);
    expect(resolveClickedZoomPct(260, 100, 160, 85, 150)).toBe(150);

    // 锁定按下时的 screenX 与物理轨道宽度（160px），即使窗口实时缩放导致 DOM 坐标变化，拖动只随物理位移线性步进
    const anchor = {
      startScreenX: 1000,
      startPct: 100,
      trackPhysicalWidth: 160,
    };
    // 物理右移 13px -> ~5.3% -> 实时进一档到 105%
    expect(resolveDraggedZoomPct(anchor, 1013, 85, 150)).toBe(105);
    // 继续右移到 +37px -> ~15% -> 115%
    expect(resolveDraggedZoomPct(anchor, 1037, 85, 150)).toBe(115);
    // 往回拖回起点 -> 精确回到 100%
    expect(resolveDraggedZoomPct(anchor, 1000, 85, 150)).toBe(100);
    // 超出左右边界自动钳制在 85% / 150%
    expect(resolveDraggedZoomPct(anchor, 700, 85, 150)).toBe(85);
    expect(resolveDraggedZoomPct(anchor, 1400, 85, 150)).toBe(150);
  });
});
