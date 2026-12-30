import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ThresholdRulesSection,
  applyIndexRowPatch,
  reconcileThresholdRulesDraft,
  toThresholdRulesDraft,
  validateAndBuildThresholdRulesPatch,
} from '../../src/renderer/src/detail/settings/ThresholdRulesSection';
import {
  validateAndBuildWatchlistThresholdPayload,
  type ThresholdDraft,
} from '../../src/renderer/src/detail/WatchlistPanel';
import {
  HudContent,
  resolveHudAlertPresentation,
  type HudContentProps,
} from '../../src/renderer/src/hud/HudView';
import type { AlertDispatchPayload, MonitorConfig } from '../../src/shared/types';

const BASE_MONITOR_CONFIG: MonitorConfig = {
  pollingIntervalSec: 3,
  baselineMode: 'prev_day',
  expandThresholdPct: 5,
  shrinkThresholdPct: -5,
  slopeWindow: 5,
  alertsEnabled: true,
  surgeSlopeThreshold: 3.0,
  surgeMultipleThreshold: 1.5,
  shrinkSlopeThreshold: -3.0,
  shrinkMultipleThreshold: 0.65,
  matchMode: 'AND',
  cooldownMinutes: 5,
  enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
  enabledOptionalIndices: [],
  marketThresholds: {
    turnoverMilestonesYi: [],
    predictedAboveYi: null,
    predictedBelowYi: null,
  },
  indexThresholds: {},
};

function makeThresholdPayload(
  overrides: Partial<AlertDispatchPayload>
): AlertDispatchPayload {
  return {
    id: 10,
    symbol: '588170.SH',
    name: '科创半导体ETF',
    tradeDate: '2026-12-25',
    minuteIndex: 45,
    eventType: 'PRICE_ABOVE',
    direction: null,
    slope: null,
    windowMultiple: null,
    cumRatio: null,
    ruleKey: '588170.SH:PRICE_ABOVE:3.856',
    thresholdMeta: {
      ruleType: 'PRICE_ABOVE',
      thresholdValue: 3.856,
      actualValue: 3.86,
      unit: 'PRICE',
      tone: 'up',
    },
    message: '科创半导体ETF价格上破 3.856（当前 3.860）',
    createdAt: Date.parse('2026-12-25T10:15:00+08:00'),
    isRead: false,
    isSimulated: false,
    muted: false,
    ...overrides,
  };
}

function makeHudProps(overrides: Partial<HudContentProps> = {}): HudContentProps {
  return {
    market: null,
    shell: {
      settings: {
        hudPosition: null,
        hudSize: null,
        hudOpacity: 0.9,
        uiZoomFactor: 1.0,
        alwaysOnTop: true,
        muted: false,
        bossKey: 'Alt+Shift+A',
        autoLaunch: false,
        hudMode: 'standard',
      },
      bossKeyStatus: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
      trayStatus: { state: 'ready', available: true, attempts: 1, message: null },
      hudVisible: true,
      detailVisible: false,
      activeDetailSymbol: 'MARKET_TOTAL',
      activeDetailTab: 'chart',
      detailFocusSeq: 0,
      cleanupPromptSeq: 0,
      isDev: false,
    },
    monitorConfig: BASE_MONITOR_CONFIG,
    activeAlert: null,
    watchlistExpanded: true,
    onToggleWatchlistExpanded: vi.fn(),
    onSetHudMode: vi.fn(),
    onSetAlwaysOnTop: vi.fn(),
    onSetMuted: vi.fn(),
    onOpenDetail: vi.fn(),
    onHideHud: vi.fn(),
    onSetHudOpacity: vi.fn(),
    onRefreshMarketNow: vi.fn(),
    onSimulate: vi.fn(),
    ...overrides,
  };
}

