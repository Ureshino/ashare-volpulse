import { describe, expect, it } from 'vitest';
import { createPluginHelpers } from '../../src/shared/pluginHelpers';
import type { PluginSymbolView } from '../../src/shared/pluginTypes';

function makeSymbolView(overrides?: Partial<PluginSymbolView>): PluginSymbolView {
  return {
    symbol: '600519.SH',
    name: '贵州茅台',
    isIndex: false,
    quote: {
      price: 1530,
      prevClose: 1500,
      open: 1510,
      high: 1535,
      low: 1505,
      changeAmt: 30,
      changePct: 2.0,
      volumeShares: 200_000,
      turnoverCny: 304_000_000,
      tradeDate: '2026-12-25',
      timestampMs: 1798165800000,
    },
    metrics: {
      minuteIndex: 10,
      elapsedSeconds: 60,
      todayCumTurnoverCny: 304_000_000,
      baselineAlignedCumTurnoverCny: 250_000_000,
      cumDiffCny: 54_000_000,
      cumRatio: 0.216,
      cumRatioPct: 21.6,
      predictedFullDayTurnoverCny: 4_000_000_000,
      volumeState: 'EXPANDING',
      slope: 3.5,
      windowMultiple: 1.6,
      windowDeviationPct: 60,
      slopeWindow: 5,
    },
    auctionTurnoverCny: 10_000_000,
    prevAuctionTurnoverCny: 9_000_000,
    prevFullDayTurnoverCny: 3_500_000_000,
    todaySeries: [
      {
        minuteIndex: 0,
        minuteLabel: '09:30',
        price: 1510,
        cumVolumeShares: 0, // 零成交量：VWAP 必须返回 null
        cumTurnoverCny: 0,
        barTurnoverCny: null,
      },
      {
        minuteIndex: 1,
        minuteLabel: '09:31',
        price: 1520,
        cumVolumeShares: 100_000,
        cumTurnoverCny: 151_500_000,
        barTurnoverCny: 151_500_000,
      },
      {
        minuteIndex: 2,
        minuteLabel: '09:32',
        price: 1530,
        cumVolumeShares: 200_000,
        cumTurnoverCny: 304_000_000,
        barTurnoverCny: 152_500_000,
      },
    ],
    prevSeries: [
      {
        minuteIndex: 239,
        minuteLabel: '14:59',
        price: 1500,
        cumVolumeShares: 2_000_000,
        cumTurnoverCny: 3_500_000_000,
        barTurnoverCny: 10_000_000,
      },
    ],
    degraded: false,
    ...overrides,
  };
}

describe('pluginHelpers', () => {
  const helpers = createPluginHelpers();

  it('maps minuteIndex and slotIndex safely without throwing on out-of-range inputs', () => {
    expect(helpers.minuteIndexToLabel(-1)).toBe('09:25');
    expect(helpers.minuteIndexToLabel(0)).toBe('09:30');
    expect(helpers.minuteIndexToLabel(119)).toBe('11:29');
    expect(helpers.minuteIndexToLabel(120)).toBe('13:00');
    expect(helpers.minuteIndexToLabel(239)).toBe('14:59');
    expect(helpers.minuteIndexToLabel(-2)).toBe('');
    expect(helpers.minuteIndexToLabel(240)).toBe('');
    expect(helpers.minuteIndexToLabel(999)).toBe('');
    expect(helpers.minuteIndexToLabel(1.5)).toBe('');

    expect(helpers.slotIndexToLabel(0)).toBe('09:25');
    expect(helpers.slotIndexToLabel(1)).toBe('09:30');
    expect(helpers.slotIndexToLabel(120)).toBe('11:29');
    expect(helpers.slotIndexToLabel(121)).toBe('13:00');
    expect(helpers.slotIndexToLabel(239)).toBe('14:58');
    expect(helpers.slotIndexToLabel(240)).toBe('15:00');
    expect(helpers.slotIndexToLabel(-1)).toBe('');
    expect(helpers.slotIndexToLabel(241)).toBe('');
  });

  it('computes 241-slot VWAP keeping slot 0 and zero-volume slots null (never zero)', () => {
    const vwap = helpers.calcVwapSeries(makeSymbolView());
    expect(vwap).toHaveLength(241);
    expect(vwap[0]).toBeNull();
    expect(vwap[1]).toBeNull(); // minuteIndex 0 has cumVolumeShares = 0
    expect(vwap[2]).toBeCloseTo(1515, 6);
    expect(vwap[3]).toBeCloseTo(1520, 6);
    expect(vwap[4]).toBeNull();
  });

  it('computes rolling MA skipping slot 0 and returning null when window contains null', () => {
    const input = [999, 10, 20, 30, null, 50, 60];
    expect(helpers.calcMa(input, 2)).toEqual([null, null, 15, 25, null, null, 55]);
    expect(helpers.calcMa(input, 0)).toEqual([null, null, null, null, null, null, null]);
  });

  it('formats turnover across magnitudes and computes volume-price quadrant via core logic', () => {
    expect(helpers.formatTurnover(null)).toBe('—');
    expect(helpers.formatTurnover(1.28e12)).toBe('1.28万亿');
    expect(helpers.formatTurnover(864.5e8)).toBe('864.5亿');
    expect(helpers.formatTurnover(58_200_000)).toBe('5,820万');
    expect(helpers.formatTurnover(9500)).toBe('9500元');

    expect(helpers.calcVolumePriceQuadrant(makeSymbolView())).toBe('EXPANDING_UP');
    expect(helpers.calcVolumePriceQuadrant(makeSymbolView({ degraded: true }))).toBeNull();
  });
});
