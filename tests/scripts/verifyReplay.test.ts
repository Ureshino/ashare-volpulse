import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { SETTING_MONITOR_CONFIG } from '../../src/shared/constants';
import type { IntradayBarRow } from '../../src/shared/types';

const tempDirs: string[] = [];
const scriptPath = path.resolve(__dirname, '../../scripts/verify-replay.mjs');

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-verify-replay-'));
  tempDirs.push(dir);
  return path.join(dir, 'replay.sqlite');
}

function seedTradingDay(
  db: AppDatabase,
  tradeDate: string,
  options?: {
    perMinScale?: number;
    surgeRange?: [number, number];
    omitShMinute?: number;
  }
): void {
  const scale = options?.perMinScale ?? 1;
  const symbols = [
    { sym: '000001.SH', base: 2.5e9 },
    { sym: '399106.SZ', base: 3.5e9 },
    { sym: '399001.SZ', base: 2.0e9 },
    { sym: '399006.SZ', base: 1.5e9 },
    { sym: '000680.SH', base: 0.8e9 },
  ];

  for (const { sym, base } of symbols) {
    const auc = base * 2 * scale;
    db.upsertAuctionSnapshot({
      symbol: sym,
      tradeDate,
      openPrice: 3300,
      auctionTurnover: auc,
      capturedAt: shanghaiToTimestampMs(tradeDate, 9, 25, 0),
    });
    let cum = auc;
    const bars: IntradayBarRow[] = [];
    for (let m = 0; m < 240; m++) {
      const surgeMult =
        options?.surgeRange && m >= options.surgeRange[0] && m <= options.surgeRange[1]
          ? 1 + (m - options.surgeRange[0] + 1) * 0.65
          : 1;
      const barTurnover = base * scale * surgeMult;
      cum += barTurnover;
      if (sym === '000001.SH' && options?.omitShMinute === m) {
        continue;
      }
      bars.push({
        symbol: sym,
        tradeDate,
        minuteIndex: m,
        minuteStr: minuteIndexToLabel(m),
        price: 3300 + m * 0.1,
        cumVolume: (m + 1) * 1000,
        cumTurnover: cum,
        barTurnover,
        source: 'tencent',
      });
    }
    db.upsertIntradayBars(bars);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/verify-replay.mjs', () => {
  it('passes offline parity verification under both prev_day and avg_5d baseline modes (including DB config persistence and read-only guard)', () => {
    const dbPath = createTempDbPath();
    const db = new AppDatabase(dbPath);
    try {
      const dates = ['2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25'];
      db.upsertTradingDays(dates.map((date) => ({ date, isOpen: true })));
      seedTradingDay(db, '2026-11-19', { perMinScale: 0.9 });
      seedTradingDay(db, '2026-11-20', { perMinScale: 1.0 });
      seedTradingDay(db, '2026-11-23', { perMinScale: 1.1 });
      seedTradingDay(db, '2026-11-24', { perMinScale: 1.0 });
      seedTradingDay(db, '2026-11-25', { perMinScale: 1.0, surgeRange: [40, 46] });
      // 在库中写入 avg_5d 配置，验证脚本默认读取实盘配置也能正常通过，且可通过 --baseline prev_day 覆写
      db.setSetting(SETTING_MONITOR_CONFIG, {
        ...DEFAULT_MONITOR_CONFIG,
        baselineMode: 'avg_5d',
      });
    } finally {
      db.close();
    }

    // 1. 默认跟随数据库中的 avg_5d 配置
    const avgRaw = execFileSync(
      process.execPath,
      [scriptPath, '--db', dbPath, '--date', '2026-11-25'],
      { encoding: 'utf8', timeout: 30_000 }
    );
    const avgReport = JSON.parse(avgRaw) as {
      baselineMode: string;
      effectiveBaselineMode: string;
      baselineSampleDays: number;
      baselineFallbackToPrevDay: boolean;
      totalStepsExecuted: number;
      offlineParityMatch: boolean;
      allAlertsTaggedReplay: boolean;
      alertEventsUnchanged: boolean;
      lunchBridgeSlopeAvailable: boolean;
      marketTotalAlerts: Array<{ minuteIndex: number; direction: string; message: string }>;
    };
    expect(avgReport.baselineMode).toBe('avg_5d');
    expect(avgReport.effectiveBaselineMode).toBe('avg_5d');
    expect(avgReport.baselineSampleDays).toBe(4);
    expect(avgReport.baselineFallbackToPrevDay).toBe(false);
    expect(avgReport.totalStepsExecuted).toBe(241);
    expect(avgReport.offlineParityMatch).toBe(true);
    expect(avgReport.allAlertsTaggedReplay).toBe(true);
    expect(avgReport.alertEventsUnchanged).toBe(true);
    expect(avgReport.lunchBridgeSlopeAvailable).toBe(true);
    expect(avgReport.marketTotalAlerts.length).toBeGreaterThan(0);
    expect(avgReport.marketTotalAlerts[0].message).toContain('（较近 4 日同期）');

    // 2. 通过 --baseline prev_day 显式校验上一交易日模式
    const prevRaw = execFileSync(
      process.execPath,
      [scriptPath, '--db', dbPath, '--date', '2026-11-25', '--baseline', 'prev_day'],
      { encoding: 'utf8', timeout: 30_000 }
    );
    const prevReport = JSON.parse(prevRaw) as typeof avgReport;
    expect(prevReport.baselineMode).toBe('prev_day');
    expect(prevReport.effectiveBaselineMode).toBe('prev_day');
    expect(prevReport.baselineSampleDays).toBe(1);
    expect(prevReport.baselineFallbackToPrevDay).toBe(false);
    expect(prevReport.offlineParityMatch).toBe(true);
    expect(prevReport.alertEventsUnchanged).toBe(true);
    expect(prevReport.marketTotalAlerts.length).toBeGreaterThan(0);
    expect(prevReport.marketTotalAlerts[0].message).not.toContain('较近');
  }, 45_000);
});
