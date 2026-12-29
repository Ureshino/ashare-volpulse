import { describe, expect, it } from 'vitest';
import { classifyPriceDirection, evaluateVolumePriceQuadrant, resolvePrevClose } from '../../src/core/volumePriceQuadrant';

describe('volume price quadrant', () => {
  it('combines volume and price directions', () => {
    expect(evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: 1 })).toBe('EXPANDING_UP');
    expect(evaluateVolumePriceQuadrant({ volumeState: 'SHRINKING', changePct: -1 })).toBe('SHRINKING_DOWN');
  });
  it('suppresses flat, stale and degraded signals', () => {
    expect(classifyPriceDirection(0.1)).toBe('FLAT');
    expect(evaluateVolumePriceQuadrant({ volumeState: 'EXPANDING', changePct: 1, stale: true })).toBeNull();
    expect(evaluateVolumePriceQuadrant({ volumeState: 'FLAT', changePct: 1 })).toBeNull();
  });
  it('uses only the last minute of previous series as fallback close', () => {
    expect(resolvePrevClose({ prevSeries: [{ minuteIndex: 120, price: 10 }, { minuteIndex: 239, price: 11 }] })).toBe(11);
    expect(resolvePrevClose({ prevSeries: [{ minuteIndex: 120, price: 10 }] })).toBeNull();
  });
});
