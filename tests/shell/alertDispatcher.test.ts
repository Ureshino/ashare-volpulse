import { afterEach, describe, expect, it, vi } from 'vitest';

const notificationMockState = vi.hoisted(() => {
  type Listener = () => void;
  class FakeNotification {
    static isSupported = vi.fn(() => true);
    readonly options: { title: string; body: string; silent?: boolean };
    readonly listeners = new Map<string, Listener[]>();
    shown = false;

    constructor(options: { title: string; body: string; silent?: boolean }) {
      this.options = options;
      notificationMockState.instances.push(this);
    }

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    show(): void {
      this.shown = true;
    }

    emit(event: string): void {
      for (const fn of this.listeners.get(event) ?? []) {
        fn();
      }
    }
  }

  return {
    FakeNotification,
    instances: [] as FakeNotification[],
  };
});

vi.mock('electron', () => ({
  Notification: notificationMockState.FakeNotification,
}));

import {
  AlertDispatcher,
  isSimulatedAlertMessage,
  type NativeNotificationRequest,
} from '../../src/main/alerts';
import { AppDatabase } from '../../src/main/storage/database';
import { SIMULATED_ALERT_PREFIX } from '../../src/shared/constants';
import type { AlertDispatchPayload, AlertEventInput } from '../../src/shared/types';

const openDbs: AppDatabase[] = [];

function createMemoryDb(): AppDatabase {
  const db = new AppDatabase(':memory:');
  openDbs.push(db);
  return db;
}

