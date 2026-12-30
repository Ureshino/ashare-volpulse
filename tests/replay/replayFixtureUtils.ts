import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ALERT_CONFIG,
  DEFAULT_ENERGY_CONFIG,
  type AlertRuleConfig,
  type EnergyEngineConfig,
} from '../../src/core';
import { DayReplayEngine } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import {
  MARKET_TOTAL_SYMBOL,
  REPLAY_ALERT_PREFIX,
  type CoreIndexSymbol,
} from '../../src/shared/constants';
import type { IntradayBarRow } from '../../src/shared/types';

export const ALLOWED_FIXTURE_SYMBOLS = new Set([
  '000001.SH',
  '399106.SZ',
  '600519.SH',
  '510300.SH',
]);

export const FORBIDDEN_FIXTURE_KEYS = new Set([
  'watchlist',
  'app_settings',
  'settings',
  'alert_events',
  'alerts',
  'apiKey',
  'api_key',
  'credentials',
  'secret',
  'secrets',
  'token',
]);

export const BASELINE_CHECKPOINT_MINUTES = [
  { minuteIndex: 5, label: '09:35' },
  { minuteIndex: 119, label: '11:29' },
  { minuteIndex: 122, label: '13:02' },
  { minuteIndex: 210, label: '14:30' },
  { minuteIndex: 239, label: '14:59' },
] as const;

export type PackedBarTuple =
  | [number, string, number, number, number, number]
  | [number, string, number, number, number, number, string];

export interface ReplayFixtureFile {
  schemaVersion: number;
  tradeDate: string;
  prevTradeDate: string;
  symbols: string[];
  representativeSymbols: Array<{ symbol: string; name: string }>;
  tradingDays: Array<{ date: string; isOpen: boolean }>;
  auctionSnapshots: Array<{
    symbol: string;
    tradeDate: string;
    openPrice: number;
    auctionTurnover: number;
    capturedAt: number;
  }>;
  intradayBars: Record<
    string,
    Record<
      string,
      {
        source: string;
        rows: PackedBarTuple[];
      }
    >
  >;
}

export interface ReplayAuctionBaseline {
  cumTurnover: number | null;
  shTurnover: number | null;
  szTurnover: number | null;
  auctionTurnover: number | null;
  prevAuctionTurnover: number | null;
  degraded: boolean;
  degradedReason: string | null;
}

export interface ReplayCheckpointBaseline {
  minuteIndex: number;
  label: string;
  timeLabel: string;
  degraded: boolean;
  degradedReason: string | null;
  cumTurnover: number | null;
  shTurnover: number | null;
  szTurnover: number | null;
  cumDiff: number | null;
  cumRatio: number | null;
  cumRatioPct: number | null;
  predictedFullDayTurnover: number | null;
  volumeState: string | null;
  slope: number | null;
  windowMultiple: number | null;
  windowDeviationPct: number | null;
}

export interface ReplayAlertBaseline {
  symbol: string;
  direction: 'SURGE' | 'SHRINK';
  minuteIndex: number;
  slope: number;
  windowMultiple: number;
  cumRatio: number;
}

export interface ReplayDayBaseline {
  tradeDate: string;
  prevTradeDate: string;
  symbols: string[];
  totalStepsExecuted: number;
  marketTotalExactMatchAllSteps: boolean;
  lunchBridgeSlopeAvailable: boolean;
  coldStartAlertCount: number;
  degradedStepsCount: number;
  auctionStep: ReplayAuctionBaseline;
  checkpoints: ReplayCheckpointBaseline[];
  alerts: ReplayAlertBaseline[];
}

