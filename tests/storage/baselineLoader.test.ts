import { afterEach, describe, expect, it } from 'vitest';
import { minuteIndexToLabel } from '../../src/core';
import {
  loadMarketTotalMultiDayBaseline,
  loadSymbolMultiDayBaseline,
} from '../../src/main/storage/baselineLoader';
import { AppDatabase } from '../../src/main/storage/database';
import type { IntradayBarRow } from '../../src/shared/types';

const openDbs: AppDatabase[] = [];

function createMemoryDb(): AppDatabase {
  const db = new AppDatabase(':memory:');
  openDbs.push(db);
  return db;
}

function seedSymbolDay(
  db: AppDatabase,
  symbol: string,
  tradeDate: string,
  perMin: number,
  options?: {
    source?: string;
    barCount?: number;
    omitMinutes?: number[];
    auctionTurnover?: number | null;
    overrideSourceAt?: { minuteIndex: number; source: string };
  }
): void {
  const count = options?.barCount ?? 240;
  const omitted = new Set(options?.omitMinutes ?? []);
  const src = options?.source ?? 'tencent';
  const bars: IntradayBarRow[] = [];
  let cum = 0;
  for (let m = 0; m < count; m++) {
    cum += perMin;
    if (omitted.has(m)) continue;
    bars.push({
      symbol,
      tradeDate,
      minuteIndex: m,
      minuteStr: minuteIndexToLabel(m),
      price: 3300 + m * 0.1,
      cumVolume: (m + 1) * 1000,
      cumTurnover: cum,
      barTurnover: perMin,
      source:
        options?.overrideSourceAt && options.overrideSourceAt.minuteIndex === m
          ? options.overrideSourceAt.source
          : src,
    });
  }
  db.upsertIntradayBars(bars);
  if (options?.auctionTurnover !== undefined && options.auctionTurnover !== null) {
    db.upsertAuctionSnapshot({
      symbol,
      tradeDate,
      openPrice: 3300,
      auctionTurnover: options.auctionTurnover,
      capturedAt: Date.now(),
    });
  }
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('baselineLoader', () => {
  it('loads latest 5 complete days for a symbol, handles 3-day & 1-day fallback, and nullifies auction when any sample lacks auction', () => {
    const db = createMemoryDb();
    // 写入 6 个完整日 + 1 个残缺日
    seedSymbolDay(db, '000001.SH', '2026-11-16', 500, { auctionTurnover: 100 }); // 最早，超出 5 日
    seedSymbolDay(db, '000001.SH', '2026-11-17', 80, { auctionTurnover: 20 });
    seedSymbolDay(db, '000001.SH', '2026-11-18', 90, { auctionTurnover: 25 });
    seedSymbolDay(db, '000001.SH', '2026-11-19', 100, { auctionTurnover: 30 });
    seedSymbolDay(db, '000001.SH', '2026-11-20', 110, { auctionTurnover: 35 });
    seedSymbolDay(db, '000001.SH', '2026-11-23', 120, { auctionTurnover: 40 });
    seedSymbolDay(db, '000001.SH', '2026-11-24', 999, { barCount: 180, auctionTurnover: 50 }); // 残缺日

    const full5 = loadSymbolMultiDayBaseline(db, '000001.SH', '2026-11-25');
    expect(full5).not.toBeNull();
    expect(full5!.sampleDays).toBe(5);
    expect(full5!.sampleDates).toEqual([
      '2026-11-23',
      '2026-11-20',
      '2026-11-19',
      '2026-11-18',
      '2026-11-17',
    ]);
    expect(full5!.bars[0].cumTurnover).toBeCloseTo(100, 6);
    expect(full5!.auctionTurnover).toBeCloseTo(30, 6);

    // 仅 3 个完整日（2026-11-19 之前只有 16/17/18）
    const only3 = loadSymbolMultiDayBaseline(db, '000001.SH', '2026-11-19');
    expect(only3).not.toBeNull();
    expect(only3!.sampleDays).toBe(3);

    // 仅 1 个完整日（2026-11-17 之前只有 16）→ 不足 2 日返回 null
    const only1 = loadSymbolMultiDayBaseline(db, '000001.SH', '2026-11-17');
    expect(only1).toBeNull();

    // 任一样本日缺少 09:25 竞价记录时均值竞价锚点置为 null
    seedSymbolDay(db, '399001.SZ', '2026-11-20', 100, { auctionTurnover: 20 });
    seedSymbolDay(db, '399001.SZ', '2026-11-23', 120, { auctionTurnover: null });
    const missingAuc = loadSymbolMultiDayBaseline(db, '399001.SZ', '2026-11-25');
    expect(missingAuc).not.toBeNull();
    expect(missingAuc!.sampleDays).toBe(2);
    expect(missingAuc!.auctionTurnover).toBeNull();
    expect(missingAuc!.bars[0].barTurnover).toBeNull();
  });

  it('requires both 000001.SH and 399106.SZ complete 240-min bars for MARKET_TOTAL', () => {
    const db = createMemoryDb();
    // 11-24 单边残缺（深市缺 1 分钟），11-23 与 11-20 双边完整
    seedSymbolDay(db, '000001.SH', '2026-11-24', 500, { auctionTurnover: 50 });
    seedSymbolDay(db, '399106.SZ', '2026-11-24', 700, { omitMinutes: [100], auctionTurnover: 70 });

    seedSymbolDay(db, '000001.SH', '2026-11-23', 400, { auctionTurnover: 40 });
    seedSymbolDay(db, '399106.SZ', '2026-11-23', 600, { auctionTurnover: 60 });

    seedSymbolDay(db, '000001.SH', '2026-11-20', 600, { auctionTurnover: 60 });
    seedSymbolDay(db, '399106.SZ', '2026-11-20', 800, { auctionTurnover: 80 });

    const mt = loadMarketTotalMultiDayBaseline(db, '2026-11-25');
    expect(mt).not.toBeNull();
    expect(mt!.sampleDays).toBe(2);
    expect(mt!.sampleDates).toEqual(['2026-11-23', '2026-11-20']);
    expect(mt!.bars[0].cumTurnover).toBeCloseTo(1200, 6);
    expect(mt!.auctionTurnover).toBeCloseTo(120, 6);
  });

  it('scans past >5 cross-source days for 399006.SZ to find same-source complete days and rejects mixed/unknown source', () => {
    const db = createMemoryDb();
    // 较早的 2 个 tx_sina 完整日（tencent + sina）
    seedSymbolDay(db, '399006.SZ', '2026-11-11', 100, { source: 'tencent' });
    seedSymbolDay(db, '399006.SZ', '2026-11-12', 120, { source: 'sina' });
    // 1 个混源完整日（第 10 分钟为 eastmoney）→ 必须排除
    seedSymbolDay(db, '399006.SZ', '2026-11-13', 999, {
      source: 'tencent',
      overrideSourceAt: { minuteIndex: 10, source: 'eastmoney' },
    });
    // 最近连续 5 个 eastmoney 异源完整日
    for (const d of ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24']) {
      seedSymbolDay(db, '399006.SZ', d, 300, { source: 'eastmoney' });
    }

    // 未提供 requiredCybScopeGroup 时严禁混算
    expect(loadSymbolMultiDayBaseline(db, '399006.SZ', '2026-11-25')).toBeNull();

    // 当日为 tx_sina 口径组时，应越过最近 5 个 eastmoney 日与混源日，精确命中 11-12 与 11-11
    const txBaseline = loadSymbolMultiDayBaseline(db, '399006.SZ', '2026-11-25', {
      requiredCybScopeGroup: 'tx_sina',
    });
    expect(txBaseline).not.toBeNull();
    expect(txBaseline!.sampleDays).toBe(2);
    expect(txBaseline!.sampleDates).toEqual(['2026-11-12', '2026-11-11']);
    expect(txBaseline!.bars[0].cumTurnover).toBeCloseTo(110, 6);

    // 当日为 em_hithink 口径组时，应取最近 5 个 eastmoney 日
    const emBaseline = loadSymbolMultiDayBaseline(db, '399006.SZ', '2026-11-25', {
      requiredCybScopeGroup: 'em_hithink',
    });
    expect(emBaseline).not.toBeNull();
    expect(emBaseline!.sampleDays).toBe(5);
    expect(emBaseline!.bars[0].cumTurnover).toBeCloseTo(300, 6);
  });
});
