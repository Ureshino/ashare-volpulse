import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS_SUBPAGE,
  SETTINGS_SUBPAGES,
  SettingsPanel,
  resolveNextSettingsSubPageByKey,
  resolveSettingsNavIndicators,
  resolveSettingsSubPageOnCleanupPrompt,
  type SettingsSubPage,
} from '../../src/renderer/src/detail/SettingsPanel';
import {
  hasUnsavedNonBaselineDraft,
  reconcileMonitorParamsDraft,
  toNumericDraftStrings,
} from '../../src/renderer/src/detail/settings/MonitorParamsSection';
import {
  hasUnsavedThresholdDraft,
  reconcileThresholdRulesDraft,
  toThresholdRulesDraft,
} from '../../src/renderer/src/detail/settings/ThresholdRulesSection';
import type {
  BossKeyStatus,
  DesktopShellState,
  MonitorConfig,
  UpdateState,
} from '../../src/shared/types';

function makeShellState(overrides?: Partial<DesktopShellState>): DesktopShellState {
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
    isDev: false,
    ...overrides,
  };
}

function makeMonitorConfig(overrides?: Partial<MonitorConfig>): MonitorConfig {
  return {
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
    marketThresholds: {
      turnoverMilestonesYi: [10000, 12000],
      predictedAboveYi: 15000,
      predictedBelowYi: null,
    },
    indexThresholds: {
      '000001.SH': { enabled: true, priceAbove: 3400 },
    },
    ...overrides,
  };
}

function makeUpdateState(hasUpdate: boolean): UpdateState {
  return {
    currentVersion: '0.2.2',
    platform: 'win32',
    arch: 'x64',
    isDev: false,
    strategy: 'win-auto-replace',
    autoCheckOnStartup: true,
    phase: hasUpdate ? 'available' : 'up-to-date',
    hasUpdate,
    release: hasUpdate
      ? {
          version: '0.2.3',
          tagName: 'v0.2.3',
          name: 'v0.2.3',
          body: '更新说明',
          publishedAt: '2026-12-25T12:00:00Z',
          htmlUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.2.3',
          asset: null,
        }
      : null,
    progress: null,
    downloadedFilePath: null,
    lastCheckedAt: null,
    error: null,
    canInstall: false,
    installBlockedReason: null,
    macInstallGuidance: null,
    lastApplyFailureMessage: null,
  };
}

function renderPanel(options: {
  activeSubPage?: SettingsSubPage;
  defaultSubPage?: SettingsSubPage;
  cleanupPromptSeq?: number;
  bossKeyFeedback?: BossKeyStatus;
  updateState?: UpdateState | null;
}) {
  const shell = makeShellState();
  return renderToStaticMarkup(
    createElement(SettingsPanel, {
      shell,
      monitorConfig: makeMonitorConfig(),
      updateState: options.updateState ?? null,
      activeSubPage: options.activeSubPage,
      defaultSubPage: options.defaultSubPage,
      cleanupPromptSeq: options.cleanupPromptSeq ?? 0,
      bossKeyInput: 'Alt+Shift+A',
      bossKeyFeedback: options.bossKeyFeedback ?? shell.bossKeyStatus,
      onBossKeyInputChange: vi.fn(),
      onSaveBossKey: vi.fn(async () => {}),
      onKeepCurrentBossKey: vi.fn(async () => {}),
      onMonitorConfigUpdated: vi.fn(),
    })
  );
}

