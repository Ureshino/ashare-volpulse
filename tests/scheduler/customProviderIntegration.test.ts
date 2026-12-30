import { describe, expect, it, vi } from 'vitest';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core/tradingClock';
import {
  CustomHttpProvider,
  HithinkProvider,
  ProviderRequestError,
  type MarketDataProvider,
} from '../../src/main/providers';
import { PollingScheduler } from '../../src/main/scheduler';
import { DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG } from '../../src/main/storage/customProviderSettingsStore';
import { AppDatabase } from '../../src/main/storage/database';
import type {
  CustomHttpProviderConfig,
  IntradayBarRow,
  IntradayDayData,
  ProviderId,
  QuoteSnapshot,
  TickerSearchResult,
  TradingDayRow,
} from '../../src/shared/types';

function makeDay(symbol: string, tradeDate: string, barCount: number, source: ProviderId): IntradayDayData {
  const auctionTurnover = 10_000_000;
  let cum = auctionTurnover;
  const bars: IntradayBarRow[] = [];
  for (let m = 0; m < barCount; m++) {
    cum += 5_000_000;
    bars.push({
      symbol,
      tradeDate,
      minuteIndex: m,
      minuteStr: minuteIndexToLabel(m),
      price: 3500 + m * 0.1,
      cumVolume: 1_000_000 + m * 1000,
      cumTurnover: cum,
      barTurnover: 5_000_000,
      source,
    });
  }
  return {
    symbol,
    tradeDate,
    prevClose: 3500,
    auction: { openPrice: 3500, auctionTurnover },
    bars,
    source,
  };
}

function makeSnapshot(symbol: string, tradeDate: string, tsMs: number, source: ProviderId, turnover = 200_000_000): QuoteSnapshot {
  return {
    symbol,
    name: symbol,
    price: 3510,
    prevClose: 3500,
    open: 3500,
    high: 3515,
    low: 3498,
    changeAmt: 10,
    changePct: 0.29,
    volumeShares: 1_000_000,
    turnover,
    tradeDate,
    timestampMs: tsMs,
    source,
  };
}

function makeBuiltinProvider(id: ProviderId, tradeDate: string, prevDate: string, tsMs: number): MarketDataProvider {
  return {
    id,
    fetchBatchSnapshots: vi.fn(async (symbols) => {
      const m = new Map<string, QuoteSnapshot>();
      for (const s of symbols) {
        m.set(s, makeSnapshot(s, tradeDate, tsMs, id));
      }
      return m;
    }),
    fetchIntradayMinutes: vi.fn(async (symbol) => [
      makeDay(symbol, tradeDate, 30, id),
      makeDay(symbol, prevDate, 240, id),
    ]),
    searchTickers: vi.fn(async (): Promise<TickerSearchResult[]> => [
      { symbol: '600519.SH', ticker: '600519', name: `${id}-茅台`, exchange: 'SH', assetType: 'STOCK', source: id },
    ]),
    healthCheck: vi.fn(async () => ({ provider: id, ok: true, latencyMs: 10, error: null })),
  };
}

