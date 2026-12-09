import { describe, expect, it, vi } from 'vitest';
import {
  KlineCacheService,
  formatCacheTime,
  type KlineCacheClockContext,
} from '../../src/main/providers';
import type { KlineProvider } from '../../src/main/providers';
import type { KlineCacheEntry, KlineCacheStore } from '../../src/main/storage/klineCacheStore';
import type { KlineBarRow, KlinePeriod, KlineResponse } from '../../src/shared/kline';
import { KLINE_CACHE_VERSION } from '../../src/core/klineCachePolicy';

/** 固定时钟：2026-12-09 10:30（盘中） */
const IN_TRADING_MS = Date.UTC(2026, 11, 9, 2, 30, 0);
const TRADING_CTX: KlineCacheClockContext = {
  nowMs: IN_TRADING_MS,
  phase: 'MORNING_SESSION',
  todayStr: '2026-12-09',
  prevTradingDate: '2026-12-08',
};

const POST_MARKET_CTX: KlineCacheClockContext = {
  nowMs: Date.UTC(2026, 11, 9, 8, 0, 0),
  phase: 'POST_MARKET',
  todayStr: '2026-12-09',
  prevTradingDate: '2026-12-08',
};

function bar(time: string, close: number): KlineBarRow {
  return { time, open: close, close, high: close, low: close, volume: 100, amount: null };
}

function response(bars: KlineBarRow[], period: KlinePeriod = 'day'): KlineResponse {
  return {
    symbol: '600519.SH',
    name: '贵州茅台',
    period,
    bars,
    preClose: bars.length >= 2 ? bars[bars.length - 2].close : null,
    source: 'eastmoney',
    degraded: false,
    degradedReason: null,
  };
}

/** 内存 store 桩：只保留最近写入的一份，便于严格断言调用次数 */
function createStore(initial: KlineCacheEntry | null = null) {
  let cached = initial;
  const store = {
    read: vi.fn(() => cached),
    write: vi.fn((entry: KlineCacheEntry) => {
      cached = entry;
      return true;
    }),
  };
  return { store: store as unknown as KlineCacheStore, spy: store, peek: () => cached };
}

function createProvider(overrides: Partial<Record<'fetchDaily' | 'fetchMinute', unknown>> = {}) {
  const fetchDaily = vi.fn(async () => response([bar('2026-12-08', 10), bar('2026-12-09', 11)]));
  const fetchMinute = vi.fn(async () =>
    response([bar('2026-12-09 14:55', 10), bar('2026-12-09 15:00', 11)], 'm15')
  );
  Object.assign(fetchDaily, overrides.fetchDaily ?? {});
  return { fetchDaily, fetchMinute } as unknown as KlineProvider & {
    fetchDaily: typeof fetchDaily;
    fetchMinute: typeof fetchMinute;
  };
}

function entryWith(overrides: Partial<KlineCacheEntry> = {}): KlineCacheEntry {
  return {
    version: KLINE_CACHE_VERSION,
    symbol: '600519.SH',
    period: 'day',
    name: '贵州茅台',
    source: 'eastmoney',
    degraded: false,
    degradedReason: null,
    cachedAt: IN_TRADING_MS,
    lastBarDate: '2026-12-09',
    bars: [bar('2026-12-08', 10), bar('2026-12-09', 11)],
    ...overrides,
  };
}

describe('KlineCacheService 整段命中', () => {
  it('盘中 60 秒内的日K 直接由缓存回答，一个请求都不发', async () => {
    const provider = createProvider();
    const { store, spy } = createStore(entryWith());
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const result = await service.fetchDaily('600519.SH');

    expect(provider.fetchDaily).not.toHaveBeenCalled();
    expect(result.fromCache).toBe(true);
    expect(result.cachedAt).toBe(IN_TRADING_MS);
    expect(spy.write).not.toHaveBeenCalled();
  });

  it('盘后无条件命中，反复切股零请求', async () => {
    const provider = createProvider();
    const { store } = createStore(entryWith({ cachedAt: IN_TRADING_MS - 86_400_000 }));
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => POST_MARKET_CTX,
    });

    await service.fetchDaily('600519.SH');
    expect(provider.fetchDaily).not.toHaveBeenCalled();
  });

  it('forceRefresh 跳过整段命中（但走增量而非整车重取）', async () => {
    const provider = createProvider();
    const { store } = createStore(entryWith());
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const result = await service.fetchDaily('600519.SH', { forceRefresh: true });

    expect(provider.fetchDaily).toHaveBeenCalledTimes(1);
    // 增量取数必须带上轻量 limit，而不是整车 500 根
    expect(provider.fetchDaily).toHaveBeenCalledWith('600519.SH', { limit: 10 });
    expect(result.fromCache).toBe(true);
  });
});