function roundNum(value: number | null | undefined, digits: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function loadReplayFixture(filePath: string): ReplayFixtureFile {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as ReplayFixtureFile;
}

export function hydrateDatabaseFromFixture(db: AppDatabase, fixture: ReplayFixtureFile): void {
  if (fixture.tradingDays.length > 0) {
    db.upsertTradingDays(fixture.tradingDays);
  }

  const bars: IntradayBarRow[] = [];
  for (const [tradeDate, bySymbol] of Object.entries(fixture.intradayBars)) {
    for (const [symbol, packed] of Object.entries(bySymbol)) {
      for (const row of packed.rows) {
        const [minuteIndex, minuteStr, price, cumVolume, cumTurnover, barTurnover, rowSource] = row;
        bars.push({
          symbol,
          tradeDate,
          minuteIndex,
          minuteStr,
          price,
          cumVolume,
          cumTurnover,
          barTurnover,
          source: rowSource ?? packed.source ?? 'tencent',
        });
      }
    }
  }
  if (bars.length > 0) {
    db.upsertIntradayBars(bars);
  }

  for (const auc of fixture.auctionSnapshots) {
    db.upsertAuctionSnapshot(auc);
  }

  // 仅当样本包含约定公开代表标的（如 600519.SH、510300.SH）时才加入内存自选，绝不含私有自选
  fixture.representativeSymbols.forEach((rep, idx) => {
    db.upsertWatchlistItem({
      symbol: rep.symbol,
      name: rep.name,
      sortOrder: idx,
      alertEnabled: true,
      customThresholdsJson: null,
    });
  });
}

export function computeReplayDayBaseline(
  fixture: ReplayFixtureFile,
  overrides?: {
    energyConfig?: Partial<EnergyEngineConfig>;
    alertConfig?: Partial<AlertRuleConfig>;
  }
): {
  baseline: ReplayDayBaseline;
  memAlertEventsCount: number;
  allAlertsTaggedReplay: boolean;
} {
  const db = new AppDatabase(':memory:');
  try {
    hydrateDatabaseFromFixture(db, fixture);

    const enabledCoreIndices: CoreIndexSymbol[] = ['000001.SH'];
    const engine = new DayReplayEngine({
      database: db,
      tradeDate: fixture.tradeDate,
      stepIntervalMs: 0,
      energyConfig: {
        ...DEFAULT_ENERGY_CONFIG,
        ...(overrides?.energyConfig ?? {}),
      },
      alertConfig: {
        ...DEFAULT_ALERT_CONFIG,
        ...(overrides?.alertConfig ?? {}),
      },
      enabledCoreIndices,
      enabledOptionalIndices: [],
    });

    const frames = engine.computeAllFrames();
    const summary = engine.runAllSteps();

    const frameByStep = new Map(frames.map((f) => [f.stepIndex, f]));
    const auctionFrame = frameByStep.get(0);
    if (!auctionFrame) {
      throw new Error(`样本 ${fixture.tradeDate} 缺少 09:25 竞价帧`);
    }

    const mtAuc = auctionFrame.state.marketTotal;
    const auctionStep: ReplayAuctionBaseline = {
      cumTurnover: roundNum(mtAuc.cumTurnover, 2),
      shTurnover: roundNum(mtAuc.shTurnover, 2),
      szTurnover: roundNum(mtAuc.szTurnover, 2),
      auctionTurnover: roundNum(mtAuc.auctionTurnover, 2),
      prevAuctionTurnover: roundNum(mtAuc.prevAuctionTurnover, 2),
      degraded: mtAuc.degraded,
      degradedReason: mtAuc.degradedReason,
    };

    const checkpoints: ReplayCheckpointBaseline[] = BASELINE_CHECKPOINT_MINUTES.map(
      ({ minuteIndex, label }) => {
        const frame = frameByStep.get(minuteIndex + 1);
        if (!frame) {
          throw new Error(`样本 ${fixture.tradeDate} 缺少 minuteIndex=${minuteIndex} 帧`);
        }
        const mt = frame.state.marketTotal;
        const m = mt.metrics;
        return {
          minuteIndex,
          label,
          timeLabel: frame.timeLabel,
          degraded: mt.degraded,
          degradedReason: mt.degradedReason,
          cumTurnover: roundNum(mt.cumTurnover, 2),
          shTurnover: roundNum(mt.shTurnover, 2),
          szTurnover: roundNum(mt.szTurnover, 2),
          cumDiff: roundNum(m?.cumDiff, 2),
          cumRatio: roundNum(m?.cumRatio, 6),
          cumRatioPct: roundNum(m?.cumRatioPct, 4),
          predictedFullDayTurnover: roundNum(m?.predictedFullDayTurnover, 2),
          volumeState: m?.volumeState ?? null,
          slope: roundNum(m?.slope, 6),
          windowMultiple: roundNum(m?.windowMultiple, 6),
          windowDeviationPct: roundNum(m?.windowDeviationPct, 4),
        };
      }
    );

    const alerts: ReplayAlertBaseline[] = summary.triggeredAlerts
      .filter(
        (a): a is typeof a & { direction: 'SURGE' | 'SHRINK' } =>
          (a.direction === 'SURGE' || a.direction === 'SHRINK') &&
          (a.symbol === MARKET_TOTAL_SYMBOL || ALLOWED_FIXTURE_SYMBOLS.has(a.symbol))
      )
      .map((a) => ({
        symbol: a.symbol,
        direction: a.direction,
        minuteIndex: a.minuteIndex,
        slope: roundNum(a.slope, 6) ?? 0,
        windowMultiple: roundNum(a.windowMultiple, 6) ?? 0,
        cumRatio: roundNum(a.cumRatio, 6) ?? 0,
      }));

    const allAlertsTaggedReplay = summary.triggeredAlerts.every(
      (a) => a.isReplay === true && a.message.startsWith(REPLAY_ALERT_PREFIX)
    );
    const memAlertEventsCount = db.getAlertEvents(undefined, 10).length;

    return {
      baseline: {
        tradeDate: summary.tradeDate,
        prevTradeDate: summary.prevTradeDate ?? '',
        symbols: [...fixture.symbols],
        totalStepsExecuted: summary.totalStepsExecuted,
        marketTotalExactMatchAllSteps: summary.marketTotalExactMatchAllSteps,
        lunchBridgeSlopeAvailable: summary.lunchBridgeSlopeAvailable,
        coldStartAlertCount: summary.coldStartAlertCount,
        degradedStepsCount: summary.degradedStepsCount,
        auctionStep,
        checkpoints,
        alerts,
      },
      memAlertEventsCount,
      allAlertsTaggedReplay,
    };
  } finally {
    db.close();
  }
}

export function listReplayFixtureFiles(fixturesDir: string): string[] {
  return fs
    .readdirSync(fixturesDir)
    .filter((f) => f.endsWith('.fixture.json'))
    .sort()
    .map((f) => path.join(fixturesDir, f));
}
