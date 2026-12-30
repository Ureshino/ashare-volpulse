import { describe, expect, it, vi } from 'vitest';
import { shanghaiToTimestampMs } from '../../src/core';
import type { AuctionSnapshotRow, IntradayBarRow, ProviderId, QuoteSnapshot } from '../../src/shared/types';
import { MinuteBarAggregator } from '../../src/main/scheduler/minuteBarAggregator';
import { createSchedulerMarketStore } from '../../src/main/scheduler/schedulerHelpers';

function makeQuote(params: {
  symbol: string;
  tradeDate: string;
  hh: number;
  mm: number;
  ss: number;
  turnover: number;
  price?: number;
  open?: number;
  source?: ProviderId;
}): QuoteSnapshot {
  return {
    symbol: params.symbol,
    name: params.symbol,
    price: params.price ?? 3500,
    prevClose: 3480,
    open: params.open ?? 3495,
    high: 3520,
    low: 3490,
    changeAmt: 20,
    changePct: 0.57,
    volumeShares: 1_000_000,
    turnover: params.turnover,
    tradeDate: params.tradeDate,
    timestampMs: shanghaiToTimestampMs(params.tradeDate, params.hh, params.mm, params.ss),
    source: params.source ?? 'tencent',
  };
}

describe('MinuteBarAggregator (standalone)', () => {
  it('captures 09:25 auction anchor and persists adjacent minute bars with accurate 1m delta', () => {
    const store = createSchedulerMarketStore();
    const persistedBars: IntradayBarRow[] = [];
    const persistedAuctions: AuctionSnapshotRow[] = [];
    const dirtyDates: string[] = [];

    const aggregator = new MinuteBarAggregator({
      store,
      persistence: {
        upsertIntradayBars: (bars) => persistedBars.push(...bars),
        upsertAuctionSnapshot: (auc) => persistedAuctions.push(auc),
      },
      onDirtyTradeDate: (d) => dirtyDates.push(d),
    });

    const tradeDate = '2026-11-27';

    // 1. 09:25 集合竞价间隙：首次捕获与终态修正更新
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 25, ss: 5, turnover: 4e9, open: 3482 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 25, 5),
      phase: 'AUCTION_GAP',
    });
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 25, ss: 30, turnover: 4.5e9, open: 3482 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 25, 30),
      phase: 'AUCTION_GAP',
    });
    expect(store.todayAuctions.get('000001.SH')).toEqual({ openPrice: 3482, auctionTurnover: 4.5e9 });
    expect(persistedAuctions).toHaveLength(2);
    expect(persistedBars).toHaveLength(0);

    // 2. 09:30:40（minuteIndex 0 进行中）尚不落盘；切入 09:31:10（minuteIndex 1）时闭合落盘 minuteIndex 0
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 30, ss: 40, turnover: 7.5e9 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 30, 40),
      phase: 'MORNING_SESSION',
    });
    expect(persistedBars).toHaveLength(0);

    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 31, ss: 10, turnover: 10.5e9 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 31, 10),
      phase: 'MORNING_SESSION',
    });
    expect(persistedBars).toHaveLength(1);
    expect(persistedBars[0]).toMatchObject({
      symbol: '000001.SH',
      minuteIndex: 0,
      cumTurnover: 7.5e9,
      // minuteIndex 0 减除 09:25 竞价锚点（7.5e9 - 4.5e9 = 3.0e9）
      barTurnover: 3.0e9,
    });

    // 3. 切入 09:32:05（minuteIndex 2）时闭合落盘 minuteIndex 1，按紧邻上一分钟计算 1m 增量
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 32, ss: 5, turnover: 12.0e9 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 32, 5),
      phase: 'MORNING_SESSION',
    });
    expect(persistedBars).toHaveLength(2);
    expect(persistedBars[1]).toMatchObject({
      minuteIndex: 1,
      cumTurnover: 10.5e9,
      barTurnover: 3.0e9,
    });
    expect(dirtyDates.every((d) => d === tradeDate)).toBe(true);
  });

  it('keeps barTurnover as null across missing minute gaps and when minute 0 lacks 09:25 auction anchor', () => {
    const store = createSchedulerMarketStore();
    const persistedBars: IntradayBarRow[] = [];

    const aggregator = new MinuteBarAggregator({
      store,
      persistence: {
        upsertIntradayBars: (bars) => persistedBars.push(...bars),
        upsertAuctionSnapshot: vi.fn(),
      },
    });

    const tradeDate = '2026-11-27';

    // 首分钟缺少 09:25 竞价锚点 → barTurnover 必须为 null（不伪造增量）
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 30, ss: 50, turnover: 8e9 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 30, 50),
      phase: 'MORNING_SESSION',
    });
    // 跳过 09:31..09:34，直接跳到 09:35:20（minuteIndex 5）
    aggregator.ingestSnapshots({
      snapshots: new Map([
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 9, mm: 35, ss: 20, turnover: 25e9 })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 9, 35, 20),
      phase: 'MORNING_SESSION',
    });
    // 冲刷 minuteIndex 5：因缺少紧邻的 minuteIndex 4，barTurnover 必须保持 null
    aggregator.flushAllPendingBars(tradeDate);

    expect(persistedBars).toHaveLength(2);
    expect(persistedBars[0]).toMatchObject({ minuteIndex: 0, cumTurnover: 8e9, barTurnover: null });
    expect(persistedBars[1]).toMatchObject({ minuteIndex: 5, cumTurnover: 25e9, barTurnover: null });
  });

  it('immediately persists 15:00 closing snapshots and blocks 399006.SZ cross-source bar pollution', () => {
    const store = createSchedulerMarketStore();
    store.prevBars.set('399006.SZ', [
      {
        symbol: '399006.SZ',
        tradeDate: '2026-11-26',
        minuteIndex: 0,
        minuteStr: '09:30',
        price: 2200,
        cumVolume: 1000,
        cumTurnover: 1e9,
        barTurnover: 1e9,
        source: 'tencent',
      },
    ]);

    const persistedBars: IntradayBarRow[] = [];
    const aggregator = new MinuteBarAggregator({
      store,
      persistence: {
        upsertIntradayBars: (bars) => persistedBars.push(...bars),
        upsertAuctionSnapshot: vi.fn(),
      },
    });

    const tradeDate = '2026-11-27';
    aggregator.ingestSnapshots({
      snapshots: new Map([
        // 15:00:15 尾盘集合竞价延迟快照映射到 minuteIndex 239 (elapsedSeconds=60) 并立即落盘
        ['000001.SH', makeQuote({ symbol: '000001.SH', tradeDate, hh: 15, mm: 0, ss: 15, turnover: 9e11 })],
        // 399006.SZ 使用与昨日 tencent 不同口径组的 eastmoney 快照 → 不允许写入 intraday_bars
        ['399006.SZ', makeQuote({ symbol: '399006.SZ', tradeDate, hh: 15, mm: 0, ss: 15, turnover: 4e11, source: 'eastmoney' })],
      ]),
      displayTradeDate: tradeDate,
      nowMs: shanghaiToTimestampMs(tradeDate, 15, 0, 15),
      phase: 'AFTERNOON_SESSION',
    });

    expect(persistedBars).toHaveLength(1);
    expect(persistedBars[0].symbol).toBe('000001.SH');
    expect(persistedBars[0].minuteIndex).toBe(239);
    expect(aggregator.getPendingBar('000001.SH')).toBeUndefined();
    // 仍记录最新快照以便看板识别跨源降级，但 intraday_bars 零污染
    expect(store.latestSnapshots.get('399006.SZ')?.source).toBe('eastmoney');
    expect(store.todayBars.get('399006.SZ')).toBeUndefined();
  });
});
