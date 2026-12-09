import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MINUTE_KLINE_PERIOD,
  INTRADAY_REFERENCE_MA_WINDOWS,
  KLINE_MA_WINDOWS,
  buildKlineMaSeries,
  computeKlineMa,
  isValidKlinePeriod,
  isValidMinutePeriod,
  klinePeriodLabel,
  lastMaValue,
  pickIntradayMaSeries,
  resolveKlineZoomStart,
  type KlineBarRow,
} from '../../src/shared/kline';

function makeBars(closes: number[]): KlineBarRow[] {
  return closes.map((close, index) => ({
    time: `2026-11-${String(index + 1).padStart(2, '0')}`,
    open: close,
    close,
    high: close,
    low: close,
    volume: 1000,
    amount: null,
  }));
}

describe('kline period guards & labels', () => {
  it('accepts only day + the five minute periods', () => {
    expect(isValidKlinePeriod('day')).toBe(true);
    expect(isValidKlinePeriod('m5')).toBe(true);
    expect(isValidKlinePeriod('m120')).toBe(true);
    expect(isValidKlinePeriod('m1')).toBe(false);
    expect(isValidKlinePeriod('week')).toBe(false);
    expect(isValidKlinePeriod(null)).toBe(false);
  });

  it('rejects day and unknown values for the minute-only guard', () => {
    expect(isValidMinutePeriod('day')).toBe(false);
    expect(isValidMinutePeriod('m15')).toBe(true);
    expect(isValidMinutePeriod(15)).toBe(false);
  });

  it('labels every period', () => {
    expect(klinePeriodLabel('day')).toBe('日K');
    expect(klinePeriodLabel('m5')).toBe('5分');
    expect(klinePeriodLabel('m15')).toBe('15分');
    expect(klinePeriodLabel('m30')).toBe('30分');
    expect(klinePeriodLabel('m60')).toBe('60分');
    expect(klinePeriodLabel('m120')).toBe('120分');
  });

  it('defaults the minute mode to 15 分', () => {
    expect(DEFAULT_MINUTE_KLINE_PERIOD).toBe('m15');
  });
});

describe('computeKlineMa', () => {
  it('leaves the first window-1 points null (no partial-window average)', () => {
    const bars = makeBars([1, 2, 3, 4, 5]);
    const values = computeKlineMa(bars, 3);
    expect(values.slice(0, 2)).toEqual([null, null]);
    expect(values[2]).toBe(2);
    expect(values[3]).toBe(3);
    expect(values[4]).toBe(4);
  });

  it('keeps every point null when samples are fewer than the window', () => {
    const values = computeKlineMa(makeBars([10, 20]), 7);
    expect(values).toEqual([null, null]);
  });

  it('rounds to 3 decimals to avoid float noise in legends', () => {
    const bars = makeBars([10.111, 10.222, 10.333]);
    const values = computeKlineMa(bars, 3);
    expect(values[2]).toBe(10.222);
  });

  it('keeps a null hole when a close in the window is invalid', () => {
    const bars = makeBars([10, 11, 12, 13]);
    bars[1].close = Number.NaN;
    const values = computeKlineMa(bars, 3);
    // 索引 2 的窗口含 NaN → 必须为 null；索引 3 的窗口含 NaN → 也必须为 null
    expect(values[2]).toBeNull();
    expect(values[3]).toBeNull();
  });

  it('rejects non-positive windows defensively', () => {
    expect(computeKlineMa(makeBars([1, 2, 3]), 0)).toEqual([null, null, null]);
    expect(computeKlineMa(makeBars([1, 2, 3]), 2.5)).toEqual([null, null, null]);
  });
});

describe('buildKlineMaSeries & lastMaValue', () => {
  it('builds exactly the 7/15/20/55/60/233 windows in order', () => {
    const series = buildKlineMaSeries(makeBars([1, 2, 3]));
    expect(series.map((s) => s.window)).toEqual([...KLINE_MA_WINDOWS]);
    expect(series).toHaveLength(6);
    expect(series.map((s) => s.window)).toEqual([7, 15, 20, 55, 60, 233]);
  });

  it('narrows the six curves down to the four intraday reference lines', () => {
    const series = buildKlineMaSeries(makeBars([1, 2, 3]));
    expect(pickIntradayMaSeries(series).map((s) => s.window)).toEqual([7, 15, 55, 233]);
    expect([...INTRADAY_REFERENCE_MA_WINDOWS]).toEqual([7, 15, 55, 233]);
  });

  it('returns null for MA233 when only a short history is available', () => {
    const series = buildKlineMaSeries(makeBars(Array.from({ length: 100 }, (_v, i) => i + 1)));
    const ma233 = series.find((s) => s.window === 233);
    expect(ma233).toBeDefined();
    expect(ma233?.values.every((v) => v === null)).toBe(true);
    expect(lastMaValue(ma233!)).toBeNull();
  });

  it('returns the newest non-null value for a long history', () => {
    const closes = Array.from({ length: 240 }, (_v, i) => 10 + i * 0.01);
    const series = buildKlineMaSeries(makeBars(closes));
    const ma233 = series.find((s) => s.window === 233)!;
    const value = lastMaValue(ma233);
    expect(value).not.toBeNull();
    expect(value).toBeGreaterThan(10);
  });
});

describe('resolveKlineZoomStart', () => {
  it('shows the last 120 bars for daily and the last 50 bars for every minute period', () => {
    // 日K 320 根：视窗 120 根 → start = 100 - 120/320*100 = 62.5
    expect(resolveKlineZoomStart('day', 320)).toBe(62.5);
    // 分钟周期统一 50 根视窗：800 根 → 100 - 50/800*100 = 93.75
    expect(resolveKlineZoomStart('m5', 800)).toBe(93.75);
    expect(resolveKlineZoomStart('m15', 800)).toBe(93.75);
    expect(resolveKlineZoomStart('m30', 800)).toBe(93.75);
    expect(resolveKlineZoomStart('m60', 800)).toBe(93.75);
    // 120分 484 根：视窗仍是 50 根 → 100 - 50/484*100 = 89.67
    expect(resolveKlineZoomStart('m120', 484)).toBe(89.67);
  });

  it('falls back to showing everything when history is shorter than the default window', () => {
    expect(resolveKlineZoomStart('day', 120)).toBe(0);
    expect(resolveKlineZoomStart('day', 5)).toBe(0);
    expect(resolveKlineZoomStart('m15', 40)).toBe(0);
    expect(resolveKlineZoomStart('m5', 50)).toBe(0);
    expect(resolveKlineZoomStart('m120', 30)).toBe(0);
  });

  it('never returns an invalid value for empty or broken inputs', () => {
    expect(resolveKlineZoomStart('day', 0)).toBe(0);
    expect(resolveKlineZoomStart('day', -3)).toBe(0);
    expect(resolveKlineZoomStart('day', Number.NaN)).toBe(0);
  });
});
