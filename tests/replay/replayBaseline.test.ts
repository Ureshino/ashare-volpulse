import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_FIXTURE_SYMBOLS,
  FORBIDDEN_FIXTURE_KEYS,
  computeReplayDayBaseline,
  listReplayFixtureFiles,
  loadReplayFixture,
  type ReplayDayBaseline,
} from './replayFixtureUtils';

const FIXTURES_DIR = path.resolve(__dirname, '../fixtures/replay');
const BASELINES_PATH = path.join(FIXTURES_DIR, 'baselines.json');
const MAX_FIXTURES_TOTAL_BYTES = 1024 * 1024; // 1 MB

interface CommittedBaselinesFile {
  schemaVersion: number;
  baselines: Record<string, ReplayDayBaseline>;
}

function collectObjectKeys(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeys(item, out);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out.add(k);
    collectObjectKeys(v, out);
  }
}

describe('Real Trading Day Replay Baseline Regression', () => {
  const fixtureFiles = listReplayFixtureFiles(FIXTURES_DIR);
  const committed = JSON.parse(fs.readFileSync(BASELINES_PATH, 'utf8')) as CommittedBaselinesFile;

  it('contains at least 2 real trading day fixtures (expansion & contraction) within 1 MB and free of user private data', () => {
    expect(fixtureFiles.length).toBeGreaterThanOrEqual(2);

    let totalBytes = 0;
    let hasExpansionDay = false;
    let hasContractionDay = false;
    let hasDegradedGapDay = false;

    for (const filePath of fixtureFiles) {
      const stat = fs.statSync(filePath);
      totalBytes += stat.size;
      expect(stat.size).toBeLessThan(MAX_FIXTURES_TOTAL_BYTES);

      const rawObj = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      const allKeys = new Set<string>();
      collectObjectKeys(rawObj, allKeys);
      for (const forbidden of FORBIDDEN_FIXTURE_KEYS) {
        expect(allKeys.has(forbidden)).toBe(false);
      }

      const fixture = loadReplayFixture(filePath);
      expect(fixture.schemaVersion).toBe(1);
      expect(fixture.symbols.length).toBeGreaterThanOrEqual(2);
      expect(fixture.symbols).toContain('000001.SH');
      expect(fixture.symbols).toContain('399106.SZ');

      for (const sym of fixture.symbols) {
        expect(ALLOWED_FIXTURE_SYMBOLS.has(sym)).toBe(true);
      }
      for (const rep of fixture.representativeSymbols) {
        expect(ALLOWED_FIXTURE_SYMBOLS.has(rep.symbol)).toBe(true);
      }
      for (const auc of fixture.auctionSnapshots) {
        expect(ALLOWED_FIXTURE_SYMBOLS.has(auc.symbol)).toBe(true);
      }
      for (const bySymbol of Object.values(fixture.intradayBars)) {
        for (const sym of Object.keys(bySymbol)) {
          expect(ALLOWED_FIXTURE_SYMBOLS.has(sym)).toBe(true);
        }
      }

      const baseline = committed.baselines[fixture.tradeDate];
      expect(baseline).toBeDefined();
      const closeCp = baseline.checkpoints.find((c) => c.minuteIndex === 239);
      if (closeCp?.cumRatioPct !== null && closeCp?.cumRatioPct !== undefined) {
        if (closeCp.cumRatioPct >= 5) hasExpansionDay = true;
        if (closeCp.cumRatioPct <= -5) hasContractionDay = true;
      }
      if (baseline.degradedStepsCount > 0) {
        hasDegradedGapDay = true;
      }
    }

    expect(totalBytes).toBeLessThan(MAX_FIXTURES_TOTAL_BYTES);
    expect(hasExpansionDay).toBe(true);
    expect(hasContractionDay).toBe(true);
    expect(hasDegradedGapDay).toBe(true);
  });

  for (const filePath of fixtureFiles) {
    const fileName = path.basename(filePath);

    it(`matches pre-refactor replay baseline exactly for ${fileName}`, () => {
      const fixture = loadReplayFixture(filePath);
      const expected = committed.baselines[fixture.tradeDate];
      expect(expected).toBeDefined();

      const { baseline, memAlertEventsCount, allAlertsTaggedReplay } =
        computeReplayDayBaseline(fixture);

      // 硬不变量：241 步完整跑通、两市精确求和、冷启动 0 告警、回放零落库
      expect(baseline.totalStepsExecuted).toBe(241);
      expect(baseline.marketTotalExactMatchAllSteps).toBe(true);
      expect(baseline.coldStartAlertCount).toBe(0);
      expect(memAlertEventsCount).toBe(0);
      expect(allAlertsTaggedReplay).toBe(true);

      // 与拆分前提交基线逐项比对（含 09:25 竞价、固定关键时点、全天告警列表与缺口降级计数）
      expect(baseline).toEqual(expected);
    });
  }
});
