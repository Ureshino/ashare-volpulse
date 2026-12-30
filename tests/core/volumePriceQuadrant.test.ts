import { describe, expect, it } from 'vitest';
import {
  CLOSE_MINUTE_INDEX,
  VOLUME_PRICE_FLAT_THRESHOLD_PCT,
  classifyPriceDirection,
  computeChangePct,
  evaluateVolumePriceQuadrant,
  resolvePrevClose,
} from '../../src/core/volumePriceQuadrant';

describe('volumePriceQuadrant pure domain engine', () => {
  it('classifies all four quadrants accurately when volume and price signals are both clear', () => {
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: 1.0 })
    ).toBe('EXPANDING_UP');
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: -1.0 })
    ).toBe('EXPANDING_DOWN');
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', changePct: 1.0 })
    ).toBe('SHRINKING_UP');
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', changePct: -1.0 })
    ).toBe('SHRINKING_DOWN');
  });

  it('enforces strict ±0.1% flat price boundaries (inclusive of exactly ±0.1% and 0%)', () => {
    expect(VOLUME_PRICE_FLAT_THRESHOLD_PCT).toBe(0.1);
    expect(classifyPriceDirection(0.1)).toBe('FLAT');
    expect(classifyPriceDirection(-0.1)).toBe('FLAT');
    expect(classifyPriceDirection(0)).toBe('FLAT');
    expect(classifyPriceDirection(0.05)).toBe('FLAT');
    expect(classifyPriceDirection(-0.05)).toBe('FLAT');
    expect(classifyPriceDirection(0.1001)).toBe('UP');
    expect(classifyPriceDirection(-0.1001)).toBe('DOWN');
    expect(classifyPriceDirection(null)).toBe('UNAVAILABLE');
    expect(classifyPriceDirection(undefined)).toBe('UNAVAILABLE');
    expect(classifyPriceDirection(Number.NaN)).toBe('UNAVAILABLE');
    expect(classifyPriceDirection(Number.POSITIVE_INFINITY)).toBe('UNAVAILABLE');

    for (const flatPct of [0.1, -0.1, 0, 0.05, -0.05]) {
      expect(
        evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: flatPct })
      ).toBeNull();
      expect(
        evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', changePct: flatPct })
      ).toBeNull();
    }

    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: 0.1001 })
    ).toBe('EXPANDING_UP');
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', changePct: -0.1001 })
    ).toBe('SHRINKING_DOWN');

    // 真实 A 股/ETF 精确 ±0.1% 价格对在 IEEE 754 浮点计算下仍须严格判为平盘（不得误判涨跌）
    const exactFlatPairs: Array<[number, number]> = [
      [30.03, 30.0],
      [29.97, 30.0],
      [60.06, 60.0],
      [59.94, 60.0],
      [1.001, 1.0],
      [0.999, 1.0],
    ];
    for (const [price, prevClose] of exactFlatPairs) {
      expect(classifyPriceDirection(computeChangePct(price, prevClose))).toBe('FLAT');
      expect(
        evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', price, prevClose })
      ).toBeNull();
      expect(
        evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', price, prevClose })
      ).toBeNull();
    }

    // 紧邻 0.1% 之外的真实最小跳动（如 30.04 / 30.00 = +0.1333%、1.002 / 1.000 = +0.2%）须正常触发象限
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', price: 30.04, prevClose: 30.0 })
    ).toBe('EXPANDING_UP');
    expect(
      evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', price: 0.998, prevClose: 1.0 })
    ).toBe('SHRINKING_DOWN');
  });

  it('returns null for FLAT or UNAVAILABLE volume states', () => {
    expect(evaluateVolumePriceQuadrant({ volumeState: 'FLAT', changePct: 2.5 })).toBeNull();
    expect(evaluateVolumePriceQuadrant({ volumeState: 'FLAT', changePct: -2.5 })).toBeNull();
    expect(evaluateVolumePriceQuadrant({ volumeState: 'UNAVAILABLE', changePct: 2.5 })).toBeNull();
    expect(evaluateVolumePriceQuadrant({ volumeState: null, changePct: 2.5 })).toBeNull();
    expect(evaluateVolumePriceQuadrant({ volumeState: undefined, changePct: -2.5 })).toBeNull();
  });

  it('resolves prevClose strictly from quote.prevClose first, then prevSeries[minuteIndex === 239] only', () => {
    expect(CLOSE_MINUTE_INDEX).toBe(239);

    // 实盘优先采用有效 quote.prevClose
    expect(
      resolvePrevClose({
        quotePrevClose: 3320.5,
        prevSeries: [{ minuteIndex: 239, price: 3300 }],
      })
    ).toBe(3320.5);

    // 无实时快照时仅采信 minuteIndex === 239 收盘价
    expect(
      resolvePrevClose({
        quotePrevClose: null,
        prevSeries: [
          { minuteIndex: 119, price: 3290 },
          { minuteIndex: 239, price: 3300 },
        ],
      })
    ).toBe(3300);

    // 昨日分时缺失 minuteIndex === 239（仅到 238 或 119）绝不拿残缺末点冒充昨收
    expect(
      resolvePrevClose({
        quotePrevClose: null,
        prevSeries: [
          { minuteIndex: 119, price: 3290 },
          { minuteIndex: 238, price: 3300 },
        ],
      })
    ).toBeNull();

    // prevClose <= 0 或非有限数一律判为不可用
    expect(resolvePrevClose({ quotePrevClose: 0, prevSeries: [] })).toBeNull();
    expect(resolvePrevClose({ quotePrevClose: -10, prevSeries: [] })).toBeNull();
    expect(resolvePrevClose({ quotePrevClose: Number.NaN, prevSeries: [] })).toBeNull();
    expect(
      resolvePrevClose({
        quotePrevClose: null,
        prevSeries: [{ minuteIndex: 239, price: 0 }],
      })
    ).toBeNull();
  });

  it('computes quadrant from price and prevClose / prevSeries[239], and returns null when price or prevClose is invalid', () => {
    expect(computeChangePct(10.2, 10.0)).toBeCloseTo(2.0, 6);
    expect(computeChangePct(9.8, 10.0)).toBeCloseTo(-2.0, 6);
    expect(computeChangePct(0, 10.0)).toBeNull();
    expect(computeChangePct(10.0, 0)).toBeNull();
    expect(computeChangePct(null, 10.0)).toBeNull();

    // 静态复盘：quote.prevClose 缺省，但 prevSeries 存在 minuteIndex === 239
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'EXPANDING',
        price: 10.15,
        prevClose: null,
        prevSeries: [
          { minuteIndex: 0, price: 9.8 },
          { minuteIndex: 239, price: 10.0 },
        ],
      })
    ).toBe('EXPANDING_UP');

    // 静态复盘：昨日分时缺 minuteIndex === 239，不得输出象限
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'EXPANDING',
        price: 10.15,
        prevClose: null,
        prevSeries: [{ minuteIndex: 238, price: 10.0 }],
      })
    ).toBeNull();

    // 现价缺失、为 0 或负数时不得输出象限
    for (const invalidPrice of [null, 0, -5, Number.NaN]) {
      expect(
        evaluateVolumePriceQuadrant({
          volumeState: 'EXPANDING',
          price: invalidPrice,
          prevClose: 10.0,
          changePct: 2.0,
        })
      ).toBeNull();
    }

    // quote.prevClose <= 0 且无昨日收盘分钟时，即使携带虚假 changePct 也不得输出象限
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'EXPANDING',
        price: 10.5,
        prevClose: 0,
        changePct: 5.0,
        prevSeries: [],
      })
    ).toBeNull();

    // quote.prevClose <= 0 但 prevSeries 有 239 分钟时，按严格昨收重算而非信任残缺 quote.changePct
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'SHRINKING',
        price: 9.8,
        prevClose: 0,
        changePct: 5.0,
        prevSeries: [{ minuteIndex: 239, price: 10.0 }],
      })
    ).toBe('SHRINKING_DOWN');
  });

  it('suppresses quadrant output when symbol is degraded or global feed is stale', () => {
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'EXPANDING',
        changePct: 2.0,
        degraded: true,
        stale: false,
      })
    ).toBeNull();
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'SHRINKING',
        changePct: -2.0,
        degraded: false,
        stale: true,
      })
    ).toBeNull();
    expect(
      evaluateVolumePriceQuadrant({
        volumeState: 'EXPANDING',
        changePct: 2.0,
        degraded: true,
        stale: true,
      })
    ).toBeNull();
  });
});
