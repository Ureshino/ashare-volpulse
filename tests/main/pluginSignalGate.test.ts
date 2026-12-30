import { describe, expect, it } from 'vitest';
import {
  buildPluginRuleKey,
  PluginSignalGate,
} from '../../src/main/plugins/pluginSignalGate';
import type { SanitizedPluginSignal } from '../../src/shared/pluginTypes';

function makeSignal(overrides?: Partial<SanitizedPluginSignal>): SanitizedPluginSignal {
  return {
    pluginId: 'community.demo',
    pluginName: '示例',
    symbol: '600519.SH',
    signalKey: 'VWAP_BUY',
    tone: 'up',
    tag: '做T低吸',
    message: '触发低吸',
    cooldownMinutes: 5,
    oncePerDay: false,
    chartMarker: { label: 'T买', shape: 'triangleUp', color: '#f85149' },
    ...overrides,
  };
}

describe('PluginSignalGate', () => {
  it('generates globally isolated ruleKey per (pluginId, symbol, signalKey) and enforces cooldown', () => {
    const gate = new PluginSignalGate();
    gate.resetForTradeDate('2026-12-25');

    const sig1 = makeSignal({ symbol: '600519.SH', signalKey: 'BUY' });
    const sig2 = makeSignal({ symbol: '300750.SZ', signalKey: 'BUY' });

    expect(buildPluginRuleKey('community.demo', '600519.sh', 'BUY')).toBe(
      'PLUGIN:community.demo:600519.SH:BUY'
    );

    const r1 = gate.evaluate(sig1, 1000);
    expect(r1).toEqual({ allowed: true, ruleKey: 'PLUGIN:community.demo:600519.SH:BUY' });

    // 同标的 5 分钟冷却内拦截
    expect(gate.evaluate(sig1, 1000 + 4 * 60_000)).toMatchObject({
      allowed: false,
      reason: 'cooldown',
    });

    // 不同标的即使 signalKey 相同也不冲突
    expect(gate.evaluate(sig2, 1000 + 1000)).toEqual({
      allowed: true,
      ruleKey: 'PLUGIN:community.demo:300750.SZ:BUY',
    });

    // 超过 5 分钟冷却后再次放行
    expect(gate.evaluate(sig1, 1000 + 5 * 60_000)).toMatchObject({ allowed: true });
  });

  it('enforces 60s sliding window (<=5) and daily limit (<=100 with restart hydration), and NEVER locks oncePerDay/cooldown on rate-limited signals', () => {
    const gate = new PluginSignalGate();
    gate.resetForTradeDate('2026-12-25', ['600519.SH:PRICE_ABOVE:1500'], {});

    const baseTime = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) {
      const res = gate.evaluate(
        makeSignal({ signalKey: `K_${i}`, cooldownMinutes: 0 }),
        baseTime + i * 1000
      );
      expect(res.allowed).toBe(true);
    }

    // 第 6 条在 60 秒窗口内触发限流，并且它设置了 oncePerDay: true
    const limitedOnceSig = makeSignal({
      signalKey: 'ONCE_CRITICAL',
      oncePerDay: true,
    });
    const blocked = gate.evaluate(limitedOnceSig, baseTime + 10_000);
    expect(blocked).toMatchObject({ allowed: false, reason: 'rate_limit_window' });

    // 60 秒窗口滑过后，此前被限流的 oncePerDay 信号必须仍然可以正常触发（未被错误锁定！）
    const afterWindow = gate.evaluate(limitedOnceSig, baseTime + 61_000);
    expect(afterWindow.allowed).toBe(true);
    // 真正放行一次后才锁定 oncePerDay
    expect(gate.evaluate(limitedOnceSig, baseTime + 62_000)).toMatchObject({
      allowed: false,
      reason: 'once_per_day',
    });

    // 重启后水合每日已触发 99 条与已有 PLUGIN: 键
    const gate2 = new PluginSignalGate();
    gate2.resetForTradeDate(
      '2026-12-25',
      ['PLUGIN:community.demo:600519.SH:HYDRATED_ONCE', 'NON_PLUGIN_KEY'],
      { 'community.demo': 99 }
    );
    expect(
      gate2.evaluate(makeSignal({ signalKey: 'HYDRATED_ONCE', oncePerDay: true }), baseTime)
    ).toMatchObject({ allowed: false, reason: 'once_per_day' });

    // 第 100 条放行，第 101 条触发每日硬限流
    expect(
      gate2.evaluate(makeSignal({ signalKey: 'DAY_100', cooldownMinutes: 0 }), baseTime)
    ).toMatchObject({ allowed: true });
    expect(
      gate2.evaluate(makeSignal({ signalKey: 'DAY_101', cooldownMinutes: 0 }), baseTime + 1000)
    ).toMatchObject({ allowed: false, reason: 'rate_limit_day' });
    expect(gate2.getDailyCount('community.demo')).toBe(100);
  });
});
