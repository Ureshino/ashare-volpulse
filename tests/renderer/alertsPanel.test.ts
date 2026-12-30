import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  AlertsPanel,
  matchesAlertTypeFilter,
  type AlertsPanelProps,
} from '../../src/renderer/src/detail/AlertsPanel';
import type { AlertEventRow } from '../../src/shared/types';

function makeAlert(overrides: Partial<AlertEventRow> & { id: number }): AlertEventRow {
  return {
    symbol: '300750.SZ',
    name: '宁德时代',
    tradeDate: '2026-11-25',
    minuteIndex: 45,
    direction: 'SURGE',
    slope: 4.12,
    windowMultiple: 1.88,
    cumRatio: 0.21,
    message: '宁德时代触发快速放量',
    createdAt: Date.parse('2026-11-25T02:15:00.000Z'),
    isRead: false,
    ...overrides,
  };
}

function renderPanel(overrides?: Partial<AlertsPanelProps>): string {
  const props: AlertsPanelProps = {
    alerts: [
      makeAlert({ id: 1, name: '宁德时代', isRead: false }),
      makeAlert({ id: 2, symbol: '600519.SH', name: '贵州茅台', direction: 'SHRINK', isRead: true }),
    ],
    scope: 'today',
    tradeDate: '2026-11-25',
    isDev: false,
    onScopeChange: vi.fn(),
    onRefresh: vi.fn(),
    onMarkRead: vi.fn(),
    onMarkAllRead: vi.fn(),
    onSimulate: vi.fn(async () => {}),
    onJumpToChart: vi.fn(),
    ...overrides,
  };
  return renderToStaticMarkup(createElement(AlertsPanel, props));
}

describe('AlertsPanel read/unread UI', () => {
  it('distinguishes unread and read rows and exposes mark-read and mark-all-read actions', () => {
    const html = renderPanel();

    // 计数与全部已读按钮
    expect(html).toContain('未读 (1)');
    expect(html).toContain('已读 (1)');
    expect(html).toContain('全部已读 (1)');
    expect(html).not.toMatch(/disabled=""[^>]*>全部已读/);

    // 未读行包含未读圆点、未读角标与单条「标为已读」按钮；已读行使用 read 样式与已读角标
    expect(html).toContain('alert-row clickable surge unread');
    expect(html).toContain('alert-row clickable shrink read');
    expect(html).toContain('unread-dot');
    expect(html).toContain('>未读</span>');
    expect(html).toContain('>已读</span>');
    expect((html.match(/>标为已读</g) ?? []).length).toBe(1);
  });

  it('disables mark-all-read button and hides unread dots when all alerts are read', () => {
    const html = renderPanel({
      alerts: [
        makeAlert({ id: 1, isRead: true }),
        makeAlert({ id: 2, isRead: true }),
      ],
    });

    expect(html).toContain('未读 (0)');
    expect(html).toContain('已读 (2)');
    expect(html).toMatch(/disabled=""[^>]*>全部已读</);
    expect(html).not.toContain('unread-dot');
    expect(html).not.toContain('>标为已读<');
  });

  it('renders polymorphic threshold alerts with null slope/multiple safely and displays category badges and filters', () => {
    const mixedAlerts: AlertEventRow[] = [
      makeAlert({ id: 1, eventType: 'VOLUME_SLOPE', direction: 'SURGE' }),
      makeAlert({
        id: 2,
        symbol: 'MARKET_TOTAL',
        name: '沪深两市',
        eventType: 'MARKET_MILESTONE',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: 'MARKET_TOTAL:MARKET_MILESTONE:10000',
        thresholdMeta: {
          ruleType: 'MARKET_MILESTONE',
          thresholdValue: 1e12,
          actualValue: 1.005e12,
          unit: 'CNY',
          tone: 'up',
        },
        message: '沪深两市累计成交额突破 10000 亿（当前 10050 亿）',
      }),
      makeAlert({
        id: 3,
        symbol: 'MARKET_TOTAL',
        name: '沪深两市',
        eventType: 'MARKET_PREDICT_BELOW',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: 'MARKET_TOTAL:MARKET_PREDICT_BELOW:8500',
        thresholdMeta: {
          ruleType: 'MARKET_PREDICT_BELOW',
          thresholdValue: 8500e8,
          actualValue: 8200e8,
          unit: 'CNY',
          tone: 'down',
        },
        message: '沪深两市全天预测成交额低于 8500 亿（当前预测 8200 亿）',
      }),
      makeAlert({
        id: 4,
        symbol: '588170.SH',
        name: '科创半导体ETF',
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
      }),
      makeAlert({
        id: 5,
        symbol: '000001.SH',
        name: '上证指数',
        eventType: 'CHANGE_PCT_BELOW',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: '000001.SH:CHANGE_PCT_BELOW:-1.5',
        thresholdMeta: {
          ruleType: 'CHANGE_PCT_BELOW',
          thresholdValue: -1.5,
          actualValue: -1.62,
          unit: 'PCT',
          tone: 'down',
        },
        message: '上证指数跌幅达到 -1.50%（当前 -1.62%）',
      }),
    ];

    const html = renderPanel({ alerts: mixedAlerts });
    expect(html).toContain('>里程碑</span>');
    expect(html).toContain('>预测</span>');
    expect(html).toContain('>价格</span>');
    expect(html).toContain('>涨跌幅</span>');
    expect(html).toContain('alert-row clickable threshold-up unread');
    expect(html).toContain('alert-row clickable threshold-down unread');
    expect(html).toContain('3.856');
    expect(html).toContain('10000 亿');

    // 筛选逻辑精确覆盖各类事件
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'ALL'))).toHaveLength(5);
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'SURGE')).map((a) => a.id)).toEqual([1]);
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'MILESTONE')).map((a) => a.id)).toEqual([2]);
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'PREDICT')).map((a) => a.id)).toEqual([3]);
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'PRICE')).map((a) => a.id)).toEqual([4]);
    expect(mixedAlerts.filter((a) => matchesAlertTypeFilter(a, 'CHANGE_PCT')).map((a) => a.id)).toEqual([5]);
  });

  it('filters and renders PLUGIN_SIGNAL rows including source badge and minuteIndex=-1 (09:25) auction display', () => {
    const pluginAlert = makeAlert({
      id: 99,
      symbol: '600519.SH',
      name: '贵州茅台',
      minuteIndex: -1,
      eventType: 'PLUGIN_SIGNAL',
      direction: null,
      slope: null,
      windowMultiple: null,
      cumRatio: null,
      ruleKey: 'PLUGIN:community.vwap-t-trade:600519.SH:AUCTION',
      pluginMeta: {
        pluginId: 'community.vwap-t-trade',
        pluginName: '分时均价线做T提醒',
        tag: '竞价做T',
        tone: 'up',
      },
      message: '集合竞价低吸触发',
    });

    const html = renderPanel({ alerts: [pluginAlert] });
    expect(html).toContain('插件信号');
    expect(html).toContain('竞价做T');
    expect(html).toContain('[分时均价线做T提醒]');
    expect(html).toContain('09:25竞价');
    expect(html).toContain('2026-11-25 09:25');

    expect(matchesAlertTypeFilter(pluginAlert, 'PLUGIN')).toBe(true);
    expect(matchesAlertTypeFilter(pluginAlert, 'ALL')).toBe(true);
    expect(matchesAlertTypeFilter(pluginAlert, 'SURGE')).toBe(false);
    expect(matchesAlertTypeFilter(pluginAlert, 'PRICE')).toBe(false);
  });
});
