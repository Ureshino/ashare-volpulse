import { describe, expect, it } from 'vitest';
import {
  buildTruncatedReplayMarketTotalView,
  buildTruncatedReplaySymbolView,
  mapSymbolSnapshotToPluginView,
} from '../../src/shared/pluginDtoMapper';
import { createPluginHelpers } from '../../src/shared/pluginHelpers';
import type { IntradayBarRow, MarketTotalState, SymbolEnergySnapshot } from '../../src/shared/types';

function makeBar(minuteIndex: number, price: number, cumVolume: number, cumTurnover: number): IntradayBarRow {
  return {
    symbol: '600519.SH',
    tradeDate: '2026-12-25',
    minuteIndex,
    minuteStr: `m${minuteIndex}`,
    price,
    cumVolume,
    cumTurnover,
    barTurnover: 1_000_000,
    source: 'tencent',
  };
}

describe('pluginDtoMapper', () => {
  it('maps SymbolEnergySnapshot to isolated ABI DTO stripping internal fields', () => {
    const snap: SymbolEnergySnapshot = {
      symbol: '600519.SH',
      name: '贵州茅台',
      isIndex: false,
      scope: '成分股',
      scopeDetail: 'internal',
      quote: {
        symbol: '600519.SH',
        name: '贵州茅台',
        price: 1520,
        prevClose: 1500,
        open: 1505,
        high: 1525,
        low: 1500,
        changeAmt: 20,
        changePct: 1.33,
        volumeShares: 100_000,
        turnover: 151_500_000,
        tradeDate: '2026-12-25',
        timestampMs: 1798165800000,
        source: 'tencent',
      },
      metrics: null,
      auctionTurnover: 10_000_000,
      prevAuctionTurnover: 9_000_000,
      prevFullDayTurnover: 3_000_000_000,
      todaySeries: [makeBar(0, 1505, 10_000, 15_050_000)],
      prevSeries: [],
      degraded: false,
      degradedReason: 'internal-reason',
    };

    const dto = mapSymbolSnapshotToPluginView(snap) as unknown as Record<string, unknown>;
    expect(dto.symbol).toBe('600519.SH');
    expect('degradedReason' in dto).toBe(false);
    expect('baselineMeta' in dto).toBe(false);
    expect('source' in (dto.quote as Record<string, unknown>)).toBe(false);
    expect((dto.quote as Record<string, unknown>).turnoverCny).toBe(151_500_000);
    expect('source' in ((dto.todaySeries as Array<Record<string, unknown>>)[0])).toBe(false);
  });

  it('strictly prevents look-ahead bias in buildTruncatedReplaySymbolView and buildTruncatedReplayMarketTotalView', () => {
    const helpers = createPluginHelpers();
    const allTodayBars: IntradayBarRow[] = [
      makeBar(0, 10.0, 1000, 10_000),
      makeBar(1, 10.2, 2000, 20_200),
      makeBar(2, 9.8, 3000, 30_000),
      // 未来大暴涨：第 10 分钟冲到 15.0，第 20 分钟跌到 8.0
      makeBar(10, 15.0, 10_000, 140_000),
      makeBar(20, 8.0, 20_000, 220_000),
    ];
    const prevBars: IntradayBarRow[] = [makeBar(239, 10.0, 50_000, 500_000)];

    // stepIndex = 0 (09:25 竞价)：todaySeries 为空，quote 仅含竞价数据
    const step0 = buildTruncatedReplaySymbolView({
      symbol: '600519.SH',
      name: '贵州茅台',
      isIndex: false,
      tradeDate: '2026-12-25',
      timestampMs: 1000,
      allTodayBars,
      todayAuction: { openPrice: 10.1, auctionTurnover: 5000 },
      prevBars,
      prevAuctionTurnover: 4000,
      prevFullDayTurnover: 500_000,
      metrics: null,
      degraded: false,
      stepIndex: 0,
    });
    expect(step0.todaySeries).toEqual([]);
    expect(step0.quote?.price).toBe(10.1);
    expect(step0.quote?.high).toBe(10.1);
    expect(step0.quote?.low).toBe(10.1);
    expect(helpers.calcVwapSeries(step0).every((v) => v === null)).toBe(true);

    // stepIndex = 2 (minuteIndex = 1)：绝对不能看到 minuteIndex=2 (9.8)、10 (15.0)、20 (8.0)
    const step2 = buildTruncatedReplaySymbolView({
      symbol: '600519.SH',
      name: '贵州茅台',
      isIndex: false,
      tradeDate: '2026-12-25',
      timestampMs: 2000,
      allTodayBars,
      todayAuction: { openPrice: 10.1, auctionTurnover: 5000 },
      prevBars,
      prevAuctionTurnover: 4000,
      prevFullDayTurnover: 500_000,
      metrics: null,
      degraded: false,
      stepIndex: 2,
    });
    expect(step2.todaySeries.map((b) => b.minuteIndex)).toEqual([0, 1]);
    expect(step2.quote?.price).toBe(10.2);
    expect(step2.quote?.high).toBe(10.2);
    expect(step2.quote?.low).toBe(10.0);
    expect(step2.quote?.turnoverCny).toBe(20_200);
    const vwap2 = helpers.calcVwapSeries(step2);
    expect(vwap2[1]).toBeCloseTo(10.0, 6);
    expect(vwap2[2]).toBeCloseTo(10.1, 6);
    expect(vwap2[3]).toBeNull();
    expect(vwap2[11]).toBeNull();

    // MarketTotal 同样严格防前视截断
    const marketTotal: MarketTotalState = {
      symbol: 'MARKET_TOTAL',
      name: '沪深两市',
      tradeDate: '2026-12-25',
      prevTradeDate: '2026-12-24',
      cumTurnover: 100e8,
      shTurnover: 45e8,
      szTurnover: 55e8,
      auctionTurnover: 12e8,
      prevAuctionTurnover: 11e8,
      prevFullDayTurnover: 10000e8,
      metrics: null,
      todaySeries: [
        { minuteIndex: 0, cumTurnover: 50e8, barTurnover: 38e8 },
        { minuteIndex: 1, cumTurnover: 100e8, barTurnover: 50e8 },
        { minuteIndex: 5, cumTurnover: 300e8, barTurnover: 40e8 },
      ],
      prevSeries: [],
      degraded: false,
      degradedReason: null,
    };
    expect(buildTruncatedReplayMarketTotalView(marketTotal, 0).todaySeries).toEqual([]);
    expect(
      buildTruncatedReplayMarketTotalView(marketTotal, 2).todaySeries.map((b) => b.minuteIndex)
    ).toEqual([0, 1]);
  });
});