describe('Threshold alerts UI (HUD, Settings, Watchlist)', () => {
  it('renders HUD pulse direction classes and polymorphic banners in both standard and minimal modes without crashing on null slope', () => {
    const upAlert = makeThresholdPayload({});
    const downAlert = makeThresholdPayload({
      eventType: 'PRICE_BELOW',
      thresholdMeta: {
        ruleType: 'PRICE_BELOW',
        thresholdValue: 3.7,
        actualValue: 3.69,
        unit: 'PRICE',
        tone: 'down',
      },
      message: '科创半导体ETF价格下破 3.700（当前 3.690）',
    });

    expect(resolveHudAlertPresentation(upAlert)).toEqual({
      pulseClass: 'pulse-threshold-up',
      bannerClass: 'threshold-up',
      summaryText: '价格 · 科创半导体ETF价格上破 3.856（当前 3.860）',
    });
    expect(resolveHudAlertPresentation(downAlert)).toEqual({
      pulseClass: 'pulse-threshold-down',
      bannerClass: 'threshold-down',
      summaryText: '价格 · 科创半导体ETF价格下破 3.700（当前 3.690）',
    });

    const stdUpHtml = renderToStaticMarkup(
      createElement(HudContent, makeHudProps({ activeAlert: upAlert }))
    );
    expect(stdUpHtml).toContain('hud-shell pulse-threshold-up');
    expect(stdUpHtml).toContain('hud-alert-banner no-drag threshold-up');
    expect(stdUpHtml).toContain('价格 · 科创半导体ETF价格上破 3.856（当前 3.860）');

    const minDownProps = makeHudProps({ activeAlert: downAlert });
    minDownProps.shell = {
      ...minDownProps.shell!,
      settings: { ...minDownProps.shell!.settings, hudMode: 'minimal' },
    };
    const minDownHtml = renderToStaticMarkup(createElement(HudContent, minDownProps));
    expect(minDownHtml).toContain('hud-shell hud-shell-minimal pulse-threshold-down');
    expect(minDownHtml).toContain('hud-alert-banner hud-alert-banner-minimal no-drag threshold-down');
    expect(minDownHtml).toContain('价格 · 科创半导体ETF价格下破 3.700（当前 3.690）');
  });

  it('validates ThresholdRulesSection drafts, rejects invalid inputs, preserves drafts across unrelated config updates, and renders section', () => {
    const cfg: MonitorConfig = {
      ...BASE_MONITOR_CONFIG,
      enabledOptionalIndices: [],
      marketThresholds: {
        turnoverMilestonesYi: [10000, 12000],
        predictedAboveYi: 15000,
        predictedBelowYi: null,
      },
      indexThresholds: {
        '000001.SH': { enabled: true, priceAbove: 3400 },
      },
    };

    const html = renderToStaticMarkup(
      createElement(ThresholdRulesSection, {
        monitorConfig: cfg,
        savingMonitor: false,
        onSaveThresholdRules: vi.fn(async () => cfg),
      })
    );
    expect(html).toContain('两市累计成交额里程碑');
    expect(html).toContain('threshold-milestones-input');
    expect(html).toContain('10:00 后解禁');
    expect(html).toContain('未开启展示·暂不判定');
    expect(html).toContain('未开启展示的指数暂不参与判定');

    // 未配置阈值规则时全部指数默认未勾选；仅已保存且启用的指数默认勾选
    const emptyDraft = toThresholdRulesDraft(BASE_MONITOR_CONFIG);
    expect(Object.values(emptyDraft.indices).every((r) => r.enabled === false)).toBe(true);
    const emptyHtml = renderToStaticMarkup(
      createElement(ThresholdRulesSection, {
        monitorConfig: BASE_MONITOR_CONFIG,
        savingMonitor: false,
        onSaveThresholdRules: vi.fn(async () => BASE_MONITOR_CONFIG),
      })
    );
    expect(emptyHtml).not.toContain('checked=""');

    // 已配置 000001.SH 为启用时仅该行勾选，其余指数保持未勾选
    const draft = toThresholdRulesDraft(cfg);
    expect(draft.indices['000001.SH'].enabled).toBe(true);
    expect(draft.indices['399001.SZ'].enabled).toBe(false);

    // 首次从全空填写阈值自动勾选，手动取消勾选后再修改数字保留未勾选，全清空自动恢复未勾选
    const emptyRow = emptyDraft.indices['399001.SZ'];
    const autoEnabled = applyIndexRowPatch(emptyRow, { priceAbove: '11000' });
    expect(autoEnabled.enabled).toBe(true);
    const manualDisabled = applyIndexRowPatch(autoEnabled, { enabled: false });
    expect(manualDisabled.enabled).toBe(false);
    const editedWhileDisabled = applyIndexRowPatch(manualDisabled, { priceAbove: '11200' });
    expect(editedWhileDisabled.enabled).toBe(false);
    const clearedRow = applyIndexRowPatch(autoEnabled, { priceAbove: '' });
    expect(clearedRow.enabled).toBe(false);

    // 外部 savingMonitor=true 时保存按钮自动禁用，防止与相邻设置卡片并发提交
    const disabledHtml = renderToStaticMarkup(
      createElement(ThresholdRulesSection, {
        monitorConfig: cfg,
        savingMonitor: true,
        onSaveThresholdRules: vi.fn(async () => cfg),
      })
    );
    expect(disabledHtml).toMatch(/disabled=""[^>]*>保存阈值规则/);

    // 合法输入规范化
    draft.milestonesText = '15000, 10000 12000';
    draft.predictedBelowYi = '8500';
    draft.indices['000001.SH'].priceBelow = '3250.5';
    draft.indices['000001.SH'].changePctAbove = '2.5';
    draft.indices['000001.SH'].changePctBelow = '-1.8';
    const ok = validateAndBuildThresholdRulesPatch(draft);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.marketThresholds).toEqual({
        turnoverMilestonesYi: [10000, 12000, 15000],
        predictedAboveYi: 15000,
        predictedBelowYi: 8500,
      });
      expect(ok.indexThresholds['000001.SH']).toEqual({
        enabled: true,
        priceAbove: 3400,
        priceBelow: 3250.5,
        changePctAbove: 2.5,
        changePctBelow: -1.8,
      });
    }

    // 非法输入：负数金额、超上限里程碑、0 元价格、非数字均被拒绝
    expect(validateAndBuildThresholdRulesPatch({ ...draft, milestonesText: '-5000' }).ok).toBe(false);
    expect(validateAndBuildThresholdRulesPatch({ ...draft, milestonesText: '1000001' }).ok).toBe(false);
    expect(validateAndBuildThresholdRulesPatch({ ...draft, predictedAboveYi: 'abc' }).ok).toBe(false);
    const zeroPriceDraft = toThresholdRulesDraft(cfg);
    zeroPriceDraft.indices['000001.SH'].priceAbove = '0';
    expect(validateAndBuildThresholdRulesPatch(zeroPriceDraft).ok).toBe(false);

    // 仅其他设置变更或双 IPC 推送时保留未保存草稿
    const editedDraft = toThresholdRulesDraft(cfg);
    editedDraft.milestonesText = '9999';
    const nextCfgOtherChanged: MonitorConfig = { ...cfg, baselineMode: 'avg_5d' };
    const preserved = reconcileThresholdRulesDraft(cfg, nextCfgOtherChanged, editedDraft, false);
    expect(preserved.milestonesText).toBe('9999');

    // 显式保存 forceSync=true 时同步远端规范值
    const synced = reconcileThresholdRulesDraft(cfg, nextCfgOtherChanged, editedDraft, true);
    expect(synced.milestonesText).toBe('10000, 12000');
  });

  it('validates WatchlistPanel modal draft preserving 4-decimal ETF prices and rejecting invalid values', () => {
    const baseDraft: ThresholdDraft = {
      symbol: '588170.SH',
      name: '科创半导体ETF',
      slopeWindow: '',
      surgeSlopeThreshold: '',
      surgeMultipleThreshold: '',
      shrinkSlopeThreshold: '',
      shrinkMultipleThreshold: '',
      matchMode: '',
      cooldownMinutes: '',
      priceAbove: '3.856',
      priceBelow: '0.6225',
      changePctAbove: '4.5',
      changePctBelow: '-3.2',
    };

    const ok = validateAndBuildWatchlistThresholdPayload(baseDraft);
    expect(ok).toEqual({
      ok: true,
      payload: {
        priceAbove: 3.856,
        priceBelow: 0.6225,
        changePctAbove: 4.5,
        changePctBelow: -3.2,
      },
    });

    // 非法值均被拒绝
    expect(validateAndBuildWatchlistThresholdPayload({ ...baseDraft, priceAbove: '0' }).ok).toBe(false);
    expect(validateAndBuildWatchlistThresholdPayload({ ...baseDraft, priceBelow: '-1.5' }).ok).toBe(false);
    expect(validateAndBuildWatchlistThresholdPayload({ ...baseDraft, priceAbove: 'xyz' }).ok).toBe(false);
    expect(validateAndBuildWatchlistThresholdPayload({ ...baseDraft, changePctAbove: '-2' }).ok).toBe(false);
    expect(validateAndBuildWatchlistThresholdPayload({ ...baseDraft, changePctBelow: '2' }).ok).toBe(false);
  });
});