describe('SettingsPanel subpages navigation, draft safety, and indicators', () => {
  it('defaults to monitor subpage, renders all 5 tabs in order with ARIA attributes, and maps all sections exclusively', () => {
    expect(DEFAULT_SETTINGS_SUBPAGE).toBe('monitor');
    expect(SETTINGS_SUBPAGES.map((p) => p.id)).toEqual([
      'monitor',
      'thresholds',
      'desktop',
      'plugins',
      'system',
    ]);

    const monitorHtml = renderPanel({});
    expect(monitorHtml).toContain('role="tablist"');
    expect(monitorHtml).toContain('aria-orientation="vertical"');
    expect(monitorHtml).toContain('id="settings-tab-monitor"');
    expect(monitorHtml).toContain('aria-selected="true"');
    expect(monitorHtml).toContain('aria-controls="settings-panel-monitor"');
    expect(monitorHtml).toContain('id="settings-panel-monitor"');
    expect(monitorHtml).toContain('aria-labelledby="settings-tab-monitor"');

    // monitor 包含：指数展示 + 监控参数；不包含其余 6 块或 API Key 明文框
    expect(monitorHtml).toContain('指数展示配置');
    expect(monitorHtml).toContain('监控频率、放缩量与斜率告警参数');
    expect(monitorHtml).not.toContain('两市累计成交额里程碑');
    expect(monitorHtml).not.toContain('界面缩放（');
    expect(monitorHtml).not.toContain('同花顺 Fuyao API Key');
    expect(monitorHtml).not.toContain('type="password"');
    expect(monitorHtml).not.toContain('本地 SQLite 留存统计');
    expect(monitorHtml).not.toContain('应用更新（GitHub Release）');
    expect(monitorHtml).not.toContain('卸载与全量清理');

    const thresholdsHtml = renderPanel({ activeSubPage: 'thresholds' });
    expect(thresholdsHtml).toContain('id="settings-panel-thresholds"');
    expect(thresholdsHtml).toContain('两市累计成交额里程碑');
    expect(thresholdsHtml).toContain('两市全天预测成交额阈值');
    expect(thresholdsHtml).toContain('指数点位与涨跌幅提醒');
    expect(thresholdsHtml).not.toContain('指数展示配置');
    expect(thresholdsHtml).not.toContain('界面缩放（');
    expect(thresholdsHtml).not.toContain('同花顺 Fuyao API Key');
    expect(thresholdsHtml).not.toContain('type="password"');

    const desktopHtml = renderPanel({ activeSubPage: 'desktop' });
    expect(desktopHtml).toContain('id="settings-panel-desktop"');
    expect(desktopHtml).toContain('桌面外壳、提示音与全局老板键');
    expect(desktopHtml).toContain('悬浮窗展示模式');
    expect(desktopHtml).toContain('界面缩放（100%）');
    expect(desktopHtml).toContain('全局老板键');
    expect(desktopHtml).not.toContain('指数展示配置');
    expect(desktopHtml).not.toContain('两市累计成交额里程碑');
    expect(desktopHtml).not.toContain('同花顺 Fuyao API Key');
    expect(desktopHtml).not.toContain('type="password"');

    const systemHtml = renderPanel({ activeSubPage: 'system' });
    expect(systemHtml).toContain('id="settings-panel-system"');
    expect(systemHtml).toContain('同花顺 Fuyao API Key');
    expect(systemHtml).toContain('type="password"');
    expect(systemHtml).toContain('本地 SQLite 留存统计');
    expect(systemHtml).toContain('应用更新（GitHub Release）');
    expect(systemHtml).toContain('卸载与全量清理');
    expect(systemHtml).not.toContain('指数展示配置');
    expect(systemHtml).not.toContain('两市累计成交额里程碑');
    expect(systemHtml).not.toContain('桌面外壳、提示音与全局老板键');

    const pluginsHtml = renderPanel({ activeSubPage: 'plugins' });
    expect(pluginsHtml).toContain('id="settings-panel-plugins"');
    expect(pluginsHtml).toContain('单文件 JS 插件扩展（v1）');
    expect(pluginsHtml).toContain('导入 .js 插件');
    expect(pluginsHtml).toContain('重启插件进程');
    expect(pluginsHtml).not.toContain('同花顺 Fuyao API Key');
  });

  it('supports controlled activeSubPage restoration across top-level tab switches', () => {
    const resumedDesktop = renderPanel({ activeSubPage: 'desktop' });
    expect(resumedDesktop).toContain('id="settings-tab-desktop" aria-selected="true"');
    expect(resumedDesktop).toContain('id="settings-panel-desktop"');

    const resumedThresholds = renderPanel({ activeSubPage: 'thresholds' });
    expect(resumedThresholds).toContain('id="settings-tab-thresholds" aria-selected="true"');
    expect(resumedThresholds).toContain('id="settings-panel-thresholds"');
  });

  it('handles keyboard navigation wrapping and Home/End across the 4 subpages', () => {
    expect(resolveNextSettingsSubPageByKey('monitor', 'ArrowDown')).toBe('thresholds');
    expect(resolveNextSettingsSubPageByKey('monitor', 'ArrowRight')).toBe('thresholds');
    expect(resolveNextSettingsSubPageByKey('system', 'ArrowDown')).toBe('monitor');
    expect(resolveNextSettingsSubPageByKey('monitor', 'ArrowUp')).toBe('system');
    expect(resolveNextSettingsSubPageByKey('monitor', 'ArrowLeft')).toBe('system');
    expect(resolveNextSettingsSubPageByKey('desktop', 'Home')).toBe('monitor');
    expect(resolveNextSettingsSubPageByKey('monitor', 'End')).toBe('system');
    expect(resolveNextSettingsSubPageByKey('monitor', 'Enter')).toBeNull();
  });

  it('detects unsaved monitor and threshold drafts and preserves drafts across unrelated updates', () => {
    const committed = makeMonitorConfig();
    const cleanNumDraft = toNumericDraftStrings(committed);
    expect(hasUnsavedNonBaselineDraft(committed, committed, cleanNumDraft)).toBe(false);

    const editedMonitor = { ...committed, pollingIntervalSec: 9 };
    const editedNumDraft = { ...cleanNumDraft, expandThresholdPct: '8.5' };
    expect(hasUnsavedNonBaselineDraft(committed, editedMonitor, cleanNumDraft)).toBe(true);
    expect(hasUnsavedNonBaselineDraft(committed, committed, editedNumDraft)).toBe(true);

    // 仅切换对比基线或更新指数展示时保留监控草稿
    const onlyBaselineChanged = makeMonitorConfig({ baselineMode: 'avg_5d' });
    const keptMonitor = reconcileMonitorParamsDraft(
      committed,
      onlyBaselineChanged,
      editedMonitor,
      editedNumDraft,
      false
    );
    expect(keptMonitor.draft.pollingIntervalSec).toBe(9);
    expect(keptMonitor.numDraft.expandThresholdPct).toBe('8.5');
    expect(keptMonitor.draft.baselineMode).toBe('avg_5d');

    const savedMonitor = reconcileMonitorParamsDraft(
      committed,
      onlyBaselineChanged,
      editedMonitor,
      editedNumDraft,
      true
    );
    expect(hasUnsavedNonBaselineDraft(onlyBaselineChanged, savedMonitor.draft, savedMonitor.numDraft)).toBe(
      false
    );

    const cleanThresholdDraft = toThresholdRulesDraft(committed);
    expect(hasUnsavedThresholdDraft(committed, cleanThresholdDraft)).toBe(false);

    const editedThresholdDraft = toThresholdRulesDraft(committed);
    editedThresholdDraft.milestonesText = '10000, 15000';
    expect(hasUnsavedThresholdDraft(committed, editedThresholdDraft)).toBe(true);

    const editedRowDraft = toThresholdRulesDraft(committed);
    editedRowDraft.indices['399001.SZ'] = {
      ...editedRowDraft.indices['399001.SZ'],
      enabled: true,
      priceAbove: '11200',
    };
    expect(hasUnsavedThresholdDraft(committed, editedRowDraft)).toBe(true);

    // 仅修改其他设置时保留阈值草稿
    const keptThreshold = reconcileThresholdRulesDraft(
      committed,
      onlyBaselineChanged,
      editedThresholdDraft,
      false
    );
    expect(keptThreshold.milestonesText).toBe('10000, 15000');

    const savedThreshold = reconcileThresholdRulesDraft(
      committed,
      onlyBaselineChanged,
      editedThresholdDraft,
      true
    );
    expect(hasUnsavedThresholdDraft(onlyBaselineChanged, savedThreshold)).toBe(false);
  });

  it('computes and renders nav status indicator dots for dirty drafts, boss key conflicts, and updates', () => {
    const clean = resolveSettingsNavIndicators({
      monitorDirty: false,
      thresholdsDirty: false,
      bossKeyConflict: false,
      hasUpdate: false,
    });
    expect(clean).toEqual({
      monitor: null,
      thresholds: null,
      desktop: null,
      plugins: null,
      system: null,
    });

    const active = resolveSettingsNavIndicators({
      monitorDirty: true,
      thresholdsDirty: true,
      pluginsDirty: true,
      bossKeyConflict: true,
      hasUpdate: true,
    });
    expect(active.monitor).toEqual({ tone: 'warn', label: '监控参数有未保存草稿' });
    expect(active.thresholds).toEqual({ tone: 'warn', label: '阈值规则有未保存草稿' });
    expect(active.desktop).toEqual({ tone: 'warn', label: '全局老板键存在冲突' });
    expect(active.plugins).toEqual({ tone: 'warn', label: '插件配置有未保存草稿' });
    expect(active.system).toEqual({ tone: 'accent', label: '发现可用新版本' });

    const attention = resolveSettingsNavIndicators({
      monitorDirty: false,
      thresholdsDirty: false,
      pluginsDirty: true,
      pluginsAttention: true,
      bossKeyConflict: false,
      hasUpdate: false,
    });
    expect(attention.plugins).toEqual({ tone: 'warn', label: '插件存在熔断或本地待确认修改' });

    const html = renderPanel({
      activeSubPage: 'monitor',
      bossKeyFeedback: {
        accelerator: 'Alt+Shift+A',
        registered: true,
        conflictMessage: '快捷键已被其他程序占用',
      },
      updateState: makeUpdateState(true),
    });
    expect(html).toContain('新版本 v0.2.3');
    expect(html).toContain('role="img" class="settings-nav-dot dot-warn"');
    expect(html).toContain('全局老板键存在冲突');
    expect(html).toContain('role="img" class="settings-nav-dot dot-accent"');
    expect(html).toContain('发现可用新版本');
  });

  it('switches to system subpage and mounts uninstall cleanup section on cleanupPromptSeq', () => {
    expect(resolveSettingsSubPageOnCleanupPrompt('monitor', 0, 0)).toBe('monitor');
    expect(resolveSettingsSubPageOnCleanupPrompt('thresholds', 1, 0)).toBe('system');
    expect(resolveSettingsSubPageOnCleanupPrompt('desktop', 2, 1)).toBe('system');
    expect(resolveSettingsSubPageOnCleanupPrompt('monitor', 2, 2)).toBe('monitor');

    const html = renderPanel({
      defaultSubPage: 'desktop',
      cleanupPromptSeq: 1,
    });
    expect(html).toContain('id="settings-tab-system" aria-selected="true"');
    expect(html).toContain('id="settings-panel-system"');
    expect(html).toContain('卸载与全量清理');
    expect(html).toContain('全量清理并退出…');
  });
});