function makeCustomMock(
  tradeDate: string,
  prevDate: string,
  tsMs: number,
  configRef: { current: CustomHttpProviderConfig }
): CustomHttpProvider & {
  fetchBatchSnapshots: ReturnType<typeof vi.fn>;
  fetchIntradayMinutes: ReturnType<typeof vi.fn>;
  fetchTradingDays: ReturnType<typeof vi.fn>;
  searchTickers: ReturnType<typeof vi.fn>;
  healthCheck: ReturnType<typeof vi.fn>;
} {
  const provider = new CustomHttpProvider({
    getConfig: () => configRef.current,
    getToken: () => null,
  });
  Object.assign(provider, {
    fetchBatchSnapshots: vi.fn(async (symbols: readonly string[]) => {
      const m = new Map<string, QuoteSnapshot>();
      for (const s of symbols) {
        m.set(s, makeSnapshot(s, tradeDate, tsMs, 'custom', 300_000_000));
      }
      return m;
    }),
    fetchIntradayMinutes: vi.fn(async (symbol: string) => [
      makeDay(symbol, tradeDate, 30, 'custom'),
      makeDay(symbol, prevDate, 240, 'custom'),
    ]),
    fetchTradingDays: vi.fn(async (): Promise<TradingDayRow[]> => [
      { date: prevDate, isOpen: true },
      { date: tradeDate, isOpen: true },
    ]),
    searchTickers: vi.fn(async (): Promise<TickerSearchResult[]> => [
      { symbol: '600519.SH', ticker: '600519', name: 'custom-茅台', exchange: 'SH', assetType: 'STOCK', source: 'custom' },
    ]),
    healthCheck: vi.fn(async () => ({ provider: 'custom' as const, ok: true, latencyMs: 5, error: null })),
  });
  return provider as CustomHttpProvider & {
    fetchBatchSnapshots: ReturnType<typeof vi.fn>;
    fetchIntradayMinutes: ReturnType<typeof vi.fn>;
    fetchTradingDays: ReturnType<typeof vi.fn>;
    searchTickers: ReturnType<typeof vi.fn>;
    healthCheck: ReturnType<typeof vi.fn>;
  };
}