describe('KlineCacheService 尾部增量', () => {
  it('缓存已含当日但过期：只取 10 根并合并，不重取整车', async () => {
    const provider = createProvider();
    provider.fetchDaily.mockResolvedValue(
      response([bar('2026-12-09', 11.5), bar('2026-12-10', 12)])
    );
    const { store, peek } = createStore(
      entryWith({ cachedAt: IN_TRADING_MS - 120_000, lastBarDate: '2026-12-09' })
    );
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const result = await service.fetchDaily('600519.SH');

    expect(provider.fetchDaily).toHaveBeenCalledWith('600519.SH', { limit: 10 });
    // 增量覆盖同时间 + 追加新时间，且按时间升序
    expect(result.bars.map((b) => [b.time, b.close])).toEqual([
      ['2026-12-08', 10],
      ['2026-12-09', 11.5],
      ['2026-12-10', 12],
    ]);
    // 合并后写入缓存，供下个节拍继续增量
    expect(peek()?.bars).toHaveLength(3);
  });

  it('增量返回空序列时退回整段回源，不用空覆盖历史', async () => {
    const provider = createProvider();
    provider.fetchDaily
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([bar('2026-12-08', 10), bar('2026-12-09', 11)]));
    const { store } = createStore(entryWith({ cachedAt: IN_TRADING_MS - 120_000 }));
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const result = await service.fetchDaily('600519.SH');

    expect(provider.fetchDaily).toHaveBeenCalledTimes(2);
    expect(provider.fetchDaily).toHaveBeenLastCalledWith('600519.SH');
    expect(result.bars).toHaveLength(2);
  });

  it('增量请求抛错时静默改整段回源，不把错误抛给界面', async () => {
    const provider = createProvider();
    provider.fetchDaily
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(response([bar('2026-12-08', 10), bar('2026-12-09', 11)]));
    const { store } = createStore(entryWith({ cachedAt: IN_TRADING_MS - 120_000 }));
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await service.fetchDaily('600519.SH');
    warnSpy.mockRestore();

    expect(result.bars).toHaveLength(2);
  });

  it('缓存停在更早一天时不允许增量，必须整段回源', async () => {
    const provider = createProvider();
    const { store } = createStore(
      entryWith({
        cachedAt: IN_TRADING_MS - 120_000,
        lastBarDate: '2026-12-08',
        bars: [bar('2026-12-07', 9), bar('2026-12-08', 10)],
      })
    );
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    await service.fetchDaily('600519.SH');

    expect(provider.fetchDaily).toHaveBeenCalledWith('600519.SH');
    expect(provider.fetchDaily).not.toHaveBeenCalledWith('600519.SH', { limit: 10 });
  });
});

describe('KlineCacheService 降级与失败', () => {
  it('回源彻底失败但有旧缓存：返回缓存并标 degraded + 原因', async () => {
    const provider = createProvider();
    provider.fetchDaily.mockRejectedValue(new Error('东财断连'));
    const { store } = createStore(
      entryWith({ cachedAt: IN_TRADING_MS - 600_000, lastBarDate: '2026-12-08' })
    );
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await service.fetchDaily('600519.SH');
    warnSpy.mockRestore();

    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toContain('本地缓存');
    expect(result.fromCache).toBe(true);
    expect(result.bars).toHaveLength(2);
  });

  it('回源失败且无缓存：原样抛出，绝不伪造空数据', async () => {
    const provider = createProvider();
    provider.fetchDaily.mockRejectedValue(new Error('东财断连'));
    const { store } = createStore(null);
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    await expect(service.fetchDaily('600519.SH')).rejects.toThrow('东财断连');
  });

  it('空序列不写缓存，避免「今天还没开盘」被固化成命中', async () => {
    const provider = createProvider();
    provider.fetchDaily.mockResolvedValue(response([]));
    const { store, spy } = createStore(null);
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    await service.fetchDaily('600519.SH');
    expect(spy.write).not.toHaveBeenCalled();
  });
});

describe('KlineCacheService 只缓存自选股', () => {
  it('非自选股一律不读不写缓存，每次真实回源', async () => {
    const provider = createProvider();
    const { store, spy } = createStore(entryWith());
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
      isCacheable: () => false,
    });

    const result = await service.fetchDaily('600519.SH');

    expect(spy.read).not.toHaveBeenCalled();
    expect(spy.write).not.toHaveBeenCalled();
    expect(provider.fetchDaily).toHaveBeenCalledWith('600519.SH');
    expect(result.fromCache).toBeFalsy();
  });

  it('自选股照常缓存', async () => {
    const provider = createProvider();
    const { store, spy } = createStore(null);
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
      isCacheable: () => true,
    });

    await service.fetchDaily('600519.SH');
    expect(spy.write).toHaveBeenCalledTimes(1);
  });
});

describe('KlineCacheService 分钟K', () => {
  it('盘中分钟K 不复用整段缓存，走 30 根增量', async () => {
    const provider = createProvider();
    provider.fetchMinute.mockResolvedValue(
      response([bar('2026-12-09 15:00', 12)], 'm15')
    );
    // TTL 为 0：即使只差 15 秒也不算命中，必须回源
    const { store } = createStore(
      entryWith({
        period: 'm15',
        cachedAt: IN_TRADING_MS - 15_000,
        lastBarDate: '2026-12-09',
        bars: [bar('2026-12-09 14:45', 10), bar('2026-12-09 14:55', 11)],
      })
    );
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    const result = await service.fetchMinute('600519.SH', 'm15');

    expect(provider.fetchMinute).toHaveBeenCalledWith('600519.SH', 'm15', { limit: 30 });
    expect(result.fromCache).toBe(true);
  });

  it('同一毫秒写入的分钟缓存才会被复用（TTL=0 的边界）', async () => {
    const provider = createProvider();
    const { store } = createStore(
      entryWith({ period: 'm15', cachedAt: IN_TRADING_MS, lastBarDate: '2026-12-09' })
    );
    const service = new KlineCacheService({
      provider,
      store,
      resolveClockContext: () => TRADING_CTX,
    });

    await service.fetchMinute('600519.SH', 'm15');
    expect(provider.fetchMinute).not.toHaveBeenCalled();
  });
});

describe('formatCacheTime', () => {
  it('按北京时间格式化缓存写入时间', () => {
    expect(formatCacheTime(Date.UTC(2026, 11, 9, 2, 30, 0))).toBe('10:30');
    expect(formatCacheTime(Date.UTC(2026, 11, 9, 7, 5, 0))).toBe('15:05');
  });
});
