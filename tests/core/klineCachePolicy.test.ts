import { describe, expect, it } from 'vitest';
import {
  KLINE_CACHE_DAY_TTL_MS,
  KLINE_INCREMENTAL_DAY_BARS,
  KLINE_INCREMENTAL_MINUTE_BARS,
  buildKlineCacheKey,
  canMergeIncrementally,
  isKlineCacheFresh,
  klineBarDateStr,
  lastBarDateStr,
  mergeKlineBars,
  resolveExpectedDataDate,
  resolveIncrementalFetchCount,
  resolveKlineBarCap,
  resolveKlineCacheTtlMs,
  resolvePreCloseFromBars,
} from '../../src/core/klineCachePolicy';
import type { KlineBarRow } from '../../src/shared/kline';
import { DAILY_KLINE_LIMIT, MINUTE_KLINE_LIMIT } from '../../src/shared/kline';

function bar(time: string, close: number): KlineBarRow {
  return { time, open: close, close, high: close, low: close, volume: 100, amount: null };
}

describe('resolveKlineCacheTtlMs', () => {
  it('盘中日K 只复用 60 秒，分钟K 一律回源', () => {
    expect(resolveKlineCacheTtlMs('day', 'MORNING_SESSION')).toBe(KLINE_CACHE_DAY_TTL_MS);
    expect(resolveKlineCacheTtlMs('m15', 'MORNING_SESSION')).toBe(0);
    expect(resolveKlineCacheTtlMs('day', 'OPEN_AUCTION')).toBe(KLINE_CACHE_DAY_TTL_MS);
  });

  it('非盘中阶段数据已定，有效期为无穷', () => {
    for (const phase of ['PRE_MARKET', 'LUNCH_BREAK', 'POST_MARKET', 'CLOSED_DAY'] as const) {
      expect(resolveKlineCacheTtlMs('day', phase)).toBe(Number.POSITIVE_INFINITY);
      expect(resolveKlineCacheTtlMs('m5', phase)).toBe(Number.POSITIVE_INFINITY);
    }
  });
});

describe('resolveExpectedDataDate', () => {
  const todayStr = '2026-12-09';
  const prevTradingDate = '2026-12-08';

  it('盘中与盘后应当已有当日数据', () => {
    for (const phase of [
      'OPEN_AUCTION',
      'AUCTION_GAP',
      'MORNING_SESSION',
      'AFTERNOON_SESSION',
      'POST_MARKET',
    ] as const) {
      expect(resolveExpectedDataDate({ phase, todayStr, prevTradingDate })).toBe(todayStr);
    }
  });

  it('盘前与非交易日最新一根只能是上一交易日', () => {
    for (const phase of ['PRE_MARKET', 'CLOSED_DAY'] as const) {
      expect(resolveExpectedDataDate({ phase, todayStr, prevTradingDate })).toBe(prevTradingDate);
    }
  });

  it('没有上一交易日时退回当日，避免返回 null', () => {
    expect(
      resolveExpectedDataDate({ phase: 'PRE_MARKET', todayStr, prevTradingDate: null })
    ).toBe(todayStr);
  });
});

describe('isKlineCacheFresh', () => {
  const base = {
    cachedLastBarDate: '2026-12-09',
    expectedDataDate: '2026-12-09',
    nowMs: 1_000_000,
    period: 'day' as const,
  };

  it('没有写入时间一律不可用', () => {
    expect(isKlineCacheFresh({ ...base, cachedAt: null, phase: 'MORNING_SESSION' })).toBe(false);
    expect(isKlineCacheFresh({ ...base, cachedAt: undefined, phase: 'MORNING_SESSION' })).toBe(
      false
    );
    expect(
      isKlineCacheFresh({ ...base, cachedAt: Number.NaN, phase: 'MORNING_SESSION' })
    ).toBe(false);
  });

  it('最后一根日期与应有日期不符即失效（缓存停在更早的一天）', () => {
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs,
        cachedLastBarDate: '2026-12-08',
        phase: 'MORNING_SESSION',
      })
    ).toBe(false);
  });

  it('盘中超出 60 秒窗口即失效，窗口内命中', () => {
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs - KLINE_CACHE_DAY_TTL_MS,
        phase: 'MORNING_SESSION',
      })
    ).toBe(true);
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs - KLINE_CACHE_DAY_TTL_MS - 1,
        phase: 'MORNING_SESSION',
      })
    ).toBe(false);
  });

  it('分钟K 盘中 TTL 为 0，只有同一毫秒写入才算命中', () => {
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs,
        period: 'm5',
        phase: 'MORNING_SESSION',
      })
    ).toBe(true);
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs - 1,
        period: 'm5',
        phase: 'MORNING_SESSION',
      })
    ).toBe(false);
  });

  it('盘后即便缓存很旧也命中（数据已定）', () => {
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs - 10 * 24 * 3600 * 1000,
        phase: 'POST_MARKET',
      })
    ).toBe(true);
  });

  it('未来时间戳视为异常，不命中', () => {
    expect(
      isKlineCacheFresh({
        ...base,
        cachedAt: base.nowMs + 5_000,
        phase: 'MORNING_SESSION',
      })
    ).toBe(false);
  });
});