describe('PollingScheduler custom HTTP provider integration', () => {
  const tradeDate = '2026-11-24';
  const prevDate = '2026-11-23';
  const nowMs = shanghaiToTimestampMs(tradeDate, 10, 0, 30);

  it('keeps default builtin behavior untouched when custom provider is disabled', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const configRef = { current: { ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG, enabled: false } };
      const tx = makeBuiltinProvider('tencent', tradeDate, prevDate, nowMs);
      const sina = makeBuiltinProvider('sina', tradeDate, prevDate, nowMs);
      const em = makeBuiltinProvider('eastmoney', tradeDate, prevDate, nowMs);
      const hithink = new HithinkProvider({ secretStore: { getApiKey: () => 'hk-test' } });
      vi.spyOn(hithink, 'fetchTradingDays').mockResolvedValue([
        { date: prevDate, isOpen: true },
        { date: tradeDate, isOpen: true },
      ]);
      const custom = makeCustomMock(tradeDate, prevDate, nowMs, configRef);

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: tx,
        secondarySnapshotProvider: sina,
        primaryIntradayProvider: tx,
        secondaryIntradayProvider: em,
        hithinkProvider: hithink,
        customHttpProvider: custom,
        initialCustomProviderConfig: configRef.current,
        nowFn: () => nowMs,
        backfillDelayMs: 0,
      });

      const state = await scheduler.tickOnce();
      expect(state.status.activeSnapshotProvider).toBe('tencent');
      expect(state.status.calendarSource).toBe('hithink');
      expect(state.status.customProviderDisplayName).toBeNull();
      expect(custom.fetchBatchSnapshots).not.toHaveBeenCalled();
      expect(custom.fetchIntradayMinutes).not.toHaveBeenCalled();
      expect(custom.fetchTradingDays).not.toHaveBeenCalled();
      scheduler.stop();
    } finally {
      db.close();
    }
  });

  it('routes all 4 capabilities to custom provider, hot-switches cleanly, and falls back immediately on 401', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const configRef = {
        current: {
          ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
          enabled: true,
          displayName: '私有行情源',
          baseUrl: 'http://127.0.0.1:18080',
          capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
          cybScopeGroup: 'custom' as const,
        },
      };
      const tx = makeBuiltinProvider('tencent', tradeDate, prevDate, nowMs);
      const sina = makeBuiltinProvider('sina', tradeDate, prevDate, nowMs);
      const em = makeBuiltinProvider('eastmoney', tradeDate, prevDate, nowMs);
      const hithink = new HithinkProvider({ secretStore: { getApiKey: () => 'hk-test' } });
      const hithinkCalSpy = vi.spyOn(hithink, 'fetchTradingDays').mockResolvedValue([
        { date: prevDate, isOpen: true },
        { date: tradeDate, isOpen: true },
      ]);
      const custom = makeCustomMock(tradeDate, prevDate, nowMs, configRef);

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: tx,
        secondarySnapshotProvider: sina,
        primaryIntradayProvider: tx,
        secondaryIntradayProvider: em,
        hithinkProvider: hithink,
        customHttpProvider: custom,
        initialCustomProviderConfig: configRef.current,
        nowFn: () => nowMs,
        backfillDelayMs: 0,
      });

      // 1. 4 项能力均优先命中自定义源（calendar: custom > hithink）
      const state1 = await scheduler.tickOnce();
      expect(state1.status.activeSnapshotProvider).toBe('custom');
      expect(state1.status.activeIntradayProvider).toBe('custom');
      expect(state1.status.calendarSource).toBe('custom');
      expect(state1.status.customProviderDisplayName).toBe('私有行情源');
      expect(hithinkCalSpy).not.toHaveBeenCalled();

      const searchRes = await scheduler.searchTickers('茅台');
      expect(searchRes[0].source).toBe('custom');

      // 2. 自定义源 401 鉴权失败 → 无需等 3 次，立即故障转移到腾讯且不无故翻倍退避间隔
      custom.fetchBatchSnapshots.mockRejectedValueOnce(
        new ProviderRequestError({
          provider: 'custom',
          message: '认证失败',
          httpStatus: 401,
          retryable: false,
        })
      );
      const state2 = await scheduler.tickOnce();
      expect(state2.status.activeSnapshotProvider).toBe('tencent');
      expect(state2.status.pollingIntervalSec).toBe(state2.status.configuredIntervalSec);

      // 3. 热关闭自定义源并强制重载日历 → 切回腾讯、清空残留 custom 分时源 & 重载同花顺日历
      configRef.current = { ...configRef.current, enabled: false };
      const state3 = await scheduler.applyCustomProviderConfig(configRef.current, {
        reloadCalendar: true,
      });
      expect(state3.status.activeSnapshotProvider).toBe('tencent');
      expect(state3.status.activeIntradayProvider).not.toBe('custom');
      expect(state3.status.calendarSource).toBe('hithink');
      expect(state3.status.customProviderDisplayName).toBeNull();
      expect(hithinkCalSpy).toHaveBeenCalledTimes(1);

      scheduler.stop();
    } finally {
      db.close();
    }
  });

  it('cools down custom intraday provider for 60s after non-retryable 401 so multi-symbol backfill skips immediately', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const configRef = {
        current: {
          ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
          enabled: true,
          baseUrl: 'http://127.0.0.1:18080',
          capabilities: { snapshots: true, intraday: true, calendar: false, search: false },
          cybScopeGroup: 'custom' as const,
        },
      };
      const tx = makeBuiltinProvider('tencent', tradeDate, prevDate, nowMs);
      const sina = makeBuiltinProvider('sina', tradeDate, prevDate, nowMs);
      const em = makeBuiltinProvider('eastmoney', tradeDate, prevDate, nowMs);
      const hithink = new HithinkProvider({ secretStore: { getApiKey: () => 'hk-test' } });
      vi.spyOn(hithink, 'fetchTradingDays').mockResolvedValue([
        { date: prevDate, isOpen: true },
        { date: tradeDate, isOpen: true },
      ]);
      const custom = makeCustomMock(tradeDate, prevDate, nowMs, configRef);
      custom.fetchIntradayMinutes.mockRejectedValue(
        new ProviderRequestError({
          provider: 'custom',
          message: '认证失败',
          httpStatus: 401,
          retryable: false,
        })
      );

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: tx,
        secondarySnapshotProvider: sina,
        primaryIntradayProvider: tx,
        secondaryIntradayProvider: em,
        hithinkProvider: hithink,
        customHttpProvider: custom,
        initialCustomProviderConfig: configRef.current,
        nowFn: () => nowMs,
        backfillDelayMs: 0,
      });

      const state = await scheduler.tickOnce();
      expect(state.status.activeIntradayProvider).toBe('tencent');
      // 并发度为 2：首个批次后即触发 60s 冷却，后续批次（其余 3 只指数）不再重复打 401 请求
      expect(custom.fetchIntradayMinutes.mock.calls.length).toBeLessThanOrEqual(2);
      scheduler.stop();
    } finally {
      db.close();
    }
  });
});
