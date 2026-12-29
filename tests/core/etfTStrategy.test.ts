import { describe, expect, it } from 'vitest';
import { calculateEtfTNetReturn, evaluateEtfTSignal, openEtfT, settleEtfTDay, summarizeEtfTTrades } from '../../src/core/etfTStrategy';

describe('etfTStrategy', () => {
  it('generates long T signal for a qualifying ETF', () => {
    const signal = evaluateEtfTSignal({ symbol: '588000.SH', minuteIndex: 20, price: 1.05, vwap: 1.04, priceReturn5Pct: 0.3, ownVolumeMultiple: 1.4, marketProjectedSlope5: 0.01, marketRatioPct: 2, state: 'IDLE', availableShares: 1, isEtf: true });
    expect(signal.direction).toBe('LONG_T');
  });
  it('blocks a non ETF and enforces T+1 freeze', () => {
    expect(evaluateEtfTSignal({ symbol: '600519.SH', minuteIndex: 20, price: 1, vwap: 1, priceReturn5Pct: 1, ownVolumeMultiple: 2, marketProjectedSlope5: 1, marketRatioPct: 1, state: 'IDLE', availableShares: 1, isEtf: false }).blockedReason).toContain('ETF');
    const opened = openEtfT({ state: 'IDLE', availableShares: 1, frozenShares: 0, lastTradeDate: '2026-01-01' }, 'LONG_T', '2026-01-01');
    expect(opened.availableShares).toBe(0);
    expect(settleEtfTDay(opened, '2026-01-02').availableShares).toBe(1);
  });
  it('calculates net return and summary', () => {
    expect(calculateEtfTNetReturn('LONG_T', 1, 1.02)).toBeCloseTo(0.0194, 4);
    const result = summarizeEtfTTrades([{ direction: 'LONG_T', openMinuteIndex: 1, closeMinuteIndex: 2, openPrice: 1, closePrice: 1.01, netReturn: 0.0094, reason: 'test' }]);
    expect(result.tradeCount).toBe(1);
    expect(result.winRate).toBe(1);
  });
});