describe('resolveKlineBarCap / resolveIncrementalFetchCount', () => {
  it('条数上限与单次请求上限一致', () => {
    expect(resolveKlineBarCap('day')).toBe(DAILY_KLINE_LIMIT);
    expect(resolveKlineBarCap('m120')).toBe(MINUTE_KLINE_LIMIT);
  });

  it('增量根数覆盖「当日新增 + 一根错位」', () => {
    expect(resolveIncrementalFetchCount('day')).toBe(KLINE_INCREMENTAL_DAY_BARS);
    expect(resolveIncrementalFetchCount('m5')).toBe(KLINE_INCREMENTAL_MINUTE_BARS);
  });
});

describe('缓存键与日期提取', () => {
  it('缓存键大小写不敏感', () => {
    expect(buildKlineCacheKey('600519.sh', 'day')).toBe('600519.SH|day');
  });

  it('从日K/分钟K 时间串里取上海日期', () => {
    expect(klineBarDateStr('2026-12-09')).toBe('2026-12-09');
    expect(klineBarDateStr('2026-12-09 14:30')).toBe('2026-12-09');
    expect(klineBarDateStr('2026/12/09')).toBeNull();
    expect(klineBarDateStr('2026-12-0')).toBeNull();
    expect(klineBarDateStr('')).toBeNull();
  });

  it('空序列没有最后一根日期', () => {
    expect(lastBarDateStr([])).toBeNull();
    expect(lastBarDateStr([bar('2026-12-08', 10), bar('2026-12-09', 11)])).toBe('2026-12-09');
  });
});

describe('canMergeIncrementally', () => {
  it('缓存已有应有日期才允许增量', () => {
    expect(
      canMergeIncrementally({
        cachedBars: [bar('2026-12-08', 10), bar('2026-12-09', 11)],
        expectedDataDate: '2026-12-09',
      })
    ).toBe(true);
  });

  it('缓存停在更早一天时必须整段回源（30 根增量追不回 800 根历史）', () => {
    expect(
      canMergeIncrementally({
        cachedBars: [bar('2026-12-08', 10)],
        expectedDataDate: '2026-12-09',
      })
    ).toBe(false);
  });

  it('空缓存不允许增量', () => {
    expect(canMergeIncrementally({ cachedBars: [], expectedDataDate: '2026-12-09' })).toBe(false);
  });
});

describe('mergeKlineBars', () => {
  it('按时间升序合并，同时间以增量覆盖', () => {
    const cached = [bar('2026-12-08 14:55', 10), bar('2026-12-09 14:55', 10)];
    const incoming = [bar('2026-12-09 14:55', 11), bar('2026-12-09 15:00', 12)];
    const merged = mergeKlineBars(cached, incoming, 800);
    expect(merged.map((b) => [b.time, b.close])).toEqual([
      ['2026-12-08 14:55', 10],
      ['2026-12-09 14:55', 11],
      ['2026-12-09 15:00', 12],
    ]);
  });

  it('超过上限时保留最新的一段，绝不补占位', () => {
    const cached = [bar('2026-12-01', 1), bar('2026-12-02', 2), bar('2026-12-03', 3)];
    const merged = mergeKlineBars(cached, [bar('2026-12-04', 4)], 2);
    expect(merged.map((b) => b.time)).toEqual(['2026-12-03', '2026-12-04']);
  });

  it('上限非法时不做裁剪', () => {
    const cached = [bar('2026-12-01', 1), bar('2026-12-02', 2)];
    expect(mergeKlineBars(cached, [], Number.NaN)).toHaveLength(2);
    expect(mergeKlineBars(cached, [], 0)).toHaveLength(2);
  });

  it('不修改入参数组', () => {
    const cached = [bar('2026-12-01', 1)];
    const incoming = [bar('2026-12-02', 2)];
    mergeKlineBars(cached, incoming, 800);
    expect(cached).toHaveLength(1);
    expect(incoming).toHaveLength(1);
  });
});

describe('resolvePreCloseFromBars', () => {
  it('取倒数第二根收盘价，与全量取数口径一致', () => {
    expect(resolvePreCloseFromBars([bar('2026-12-08', 10), bar('2026-12-09', 11)])).toBe(10);
  });

  it('不足两根或值非法时返回 null，绝不补零', () => {
    expect(resolvePreCloseFromBars([])).toBeNull();
    expect(resolvePreCloseFromBars([bar('2026-12-09', 11)])).toBeNull();
    expect(resolvePreCloseFromBars([bar('2026-12-08', 0), bar('2026-12-09', 11)])).toBeNull();
  });
});
