import { expect, it } from 'vitest';
import { buildIntradayAverageSeries, buildIntradayBandSeries } from '../../src/renderer/src/detail/intradaySeries';
import type { SymbolEnergySnapshot } from '../../src/shared/types';
import { tencentVolumeShares } from '../../src/shared/tencentVolume';

it('科创板新旧腾讯分时均能生成连续均价与乖离线', () => {
  const symbol = '688502.SH';
  const day = { bars: [
    { minuteIndex: 0, price: 420.88, cumVolume: 40570, cumTurnover: 17064173, source: 'tencent' },
    { minuteIndex: 1, price: 419.88, cumVolume: 53096, cumTurnover: 22342339, source: 'tencent' }
  ] };
  day.bars[0].cumVolume *= 100;
  const avg = buildIntradayAverageSeries({ symbol, todaySeries: day.bars } as SymbolEnergySnapshot);
  const bands = buildIntradayBandSeries(avg);
  for (const i of [1,2]) {
    expect(avg[i]).toBeCloseTo(i === 1 ? 17064173/40570 : 22342339/53096);
    expect(bands.upper[i]).toBeGreaterThan(425);
    expect(bands.lower[i]).toBeGreaterThan(415);
  }
  expect(tencentVolumeShares(symbol, 100, 4200000, 420)).toBe(10000);
  expect(tencentVolumeShares(symbol, 1785124, 730858605, 408.42)).toBe(1785124);
});
