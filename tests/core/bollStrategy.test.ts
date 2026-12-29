import { describe, expect, it } from 'vitest';
import { calculateBollBands, evaluateBollResearch } from '../../src/core/bollStrategy';
describe('BOLL ETF research strategy', () => {
  const closes = Array.from({ length: 20 }, (_, i) => 10 + i * 0.1);
  it('requires a complete 20-day window', () => { expect(calculateBollBands(closes.slice(0, 19))).toBeNull(); });
  it('pauses on expanding-volume lower-band break', () => { const b = calculateBollBands(closes)!; expect(evaluateBollResearch({ closes, currentPrice: b.lower - .01, currentVolume: 200, averageVolume: 100 })?.action).toBe('PAUSE'); });
  it('accumulates on shrinking lower-band retest', () => { const b = calculateBollBands(closes)!; expect(evaluateBollResearch({ closes, currentPrice: b.lower, currentVolume: 50, averageVolume: 100 })?.action).toBe('ACCUMULATE'); });
  it('reduces at upper band', () => { const b = calculateBollBands(closes)!; expect(evaluateBollResearch({ closes, currentPrice: b.upper })?.action).toBe('REDUCE'); });
});
