import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRIMARY_RECOVERY_PROBE_INTERVAL_MS } from '../../src/shared/constants';
import { shanghaiToTimestampMs } from '../../src/core/tradingClock';
import { CustomHttpProvider, HithinkProvider, type MarketDataProvider } from '../../src/main/providers';
import { PollingScheduler } from '../../src/main/scheduler';
import {
  CustomProviderSettingsStore,
  DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
} from '../../src/main/storage/customProviderSettingsStore';
import { CustomProviderTokenStore } from '../../src/main/storage/customProviderTokenStore';
import { AppDatabase } from '../../src/main/storage/database';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import type { IntradayBarRow, IntradayDayData, ProviderId, QuoteSnapshot } from '../../src/shared/types';
import { minuteIndexToLabel } from '../../src/core/tradingClock';

type MockFailureMode = 'none' | 'auth_401' | 'rate_429' | 'server_500';

function makeMockBarsPayload(tradeDate: string, totalAmountBase: number) {
  const auctionTurnover = totalAmountBase * 0.02;
  let cum = auctionTurnover;
  const bars = [];
  for (let m = 0; m < 240; m++) {
    const inc = totalAmountBase / 240;
    cum += inc;
    bars.push({
      minuteIndex: m,
      price: 3550 + m * 0.05,
      cumVolume: 1_000_000 * (m + 1),
      cumTurnover: Math.round(cum),
    });
  }
  return {
    tradeDate,
    prevClose: 3540,
    auction: { openPrice: 3548, auctionTurnover: Math.round(auctionTurnover) },
    bars,
  };
}