afterEach(() => {
  vi.useRealTimers();
  notificationMockState.instances.length = 0;
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('AlertDispatcher', () => {
  it('persists alert_events, sends Windows notification, and broadcasts IPC payload', () => {
    const db = createMemoryDb();
    const notifications: NativeNotificationRequest[] = [];
    const broadcasts: AlertDispatchPayload[] = [];
    let muted = false;

    const dispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => muted,
      broadcastAlert: (p) => broadcasts.push(p),
      sendNativeNotification: (req) => notifications.push(req),
      allowSimulation: true,
    });

    const liveEvent: AlertEventInput = {
      symbol: 'MARKET_TOTAL',
      name: '沪深两市',
      tradeDate: '2026-11-25',
      minuteIndex: 42,
      direction: 'SURGE',
      slope: 1.65,
      windowMultiple: 1.84,
      cumRatio: 0.132,
      message: '沪深两市 5 分钟快速放量',
      createdAt: 1764036720000,
    };

    const payload = dispatcher.dispatch(liveEvent);

    // 1. 落库校验
    const rows = db.getAlertEvents('2026-11-25', 10);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(payload.id);
    expect(rows[0].direction).toBe('SURGE');
    expect(isSimulatedAlertMessage(rows[0].message)).toBe(false);

    // 2. 原生通知包含标的名、方向、斜率与区间倍数
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toContain('快速放量');
    expect(notifications[0].title).toContain('沪深两市');
    expect(notifications[0].body).toContain('+1.65%/分');
    expect(notifications[0].body).toContain('1.84x');

    // 3. IPC 广播载荷
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].isSimulated).toBe(false);
    expect(broadcasts[0].muted).toBe(false);

    // 4. 开启静音后：写库、原生通知、HUD 呼吸广播全部照常，仅 muted=true 静音提示音
    muted = true;
    const shrinkPayload = dispatcher.dispatch({
      ...liveEvent,
      direction: 'SHRINK',
      slope: -1.42,
      windowMultiple: 0.58,
      cumRatio: -0.095,
      createdAt: 1764036780000,
    });

    expect(db.getAlertEvents('2026-11-25', 10)).toHaveLength(2);
    expect(notifications).toHaveLength(2);
    expect(notifications[1].title).toContain('快速缩量');
    expect(notifications[1].silent).toBe(true);
    expect(broadcasts).toHaveLength(2);
    expect(shrinkPayload.muted).toBe(true);
  });

  it('clearly tags simulated alerts as test events and blocks simulation in production mode', () => {
    const db = createMemoryDb();
    const notifications: NativeNotificationRequest[] = [];
    const broadcasts: AlertDispatchPayload[] = [];

    const devDispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: (p) => broadcasts.push(p),
      sendNativeNotification: (req) => notifications.push(req),
      allowSimulation: true,
      nowFn: () => Date.parse('2026-11-25T02:15:00.000Z'), // 北京时间 10:15
    });

    const simSurge = devDispatcher.dispatchSimulated('SURGE');
    expect(simSurge.isSimulated).toBe(true);
    expect(simSurge.message.startsWith(SIMULATED_ALERT_PREFIX)).toBe(true);
    expect(notifications[0].title).toContain('【模拟测试】');
    expect(notifications[0].body).toContain('非实盘信号');

    const stored = db.getAlertEvents('2026-11-25', 10);
    expect(stored).toHaveLength(1);
    expect(stored[0].message.startsWith(SIMULATED_ALERT_PREFIX)).toBe(true);

    // 打包生产模式禁止触发模拟告警
    const prodDispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: vi.fn(),
      sendNativeNotification: vi.fn(),
      allowSimulation: false,
    });
    expect(() => prodDispatcher.dispatchSimulated('SHRINK')).toThrow();
  });

  it('retains strong references to native Electron Notification instances until click, close, failed, or retention timeout', () => {
    vi.useFakeTimers();
    const db = createMemoryDb();
    const clickedSymbols: string[] = [];

    const dispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: vi.fn(),
      onNotificationClick: (sym) => clickedSymbols.push(sym),
      allowSimulation: true,
      notificationRetentionMs: 5_000,
    });

    const baseEvent: AlertEventInput = {
      symbol: '600519.SH',
      name: '贵州茅台',
      tradeDate: '2026-11-25',
      minuteIndex: 42,
      direction: 'SURGE',
      slope: 3.6,
      windowMultiple: 1.8,
      cumRatio: 0.12,
      message: '贵州茅台快速放量',
      createdAt: 1764036720000,
    };

    // 1. 弹出后保持强引用；点击触发跳转并释放引用
    dispatcher.dispatch(baseEvent);
    expect(notificationMockState.instances).toHaveLength(1);
    expect(notificationMockState.instances[0].shown).toBe(true);
    expect(dispatcher.getActiveNotificationCount()).toBe(1);

    notificationMockState.instances[0].emit('click');
    expect(clickedSymbols).toEqual(['600519.SH']);
    expect(dispatcher.getActiveNotificationCount()).toBe(0);

    // 2. close 与 failed 事件均正确释放引用
    dispatcher.dispatch({ ...baseEvent, symbol: '300750.SZ', name: '宁德时代' });
    dispatcher.dispatch({ ...baseEvent, symbol: '002594.SZ', name: '比亚迪' });
    expect(dispatcher.getActiveNotificationCount()).toBe(2);

    notificationMockState.instances[1].emit('close');
    expect(dispatcher.getActiveNotificationCount()).toBe(1);
    notificationMockState.instances[2].emit('failed');
    expect(dispatcher.getActiveNotificationCount()).toBe(0);

    // 3. 若系统未派发任何事件，超过兜底保留时长后自动释放防止内存泄漏
    dispatcher.dispatch({ ...baseEvent, symbol: '510300.SH', name: '沪深300ETF' });
    expect(dispatcher.getActiveNotificationCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(dispatcher.getActiveNotificationCount()).toBe(0);

    dispatcher.dispose();
  });

  it('includes trigger-time baseline wording in native notification title only for non-default baseline modes', () => {
    const db = createMemoryDb();
    const notifications: NativeNotificationRequest[] = [];

    const dispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: vi.fn(),
      sendNativeNotification: (req) => notifications.push(req),
      allowSimulation: false,
    });

    const base: AlertEventInput = {
      symbol: 'MARKET_TOTAL',
      name: '沪深两市',
      tradeDate: '2026-11-25',
      minuteIndex: 42,
      direction: 'SURGE',
      slope: 4.5,
      windowMultiple: 1.85,
      cumRatio: 0.16,
      message: '沪深两市快速放量：斜率 +4.50%/分，区间量比 1.85x',
      createdAt: 1764036720000,
    };

    // 1. 默认 prev_day：标题零改动
    dispatcher.dispatch(base);
    expect(notifications[0].title).toBe('⚡ 快速放量 · 沪深两市');

    // 2. 近 5 日同期均值：标题附带触发时口径
    dispatcher.dispatch({
      ...base,
      message: '沪深两市快速放量（较近 5 日同期）：斜率 +4.50%/分，区间量比 1.85x',
    });
    expect(notifications[1].title).toBe('⚡ 快速放量 · 沪深两市（较近 5 日同期）');

    // 3. 样本不足回退：标题附带回退口径
    dispatcher.dispatch({
      ...base,
      direction: 'SHRINK',
      slope: -3.6,
      windowMultiple: 0.55,
      message: '沪深两市快速缩量（基线回退：上一交易日）：斜率 -3.60%/分，区间量比 0.55x',
    });
    expect(notifications[2].title).toBe('📉 快速缩量 · 沪深两市（基线回退：上一交易日）');
  });

  it('dispatches polymorphic threshold alerts with null slope/multiple safely and preserves persisted metadata', () => {
    const db = createMemoryDb();
    const notifications: NativeNotificationRequest[] = [];
    const broadcasts: AlertDispatchPayload[] = [];

    const dispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: (p) => broadcasts.push(p),
      sendNativeNotification: (req) => notifications.push(req),
      allowSimulation: false,
    });

    const milestonePayload = dispatcher.dispatch({
      symbol: 'MARKET_TOTAL',
      name: '沪深两市',
      tradeDate: '2026-12-25',
      minuteIndex: 60,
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
      createdAt: 1798165800000,
    });

    const priceBelowPayload = dispatcher.dispatch({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 62,
      eventType: 'PRICE_BELOW',
      direction: null,
      slope: null,
      windowMultiple: null,
      cumRatio: null,
      ruleKey: '588170.SH:PRICE_BELOW:3.856',
      thresholdMeta: {
        ruleType: 'PRICE_BELOW',
        thresholdValue: 3.856,
        actualValue: 3.85,
        unit: 'PRICE',
        tone: 'down',
      },
      message: '科创半导体ETF价格下破 3.856（当前 3.850）',
      createdAt: 1798165920000,
    });

    expect(milestonePayload.eventType).toBe('MARKET_MILESTONE');
    expect(milestonePayload.slope).toBeNull();
    expect(notifications[0].title).toBe('🎯 里程碑提醒 · 沪深两市');
    expect(notifications[0].body).toContain('10000 亿');

    expect(priceBelowPayload.eventType).toBe('PRICE_BELOW');
    expect(notifications[1].title).toBe('📉 价格 · 价格下破 · 科创半导体ETF');
    expect(notifications[1].body).toContain('3.856');

    expect(broadcasts).toHaveLength(2);
    expect(db.getTriggeredRuleKeys('2026-12-25')).toEqual(
      expect.arrayContaining([
        'MARKET_TOTAL:MARKET_MILESTONE:10000',
        '588170.SH:PRICE_BELOW:3.856',
      ])
    );
  });

  it('dispatches PLUGIN_SIGNAL with minuteIndex=-1 auction tag, invokes onDispatched hook, and isolates PLUGIN: ruleKey hydration', () => {
    const db = new AppDatabase(':memory:');
    const notifications: NativeNotificationRequest[] = [];
    const dispatchedHooks: AlertDispatchPayload[] = [];
    const dispatcher = new AlertDispatcher({
      database: db,
      isMuted: () => false,
      broadcastAlert: () => {},
      sendNativeNotification: (req) => notifications.push(req),
      onDispatched: (payload) => dispatchedHooks.push(payload),
      allowSimulation: false,
    });

    const payload = dispatcher.dispatch({
      symbol: '600519.SH',
      name: '贵州茅台',
      tradeDate: '2026-12-25',
      minuteIndex: -1,
      eventType: 'PLUGIN_SIGNAL',
      direction: null,
      slope: null,
      windowMultiple: null,
      cumRatio: null,
      ruleKey: 'PLUGIN:community.vwap-t-trade:600519.SH:AUCTION_HIGH',
      thresholdMeta: null,
      pluginMeta: {
        pluginId: 'community.vwap-t-trade',
        pluginName: '分时均价线做T提醒',
        tag: '竞价异动',
        tone: 'up',
        chartMarker: { label: '竞买', shape: 'triangleUp', color: '#f85149' },
      },
      message: '集合竞价高开超预期',
      createdAt: 1798161900000,
    });

    expect(payload.eventType).toBe('PLUGIN_SIGNAL');
    expect(payload.minuteIndex).toBe(-1);
    expect(notifications[0].title).toBe('🧩 竞价异动 · 贵州茅台 [09:25]');
    expect(notifications[0].body).toContain('[分时均价线做T提醒]');
    expect(dispatchedHooks).toHaveLength(1);
    expect(dispatchedHooks[0].pluginMeta?.pluginId).toBe('community.vwap-t-trade');
    // 内置阈值规则水合不含 PLUGIN: 键
    expect(db.getTriggeredRuleKeys('2026-12-25')).toEqual([]);
    expect(db.getTriggeredPluginRuleKeys('2026-12-25')).toEqual([
      'PLUGIN:community.vwap-t-trade:600519.SH:AUCTION_HIGH',
    ]);
  });
});
