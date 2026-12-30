import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core';
import { AppDatabase } from '../../src/main/storage/database';
import type { IntradayBarRow } from '../../src/shared/types';
import { exportReplayFixtureFromDb, parseExportCli } from '../../scripts/export-replay-fixture.mjs';

const tempDirs: string[] = [];

function createTempSqlite(name = 'test.sqlite'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-export-fixture-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function seedSymbolDay(
  db: AppDatabase,
  symbol: string,
  tradeDate: string,
  opts?: { omitMinutes?: number[] }
): void {
  const omit = new Set(opts?.omitMinutes ?? []);
  const auctionTurnover = 5_000_000_000;
  db.upsertAuctionSnapshot({
    symbol,
    tradeDate,
    openPrice: 100,
    auctionTurnover,
    capturedAt: shanghaiToTimestampMs(tradeDate, 9, 25, 0),
  });
  let cum = auctionTurnover;
  const bars: IntradayBarRow[] = [];
  for (let m = 0; m < 240; m++) {
    const barTurnover = 100_000_000;
    cum += barTurnover;
    if (omit.has(m)) continue;
    bars.push({
      symbol,
      tradeDate,
      minuteIndex: m,
      minuteStr: minuteIndexToLabel(m),
      price: 100 + m * 0.01,
      cumVolume: 10_000 * (m + 1),
      cumTurnover: cum,
      barTurnover,
      source: 'tencent',
    });
  }
  db.upsertIntradayBars(bars);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/export-replay-fixture.mjs', () => {
  it('parses CLI options and validates date format', () => {
    const parsed = parseExportCli([
      '--db',
      'foo.sqlite',
      '--date=2026-11-27',
      '--out',
      'out.json',
      '--allow-missing-representatives',
    ]);
    expect(parsed).toMatchObject({
      help: false,
      dbPath: 'foo.sqlite',
      tradeDate: '2026-11-27',
      outPath: 'out.json',
      allowMissingRepresentatives: true,
    });

    expect(() => parseExportCli(['--date', '2026/11/27'])).toThrow(/日期格式非法/);
  });

  it('rejects missing representative symbols by default instead of substituting user watchlist', () => {
    const dbPath = createTempSqlite();
    const db = new AppDatabase(dbPath);
    try {
      db.upsertTradingDays([
        { date: '2026-11-26', isOpen: true },
        { date: '2026-11-27', isOpen: true },
      ]);
      seedSymbolDay(db, '000001.SH', '2026-11-26');
      seedSymbolDay(db, '399106.SZ', '2026-11-26');
      seedSymbolDay(db, '000001.SH', '2026-11-27');
      seedSymbolDay(db, '399106.SZ', '2026-11-27');
      // 写入一条用户私有自选股，验证默认绝不替换使用
      seedSymbolDay(db, '300750.SZ', '2026-11-26');
      seedSymbolDay(db, '300750.SZ', '2026-11-27');
      db.upsertWatchlistItem({
        symbol: '300750.SZ',
        name: '宁德时代',
        sortOrder: 0,
        alertEnabled: true,
        customThresholdsJson: null,
      });
    } finally {
      db.close();
    }

    expect(() =>
      exportReplayFixtureFromDb({
        dbPath,
        tradeDate: '2026-11-27',
      })
    ).toThrow(/600519\.SH.*510300\.SH/);
  });

  it('exports strictly whitelisted public symbols, preserves gaps verbatim, excludes private tables, and never modifies source DB', () => {
    const dbPath = createTempSqlite();
    const db = new AppDatabase(dbPath);
    try {
      db.upsertTradingDays([
        { date: '2026-11-26', isOpen: true },
        { date: '2026-11-27', isOpen: true },
      ]);
      for (const sym of ['000001.SH', '399106.SZ', '600519.SH', '510300.SH', '300750.SZ']) {
        seedSymbolDay(db, sym, '2026-11-26');
      }
      // 模拟 2026-11-27 真实缺口（缺失 minuteIndex 100、101）
      seedSymbolDay(db, '000001.SH', '2026-11-27', { omitMinutes: [100, 101] });
      seedSymbolDay(db, '399106.SZ', '2026-11-27', { omitMinutes: [100, 101] });
      seedSymbolDay(db, '600519.SH', '2026-11-27');
      seedSymbolDay(db, '510300.SH', '2026-11-27');
      seedSymbolDay(db, '300750.SZ', '2026-11-27');

      db.upsertWatchlistItem({
        symbol: '300750.SZ',
        name: '私有自选',
        sortOrder: 0,
        alertEnabled: true,
        customThresholdsJson: '{"surgeSlopeThreshold":9.9}',
      });
      db.setSetting('monitor_config', { pollingIntervalSec: 5 });
      db.insertAlertEvent({
        symbol: '300750.SZ',
        name: '私有自选',
        tradeDate: '2026-11-27',
        minuteIndex: 50,
        direction: 'SURGE',
        slope: 5,
        windowMultiple: 2,
        cumRatio: 0.3,
        message: 'private alert',
        createdAt: Date.now(),
      });
    } finally {
      db.close();
    }

    const beforeStat = fs.statSync(dbPath);
    const fixture = exportReplayFixtureFromDb({
      dbPath,
      tradeDate: '2026-11-27',
    });
    const afterStat = fs.statSync(dbPath);

    // 源库严格只读未被修改
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).toBe(beforeStat.size);

    // 仅包含白名单公开标的，绝不包含 300750.SZ 及私有数据
    expect(fixture.symbols).toEqual(['000001.SH', '399106.SZ', '600519.SH', '510300.SH']);
    const serialized = JSON.stringify(fixture);
    expect(serialized).not.toContain('300750.SZ');
    expect(serialized).not.toContain('私有自选');
    expect(serialized).not.toContain('private alert');
    expect(serialized).not.toContain('monitor_config');

    // 原始缺口原样保留（240 - 2 = 238 根，不含 minuteIndex 100 和 101）
    const shBars = fixture.intradayBars['2026-11-27']['000001.SH'].rows;
    expect(shBars).toHaveLength(238);
    expect(shBars.some((r) => r[0] === 100 || r[0] === 101)).toBe(false);
  });
});