function startLocalMockBridge(options: { expectedToken: string; tradeDate: string; prevDate: string; tsMs: number }) {
  const state = {
    failureMode: 'none' as MockFailureMode,
    requestCounts: {
      health: 0,
      snapshots: 0,
      intraday: 0,
      calendar: 0,
      search: 0,
    },
    lastAuthHeaders: [] as Array<string | undefined>,
    lastProtocolHeaders: [] as Array<string | undefined>,
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    state.lastAuthHeaders.push(req.headers.authorization);
    state.lastProtocolHeaders.push(
      typeof req.headers['x-volpulse-protocol'] === 'string'
        ? req.headers['x-volpulse-protocol']
        : undefined
    );

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (state.failureMode === 'auth_401') {
      sendJson(401, { error: { code: 'UNAUTHORIZED', message: `invalid bearer ${options.expectedToken}` } });
      return;
    }
    if (req.headers.authorization !== `Bearer ${options.expectedToken}`) {
      sendJson(401, { error: { code: 'UNAUTHORIZED', message: 'missing or bad token' } });
      return;
    }
    if (state.failureMode === 'rate_429') {
      sendJson(429, { error: { code: 'RATE_LIMITED', message: 'too many requests' } });
      return;
    }
    if (state.failureMode === 'server_500') {
      sendJson(500, { error: { code: 'INTERNAL_ERROR', message: 'mock upstream boom' } });
      return;
    }

    if (url.pathname === '/v1/health') {
      state.requestCounts.health += 1;
      sendJson(200, {
        ok: true,
        protocolVersion: '1',
        name: 'Local Mock Bridge',
        capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
        cybScopeGroup: 'tx_sina',
        serverTimeMs: options.tsMs,
      });
      return;
    }

    if (url.pathname === '/v1/calendar') {
      state.requestCounts.calendar += 1;
      sendJson(200, {
        openDates: [options.prevDate, options.tradeDate],
      });
      return;
    }

    if (url.pathname === '/v1/snapshots') {
      state.requestCounts.snapshots += 1;
      const symbols = (url.searchParams.get('symbols') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const items = symbols.map((symbol) => {
        const turnover =
          symbol === '000001.SH'
            ? 500_000_000_000
            : symbol === '399106.SZ'
              ? 600_000_000_000
              : 100_000_000_000;
        return {
          symbol,
          price: symbol === '000001.SH' ? 3560 : 2000,
          prevClose: symbol === '000001.SH' ? 3540 : 1990,
          turnover,
          volumeShares: 10_000_000_000,
          tradeDate: options.tradeDate,
          timestampMs: options.tsMs,
        };
      });
      sendJson(200, { items });
      return;
    }

    if (url.pathname === '/v1/intraday') {
      state.requestCounts.intraday += 1;
      const symbol = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
      const base =
        symbol === '000001.SH'
          ? 450_000_000_000
          : symbol === '399106.SZ'
            ? 550_000_000_000
            : 90_000_000_000;
      sendJson(200, {
        symbol,
        days: [
          makeMockBarsPayload(options.tradeDate, base * 0.5),
          makeMockBarsPayload(options.prevDate, base),
        ],
      });
      return;
    }

    if (url.pathname === '/v1/search') {
      state.requestCounts.search += 1;
      const q = (url.searchParams.get('q') ?? '').trim();
      sendJson(200, {
        items: q
          ? [
              {
                symbol: '600519.SH',
                ticker: '600519',
                name: '贵州茅台(Mock)',
                exchange: 'SH',
                assetType: 'STOCK',
              },
            ]
          : [],
      });
      return;
    }

    sendJson(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  });

  return new Promise<{
    baseUrl: string;
    state: typeof state;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function makeBuiltinStub(id: ProviderId, tradeDate: string, prevDate: string, tsMs: number): MarketDataProvider {
  const makeDay = (symbol: string, d: string, count: number): IntradayDayData => {
    let cum = 10_000_000;
    const bars: IntradayBarRow[] = [];
    for (let m = 0; m < count; m++) {
      cum += 2_000_000;
      bars.push({
        symbol,
        tradeDate: d,
        minuteIndex: m,
        minuteStr: minuteIndexToLabel(m),
        price: 3500,
        cumVolume: 1_000_000,
        cumTurnover: cum,
        barTurnover: 2_000_000,
        source: id,
      });
    }
    return { symbol, tradeDate: d, prevClose: 3500, auction: { openPrice: 3500, auctionTurnover: 10_000_000 }, bars, source: id };
  };
  return {
    id,
    fetchBatchSnapshots: vi.fn(async (symbols) => {
      const map = new Map<string, QuoteSnapshot>();
      for (const s of symbols) {
        map.set(s, {
          symbol: s,
          name: s,
          price: 3500,
          prevClose: 3490,
          open: 3495,
          high: 3505,
          low: 3490,
          changeAmt: 10,
          changePct: 0.29,
          volumeShares: 1_000_000,
          turnover: 200_000_000_000,
          tradeDate,
          timestampMs: tsMs,
          source: id,
        });
      }
      return map;
    }),
    fetchIntradayMinutes: vi.fn(async (sym) => [makeDay(sym, tradeDate, 30), makeDay(sym, prevDate, 240)]),
    searchTickers: vi.fn(async () => []),
    healthCheck: vi.fn(async () => ({ provider: id, ok: true, latencyMs: 12, error: null })),
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Local Mock HTTP Server end-to-end self-test (Spec v1)', () => {
  it('sends zero traffic to local mock server when disabled by default', async () => {
    const tradeDate = '2026-11-24';
    const prevDate = '2026-11-23';
    const nowMs = shanghaiToTimestampMs(tradeDate, 10, 0, 30);
    const mockServer = await startLocalMockBridge({
      expectedToken: 'tok-disabled-check',
      tradeDate,
      prevDate,
      tsMs: nowMs,
    });
    const db = new AppDatabase(':memory:');
    const settingsStore = new CustomProviderSettingsStore(db);
    const customProvider = new CustomHttpProvider({
      getConfig: () => settingsStore.load(),
      getToken: () => null,
      nowFn: () => nowMs,
    });
    const tx = makeBuiltinStub('tencent', tradeDate, prevDate, nowMs);
    const sina = makeBuiltinStub('sina', tradeDate, prevDate, nowMs);
    const em = makeBuiltinStub('eastmoney', tradeDate, prevDate, nowMs);
    const hithink = new HithinkProvider({ secretStore: { getApiKey: () => 'hk-mock' } });
    vi.spyOn(hithink, 'fetchTradingDays').mockResolvedValue([
      { date: prevDate, isOpen: true },
      { date: tradeDate, isOpen: true },
    ]);
    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: tx,
      secondarySnapshotProvider: sina,
      primaryIntradayProvider: tx,
      secondaryIntradayProvider: em,
      hithinkProvider: hithink,
      customHttpProvider: customProvider,
      initialCustomProviderConfig: settingsStore.load(),
      nowFn: () => nowMs,
      backfillDelayMs: 0,
    });

    try {
      const disabledState = await scheduler.tickOnce();
      expect(disabledState.status.activeSnapshotProvider).toBe('tencent');
      expect(disabledState.status.calendarSource).toBe('hithink');
      expect(mockServer.state.requestCounts).toEqual({
        health: 0,
        snapshots: 0,
        intraday: 0,
        calendar: 0,
        search: 0,
      });
    } finally {
      scheduler.stop();
      db.close();
      await mockServer.close();
    }
  });

  it('runs full lifecycle: auth 401 -> enabled 5 endpoints -> 429 failover -> recovery -> 401 immediate fallback -> hot disable', async () => {
    const tradeDate = '2026-11-24';
    const prevDate = '2026-11-23';
    let nowMs = shanghaiToTimestampMs(tradeDate, 10, 0, 30);
    const expectedToken = 'local-e2e-secret-token-42';

    const mockServer = await startLocalMockBridge({
      expectedToken,
      tradeDate,
      prevDate,
      tsMs: nowMs,
    });
    const db = new AppDatabase(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volpulse-e2e-'));
    tempDirs.push(tmpDir);

    const safeStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (p) => Buffer.from(`enc:${p}`, 'utf8'),
      decryptStringAsync: async (b) => ({
        result: b.toString('utf8').replace(/^enc:/, ''),
        shouldReEncrypt: false,
      }),
    };

    const settingsStore = new CustomProviderSettingsStore(db);
    const tokenStore = new CustomProviderTokenStore({
      encryptedFilePath: path.join(tmpDir, 'custom-provider-token.enc'),
      safeStorage,
    });
    await tokenStore.initialize();

    const customProvider = new CustomHttpProvider({
      getConfig: () => settingsStore.load(),
      getToken: () => tokenStore.getToken(),
      nowFn: () => nowMs,
    });

    const tx = makeBuiltinStub('tencent', tradeDate, prevDate, nowMs);
    const sina = makeBuiltinStub('sina', tradeDate, prevDate, nowMs);
    const em = makeBuiltinStub('eastmoney', tradeDate, prevDate, nowMs);
    const hithink = new HithinkProvider({ secretStore: { getApiKey: () => 'hk-mock' } });
    vi.spyOn(hithink, 'fetchTradingDays').mockResolvedValue([
      { date: prevDate, isOpen: true },
      { date: tradeDate, isOpen: true },
    ]);

    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: tx,
      secondarySnapshotProvider: sina,
      primaryIntradayProvider: tx,
      secondaryIntradayProvider: em,
      hithinkProvider: hithink,
      customHttpProvider: customProvider,
      initialCustomProviderConfig: settingsStore.load(),
      nowFn: () => nowMs,
      backfillDelayMs: 0,
    });

    try {
      // 1. 错误 Token 探测连接：401 准确报错且绝不泄露明文 Token
      const badToken = 'wrong-token-leak-check';
      const badProbe = await customProvider.probeHealth({
        baseUrl: mockServer.baseUrl,
        token: badToken,
        useStoredToken: false,
      });
      expect(badProbe.ok).toBe(false);
      expect(badProbe.error).toContain('401');
      expect(badProbe.error).not.toContain(badToken);

      // 2. 正确 Token 探测 + 加密落盘 + 热开启全部 4 项能力
      await tokenStore.setTokenAsync(expectedToken);
      const okProbe = await customProvider.probeHealth({
        baseUrl: mockServer.baseUrl,
        useStoredToken: true,
      });
      expect(okProbe).toMatchObject({
        ok: true,
        protocolVersion: '1',
        serverName: 'Local Mock Bridge',
        capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
        cybScopeGroup: 'tx_sina',
      });

      const enabledCfg = settingsStore.update({
        ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
        enabled: true,
        displayName: '本机Mock源',
        baseUrl: mockServer.baseUrl,
        capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
        cybScopeGroup: 'tx_sina',
      });
      const liveState = await scheduler.applyCustomProviderConfig(enabledCfg, { reloadCalendar: true });

      expect(liveState.status.activeSnapshotProvider).toBe('custom');
      expect(liveState.status.activeIntradayProvider).toBe('custom');
      expect(liveState.status.calendarSource).toBe('custom');
      expect(liveState.status.customProviderDisplayName).toBe('本机Mock源');
      // 校验两市总成交额 = 000001.SH(5000亿) + 399106.SZ(6000亿) = 1.1万亿
      expect(liveState.marketTotal.cumTurnover).toBe(1_100_000_000_000);
      expect(liveState.marketTotal.degraded).toBe(false);
      expect(mockServer.state.requestCounts.calendar).toBeGreaterThanOrEqual(1);
      expect(mockServer.state.requestCounts.intraday).toBeGreaterThanOrEqual(1);
      expect(mockServer.state.requestCounts.snapshots).toBeGreaterThanOrEqual(1);
      expect(mockServer.state.lastProtocolHeaders.every((h) => h === '1')).toBe(true);

      const searchRes = await scheduler.searchTickers('茅台', 5);
      expect(searchRes).toHaveLength(1);
      expect(searchRes[0]).toMatchObject({ symbol: '600519.SH', source: 'custom' });
      expect(mockServer.state.requestCounts.search).toBe(1);

      // 3. 模拟 429 限流 → 自动退避并故障转移到腾讯
      mockServer.state.failureMode = 'rate_429';
      const fallback429 = await scheduler.tickOnce();
      expect(fallback429.status.activeSnapshotProvider).toBe('tencent');

      // 4. Mock 恢复健康 + 推进超过恢复探测间隔 → 自动探测并平滑切回 custom
      mockServer.state.failureMode = 'none';
      nowMs += PRIMARY_RECOVERY_PROBE_INTERVAL_MS + 1000;
      const recovered = await scheduler.tickOnce();
      expect(recovered.status.activeSnapshotProvider).toBe('custom');

      // 5. 模拟 401 鉴权失败 → 立即降级回腾讯（无需等 3 次）
      mockServer.state.failureMode = 'auth_401';
      const fallback401 = await scheduler.tickOnce();
      expect(fallback401.status.activeSnapshotProvider).toBe('tencent');

      // 6. 热关闭自定义源 → 立刻恢复腾讯且后续请求不再打向 Mock Server
      mockServer.state.failureMode = 'none';
      const snapCountBeforeDisable = mockServer.state.requestCounts.snapshots;
      const disabledCfg = settingsStore.update({ enabled: false });
      const afterDisable = await scheduler.applyCustomProviderConfig(disabledCfg, {
        reloadCalendar: true,
      });
      expect(afterDisable.status.activeSnapshotProvider).toBe('tencent');
      expect(afterDisable.status.calendarSource).toBe('hithink');
      expect(afterDisable.status.customProviderDisplayName).toBeNull();
      expect(mockServer.state.requestCounts.snapshots).toBe(snapCountBeforeDisable);
    } finally {
      scheduler.stop();
      db.close();
      await mockServer.close();
    }
  });
});
