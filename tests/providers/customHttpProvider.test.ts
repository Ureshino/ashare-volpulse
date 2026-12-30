import { describe, expect, it, vi } from 'vitest';
import { CustomHttpProvider, ProviderRequestError, type FetchLike } from '../../src/main/providers';
import { DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG } from '../../src/main/storage/customProviderSettingsStore';
import type { CustomHttpProviderConfig } from '../../src/shared/types';

function makeConfig(overrides?: Partial<CustomHttpProviderConfig>): CustomHttpProviderConfig {
  return {
    ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
    enabled: true,
    baseUrl: 'http://127.0.0.1:18080/',
    capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

describe('CustomHttpProvider', () => {
  it('validates /v1/health protocol version, capabilities, cybScopeGroup, and bearer header', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return jsonResponse({
        ok: true,
        protocolVersion: '1',
        name: 'Local Bridge',
        capabilities: { snapshots: true, intraday: true, calendar: true, search: false },
        cybScopeGroup: 'tx_sina',
      });
    });

    const provider = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => 'tok-stored-123',
      fetchImpl: fetchMock,
    });

    const detail = await provider.probeHealth();
    expect(detail).toMatchObject({
      provider: 'custom',
      ok: true,
      error: null,
      protocolVersion: '1',
      serverName: 'Local Bridge',
      capabilities: { snapshots: true, intraday: true, calendar: true, search: false },
      cybScopeGroup: 'tx_sina',
    });
    expect(calls[0].url).toBe('http://127.0.0.1:18080/v1/health');
    expect(calls[0].headers.get('X-Volpulse-Protocol')).toBe('1');
    expect(calls[0].headers.get('Authorization')).toBe('Bearer tok-stored-123');

    // 草稿连接测试优先使用临时输入令牌
    await provider.probeHealth({
      baseUrl: 'http://127.0.0.1:19999/',
      token: 'tok-draft-456',
      useStoredToken: true,
    });
    expect(calls[1].url).toBe('http://127.0.0.1:19999/v1/health');
    expect(calls[1].headers.get('Authorization')).toBe('Bearer tok-draft-456');

    // 不兼容协议版本必须判定失败
    const mismatch = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ ok: true, protocolVersion: '2', capabilities: { snapshots: true } })
      ),
    });
    const badDetail = await mismatch.probeHealth();
    expect(badDetail.ok).toBe(false);
    expect(badDetail.error).toContain('协议版本不兼容');

    // 全空能力必须判定失败
    const noCaps = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          ok: true,
          protocolVersion: '1',
          capabilities: { snapshots: false, intraday: false, calendar: false, search: false },
        })
      ),
    });
    expect((await noCaps.probeHealth()).ok).toBe(false);
  });

  it('fetches batch snapshots in chunks of 50, fills derived fields, and rejects invalid rows', async () => {
    const requestedBatches: string[][] = [];
    const fetchMock: FetchLike = vi.fn(async (input) => {
      const url = new URL(String(input));
      const syms = (url.searchParams.get('symbols') ?? '').split(',');
      requestedBatches.push(syms);
      return jsonResponse({
        items: [
          ...syms.map((symbol) => ({
            symbol,
            price: 11,
            prevClose: 10,
            turnover: 1_234_567_890,
            tradeDate: '2026-11-24',
            timestampMs: 1795417203000,
          })),
          // 脏数据：负成交额 / 非法日期 / NaN
          {
            symbol: '000001.SH',
            price: 3500,
            prevClose: 3490,
            turnover: -1,
            tradeDate: '2026-11-24',
            timestampMs: 1795417203000,
          },
          {
            symbol: '399001.SZ',
            price: 10000,
            prevClose: 9900,
            turnover: 'NaN',
            tradeDate: '2026-11-24',
            timestampMs: 1795417203000,
          },
          {
            symbol: '399006.SZ',
            price: 2200,
            prevClose: 2190,
            open: -1,
            turnover: 500_000_000,
            tradeDate: '2026-11-24',
            timestampMs: 1795417203000,
          },
        ],
      });
    });

    const symbols = Array.from({ length: 52 }, (_, i) => `${String(600000 + i)}.SH`);
    const provider = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: fetchMock,
    });
    const names = new Map([['600000.SH', '浦发银行']]);
    const map = await provider.fetchBatchSnapshots(symbols, names);

    expect(requestedBatches).toHaveLength(2);
    expect(requestedBatches[0]).toHaveLength(50);
    expect(requestedBatches[1]).toHaveLength(2);
    expect(map.size).toBe(52);
    const first = map.get('600000.SH')!;
    expect(first).toMatchObject({
      symbol: '600000.SH',
      name: '浦发银行',
      price: 11,
      prevClose: 10,
      open: 11,
      high: 11,
      low: 11,
      changeAmt: 1,
      changePct: 10,
      volumeShares: 0,
      turnover: 1_234_567_890,
      source: 'custom',
    });

    // 全部条目均无效时抛出 retryable 错误
    const emptyProvider = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          items: [
            {
              symbol: '000001.SH',
              price: 3500,
              prevClose: 3490,
              turnover: -10,
              tradeDate: '2026-11-24',
              timestampMs: 1795417203000,
            },
          ],
        })
      ),
    });
    await expect(emptyProvider.fetchBatchSnapshots(['000001.SH'])).rejects.toMatchObject({
      provider: 'custom',
      retryable: true,
    });
  });

  it('normalizes intraday minutes, filters out-of-range bars, and derives barTurnover safely', async () => {
    const provider = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          symbol: '000001.SH',
          days: [
            {
              tradeDate: '2026-11-24',
              prevClose: 3538.95,
              auction: { openPrice: 3567.84, auctionTurnover: 100 },
              bars: [
                { minuteIndex: 1, price: 3562, cumTurnover: 500 }, // 无序
                { minuteIndex: 0, price: 3565, cumTurnover: 300 }, // 缺 minuteStr/barTurnover
                { minuteIndex: 240, price: 3550, cumTurnover: 900 }, // 越界丢弃
                { minuteIndex: -1, price: 3550, cumTurnover: 10 }, // 越界丢弃
                { minuteIndex: 119, price: 3560, cumTurnover: 800 },
                { minuteIndex: 120, price: 3558, cumTurnover: 950 }, // 跨午休紧邻 119
              ],
            },
            {
              tradeDate: '2026-11-23',
              prevClose: 3520,
              auction: { openPrice: 3520, auctionTurnover: 999 }, // 高于首分钟累计额 200，应置 null
              bars: [
                { minuteIndex: 0, price: 3525, cumTurnover: 200 },
                { minuteIndex: 2, price: 3530, cumTurnover: 450 }, // 缺 m=1，barTurnover 应为 null
              ],
            },
          ],
        })
      ),
    });

    const days = await provider.fetchIntradayMinutes('000001.SH', 2);
    expect(days).toHaveLength(2);
    expect(days[0].tradeDate).toBe('2026-11-24');
    expect(days[0].source).toBe('custom');
    expect(days[0].bars.map((b) => b.minuteIndex)).toEqual([0, 1, 119, 120]);
    expect(days[0].bars[0]).toMatchObject({
      minuteStr: '09:30',
      cumTurnover: 300,
      barTurnover: 200, // 300 - 100
      source: 'custom',
    });
    expect(days[0].bars[1].barTurnover).toBe(200); // 500 - 300
    expect(days[0].bars[2].barTurnover).toBeNull(); // 2..118 缺口
    expect(days[0].bars[3].barTurnover).toBe(150); // 950 - 800 (跨午休连续)

    expect(days[1].auction).toBeNull();
    expect(days[1].bars[0].barTurnover).toBeNull();
    expect(days[1].bars[1].barTurnover).toBeNull();
  });

  it('supports both items and openDates calendar payloads and filters SH/SZ search results', async () => {
    const itemsCal = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          items: [
            { date: '2026-11-24', isOpen: true },
            { date: '2026-11-23', isOpen: true },
            { date: '2026-11-22', isOpen: false },
            { date: 'invalid-date', isOpen: true },
          ],
        })
      ),
    });
    expect(await itemsCal.fetchTradingDays('2026-11-01', '2026-11-30')).toEqual([
      { date: '2026-11-22', isOpen: false },
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);

    const openDatesCal = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ openDates: ['2026-11-24', '2026-11-23', '2026-11-24'] })
      ),
    });
    expect(await openDatesCal.fetchTradingDays()).toEqual([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);

    const emptyCal = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () => jsonResponse({ openDates: [] })),
    });
    await expect(emptyCal.fetchTradingDays()).rejects.toThrow(ProviderRequestError);

    const searchProvider = new CustomHttpProvider({
      getConfig: () => makeConfig(),
      getToken: () => null,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          items: [
            { symbol: '600519.SH', name: '贵州茅台', assetType: 'STOCK' },
            { symbol: '510300.SH', ticker: '510300', name: '沪深300ETF', exchange: 'SH', assetType: 'FUND' },
            { symbol: '000001.SH', ticker: '000001', name: '畸形市场', exchange: 'SZ', assetType: 'INDEX' },
            { symbol: '300750.SZ', ticker: '999999', name: '畸形代码', exchange: 'SZ', assetType: 'STOCK' },
            { symbol: '830799.BJ', name: '北证标的', assetType: 'STOCK' },
          ],
        })
      ),
    });
    expect(await searchProvider.searchTickers('茅台', 10)).toEqual([
      {
        symbol: '600519.SH',
        ticker: '600519',
        name: '贵州茅台',
        exchange: 'SH',
        assetType: 'STOCK',
        source: 'custom',
      },
      {
        symbol: '510300.SH',
        ticker: '510300',
        name: '沪深300ETF',
        exchange: 'SH',
        assetType: 'FUND',
        source: 'custom',
      },
    ]);
  });

  it('classifies 401/403/429/500/invalid JSON/timeout errors without leaking bearer token', async () => {
    const secret = 'tok-ultra-secret-xyz';
    const makeErrProvider = (fetchImpl: FetchLike) =>
      new CustomHttpProvider({
        getConfig: () => makeConfig({ timeoutMs: 1000 }),
        getToken: () => secret,
        fetchImpl,
      });

    await expect(
      makeErrProvider(async () =>
        jsonResponse({ error: { message: `bad token ${secret}` } }, 401)
      ).fetchBatchSnapshots(['000001.SH'])
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ProviderRequestError &&
        err.httpStatus === 401 &&
        err.retryable === false &&
        err.rateLimited === false &&
        !err.message.includes(secret)
      );
    });

    await expect(
      makeErrProvider(async () => jsonResponse({}, 429)).fetchBatchSnapshots(['000001.SH'])
    ).rejects.toMatchObject({ httpStatus: 429, retryable: true, rateLimited: true });

    await expect(
      makeErrProvider(async () => jsonResponse({ error: { message: `boom ${secret}` } }, 502)).fetchBatchSnapshots([
        '000001.SH',
      ])
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ProviderRequestError &&
        err.httpStatus === 502 &&
        err.retryable === true &&
        !err.message.includes(secret)
      );
    });

    await expect(
      makeErrProvider(async () => new Response('not-json', { status: 200 })).fetchBatchSnapshots([
        '000001.SH',
      ])
    ).rejects.toMatchObject({ httpStatus: 200, retryable: true });

    await expect(
      makeErrProvider(async () => {
        const abortErr = new Error(`aborted ${secret}`);
        abortErr.name = 'AbortError';
        throw abortErr;
      }).fetchBatchSnapshots(['000001.SH'])
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ProviderRequestError &&
        err.retryable === true &&
        !err.message.includes(secret)
      );
    });
  });
});
