import { describe, expect, it, vi } from 'vitest';
import {
  KlineProvider,
  ProviderRequestError,
  parseEastmoneyKlineMeta,
  parseEastmoneyKlineResponse,
  parseTencentDailyKlineResponse,
  parseTencentMinuteKlineResponse,
  type FetchLike,
} from '../../src/main/providers';
import { DAILY_KLINE_LIMIT } from '../../src/shared/kline';

const EASTMONEY_DAY_PAYLOAD = {
  rc: 0,
  data: {
    code: '600000',
    name: '浦发银行',
    decimal: 2,
    preKPrice: 10.72,
    klines: [
      '2026-11-25,10.50,10.60,10.65,10.45,120000,126000000.00',
      '2026-11-26,10.60,10.69,10.72,10.55,130000,138000000.00',
      '2026-11-27,10.69,10.55,10.72,10.44,798730,844421832.00',
    ],
  },
};

const TENCENT_M15_PAYLOAD = {
  code: 0,
  msg: '',
  data: {
    sh600000: {
      prec: 10.72,
      qt: {
        sh600000: ['1', '浦发银行', '600000', '10.55', '10.72'],
      },
      m15: [
        ['202611271330', '10.62', '10.63', '10.65', '10.59', '62708.00', {}, '1.88'],
        ['202611271345', '10.63', '10.64', '10.66', '10.60', '51200.00', {}, '1.53'],
        ['202611271400', '10.64', '10.58', '10.65', '10.55', '48900.00', {}, '1.46'],
      ],
    },
  },
};

const TENCENT_DAY_PAYLOAD = {
  code: 0,
  msg: '',
  data: {
    sz002384: {
      prec: 101.09,
      qt: { sz002384: ['51', '东山精密', '002384'] },
      qfqday: [
        ['2026-12-08', '72.560', '74.980', '76.160', '71.400', '1045697.000'],
        ['2026-12-09', '73.96', '73.33', '75.65', '72.50', '809442'],
      ],
    },
  },
};

function makeFetch(payload: unknown, captured?: string[]): FetchLike {
  return vi.fn(async (url: string | URL | Request) => {
    if (captured) captured.push(String(url));
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as unknown as FetchLike;
}

describe('parseEastmoneyKlineResponse', () => {
  it('parses 日期,开,收,高,低,量(手),额(元) and converts hand to shares', () => {
    const bars = parseEastmoneyKlineResponse(EASTMONEY_DAY_PAYLOAD, '600000.SH', 'day');
    expect(bars).toHaveLength(3);

    const last = bars[2];
    expect(last.time).toBe('2026-11-27');
    expect(last.open).toBe(10.69);
    expect(last.close).toBe(10.55);
    expect(last.high).toBe(10.72);
    expect(last.low).toBe(10.44);
    expect(last.volume).toBe(798730 * 100);
    expect(last.amount).toBe(844421832);

    // 按时间升序
    expect(bars.map((b) => b.time)).toEqual(['2026-11-25', '2026-11-26', '2026-11-27']);
  });

  it('drops malformed rows instead of filling zeros', () => {
    const payload = {
      data: {
        klines: [
          '2026-11-27,10.69,10.55,10.72,10.44,798730,844421832.00',
          '2026-11-26,,10.60,10.65,10.45,120000,126000000.00',
          'not-a-kline',
          '2026-11-25,10.50,,10.65,10.45,120000,126000000.00',
        ],
      },
    };
    const bars = parseEastmoneyKlineResponse(payload, '600000.SH', 'day');
    expect(bars).toHaveLength(1);
    expect(bars[0].time).toBe('2026-11-27');
  });

  it('returns an empty array when klines is null', () => {
    expect(parseEastmoneyKlineResponse({ data: { klines: null } }, '600000.SH')).toEqual([]);
    expect(parseEastmoneyKlineResponse({}, '600000.SH')).toEqual([]);
  });

  it('keeps amount null when the upstream omits it', () => {
    const payload = { data: { klines: ['2026-11-27,10.69,10.55,10.72,10.44,798730'] } };
    const bars = parseEastmoneyKlineResponse(payload, '600000.SH', 'day');
    expect(bars).toHaveLength(1);
    expect(bars[0].amount).toBeNull();
  });
});

describe('parseEastmoneyKlineMeta', () => {
  it('derives preClose from the second-to-last bar instead of data.preKPrice', () => {
    // klines 倒数第二根 close=10.69 才是真实昨收；preKPrice=10.72 是上游参考价，必须忽略
    expect(parseEastmoneyKlineMeta(EASTMONEY_DAY_PAYLOAD)).toEqual({
      name: '浦发银行',
      preClose: 10.69,
    });
  });

  it('ignores data.preKPrice entirely', () => {
    const payload = {
      data: {
        name: '浦发银行',
        preKPrice: 99.99,
        klines: [
          '2026-11-26,10.60,10.69,10.72,10.55,130000,138000000.00',
          '2026-11-27,10.69,10.55,10.72,10.44,798730,844421832.00',
        ],
      },
    };
    expect(parseEastmoneyKlineMeta(payload)).toEqual({ name: '浦发银行', preClose: 10.69 });
  });

  it('returns nulls instead of zero when metadata is missing', () => {
    expect(parseEastmoneyKlineMeta({ data: {} })).toEqual({ name: null, preClose: null });
    expect(parseEastmoneyKlineMeta({ data: { preKPrice: 0 } })).toEqual({
      name: null,
      preClose: null,
    });
    // 只有一根 K 线时推不出昨收，返回 null 而不是拿它自己当昨收
    expect(
      parseEastmoneyKlineMeta({
        data: { klines: ['2026-11-27,10.69,10.55,10.72,10.44,798730,844421832.00'] },
      })
    ).toEqual({ name: null, preClose: null });
  });
});

describe('parseTencentMinuteKlineResponse', () => {
  it('parses 12-digit time into YYYY-MM-DD HH:mm and keeps amount null', () => {
    const result = parseTencentMinuteKlineResponse(TENCENT_M15_PAYLOAD, '600000.SH', 'm15');
    expect(result.bars).toHaveLength(3);
    expect(result.bars[0].time).toBe('2026-11-27 13:30');
    expect(result.bars[0].open).toBe(10.62);
    expect(result.bars[0].close).toBe(10.63);
    expect(result.bars[0].high).toBe(10.65);
    expect(result.bars[0].low).toBe(10.59);
    expect(result.bars[0].volume).toBe(6270800); // 62708 手 × 100
    expect(result.bars[0].amount).toBeNull();
    expect(result.name).toBe('浦发银行');
    expect(result.preClose).toBe(10.72);
  });

  it('skips rows with a non 12-digit timestamp or invalid prices', () => {
    const payload = {
      data: {
        sh600000: {
          prec: 10.72,
          qt: {},
          m15: [
            ['202611271330', '10.62', '10.63', '10.65', '10.59', '62708.00', {}, '1.88'],
            ['2026-11-27', '10.62', '10.63', '10.65', '10.59', '62708.00', {}, '1.88'],
            ['202611271400', '10.64', '', '10.65', '10.55', '48900.00', {}, '1.46'],
          ],
        },
      },
    };
    const result = parseTencentMinuteKlineResponse(payload, '600000.SH', 'm15');
    expect(result.bars).toHaveLength(1);
  });

  it('returns empty bars when the requested period key is absent (e.g. 北证只有 m5)', () => {
    const payload = {
      code: 0,
      data: { sh600000: { prec: 10.72, qt: {}, m5: [['202611271330', '10.62', '10.63', '10.65', '10.59', '1', {}, '0.1']] } },
    };
    const result = parseTencentMinuteKlineResponse(payload, '600000.SH', 'm15');
    expect(result.bars).toEqual([]);
  });
});

describe('KlineProvider requests', () => {
  it('requests eastmoney daily kline with fqt=1 and lmt covering MA233', async () => {
    const captured: string[] = [];
    const provider = new KlineProvider({ fetchImpl: makeFetch(EASTMONEY_DAY_PAYLOAD, captured) });
    const res = await provider.fetchDaily('000001.SH');

    const url = captured[0];
    expect(url).toContain('https://push2his.eastmoney.com/api/qt/stock/kline/get');
    expect(url).toContain('klt=101');
    expect(url).toContain('fqt=1');
    expect(url).toContain('secid=1.000001');
    expect(url).toContain(`lmt=${DAILY_KLINE_LIMIT}`);
    // 条数必须够「MA233 预热 232 根 + 默认视窗 120 根」，否则 233 日线在视窗内断裂
    expect(DAILY_KLINE_LIMIT).toBeGreaterThanOrEqual(233 + 120 - 1);

    expect(res.source).toBe('eastmoney');
    expect(res.degraded).toBe(false);
    expect(res.name).toBe('浦发银行');
    // 昨收取 K 线倒数第二根收盘价（10.69），不是上游 preKPrice（10.72）
    expect(res.preClose).toBe(10.69);
  });

  it('requests tencent mkline with the matching minute period and n=800', async () => {
    const captured: string[] = [];
    const provider = new KlineProvider({ fetchImpl: makeFetch(TENCENT_M15_PAYLOAD, captured) });
    const res = await provider.fetchMinute('600000.SH', 'm15');

    const url = captured[0];
    expect(url).toContain('https://ifzq.gtimg.cn/appstock/app/kline/mkline');
    expect(url).toContain('param=sh600000,m15,,800');

    expect(res.source).toBe('tencent');
    expect(res.period).toBe('m15');
    expect(res.bars).toHaveLength(3);
  });

  it('marks the response degraded with a reason instead of throwing on empty bars', async () => {
    const provider = new KlineProvider({ fetchImpl: makeFetch({ data: { klines: null } }) });
    const res = await provider.fetchDaily('600000.SH');
    expect(res.bars).toEqual([]);
    expect(res.degraded).toBe(true);
    expect(res.degradedReason).toContain('600000.SH');
  });

  it('throws ProviderRequestError on invalid JSON', async () => {
    const badFetch = vi.fn(
      async () => new Response('<html>oops</html>', { status: 200 })
    ) as unknown as FetchLike;
    const provider = new KlineProvider({ fetchImpl: badFetch });
    await expect(provider.fetchDaily('600000.SH')).rejects.toBeInstanceOf(ProviderRequestError);
  });
});

describe('parseTencentDailyKlineResponse', () => {
  it('parses qfqday rows and converts hand to shares', () => {
    const payload = {
      code: 0,
      data: {
        sz002384: {
          prec: 101.09,
          qt: { sz002384: ['51', '东山精密', '002384'] },
          qfqday: [
            ['2026-12-08', '72.560', '74.980', '76.160', '71.400', '1045697.000'],
            ['2026-12-09', '73.96', '73.33', '75.65', '72.50', '809442'],
          ],
        },
      },
    };
    const { bars, name, preClose } = parseTencentDailyKlineResponse(payload, '002384.SZ');

    expect(name).toBe('东山精密');
    expect(bars).toHaveLength(2);
    expect(bars[1]).toEqual({
      time: '2026-12-09',
      open: 73.96,
      close: 73.33,
      high: 75.65,
      low: 72.5,
      volume: 809442 * 100,
      // 腾讯日K无成交额字段，绝不用 0 或估值填充
      amount: null,
    });
    // 昨收取序列倒数第二根收盘价，不用上游 prec（101.09 是参考价，不是昨收）
    expect(preClose).toBe(74.98);
  });

  it('accepts the plain day key used by indices', () => {
    const payload = {
      data: { sh000001: { qt: {}, day: [['2026-12-09', '3630.07', '3635.07', '3644.24', '3613.72', '434697901']] } },
    };
    const { bars } = parseTencentDailyKlineResponse(payload, '000001.SH');
    expect(bars).toHaveLength(1);
    expect(bars[0].close).toBe(3635.07);
  });

  it('drops malformed rows and returns empty for an unknown symbol node', () => {
    const payload = {
      data: {
        sh600000: {
          qt: {},
          qfqday: [
            // 收盘价缺失 → 丢弃
            ['2026-12-09', '10.62', '', '10.65', '10.59', '62708'],
            // 紧凑日期 YYYYMMDD 也接受（normalizeDateStr 兼容两种写法）
            ['20261209', '10.62', '10.63', '10.65', '10.59', '62708'],
            ['2026-12-08', '10.60', '10.63', '10.65', '10.59', '62708'],
          ],
        },
      },
    };
    const bars = parseTencentDailyKlineResponse(payload, '600000.SH').bars;
    expect(bars.map((b) => b.time)).toEqual(['2026-12-08', '2026-12-09']);
    expect(parseTencentDailyKlineResponse({ data: {} }, '600000.SH')).toEqual({
      bars: [],
      name: null,
      preClose: null,
    });
  });
});

describe('KlineProvider daily fallback', () => {
  it('switches to tencent daily kline when eastmoney drops the connection', async () => {
    const captured: string[] = [];
    const socketFetch = vi.fn(async (url: string | URL | Request) => {
      captured.push(String(url));
      if (String(url).includes('eastmoney')) {
        // 复刻 undici 在服务端主动断连时抛出的 SocketError
        const err = new TypeError('fetch failed');
        (err as unknown as { cause: unknown }).cause = { code: 'UND_ERR_SOCKET' };
        throw err;
      }
      return new Response(JSON.stringify(TENCENT_DAY_PAYLOAD), { status: 200 });
    }) as unknown as FetchLike;

    const provider = new KlineProvider({ fetchImpl: socketFetch });
    const res = await provider.fetchDaily('002384.SZ');

    expect(captured[0]).toContain('push2his.eastmoney.com');
    expect(captured[1]).toContain('web.ifzq.gtimg.cn/appstock/app/fqkline/get');
    expect(captured[1]).toContain('param=sz002384,day,,,500,qfq');
    expect(captured[1]).toContain(`,,,${DAILY_KLINE_LIMIT},qfq`);

    expect(res.source).toBe('tencent');
    expect(res.bars).toHaveLength(2);
    expect(res.preClose).toBe(74.98);
    // 主源失败由备用源补齐：必须让界面能看出发生了切换
    expect(res.degraded).toBe(true);
    expect(res.degradedReason).toContain('东方财富');
    expect(res.degradedReason).toContain('腾讯');
  });

  it('also falls back when eastmoney returns an empty series', async () => {
    const fallbackFetch = vi.fn(async (url: string | URL | Request) => {
      const payload = String(url).includes('eastmoney')
        ? { data: { klines: [] } }
        : TENCENT_DAY_PAYLOAD;
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as FetchLike;

    const provider = new KlineProvider({ fetchImpl: fallbackFetch });
    const res = await provider.fetchDaily('002384.SZ');
    expect(res.source).toBe('tencent');
    expect(res.bars).toHaveLength(2);
    expect(res.degraded).toBe(true);
  });

  it('throws the primary error when both sources fail', async () => {
    const bothFailFetch = vi.fn(async (url: string | URL | Request) => {
      let message = 'boom';
      if (String(url).includes('eastmoney')) {
        const err = new TypeError('fetch failed');
        (err as unknown as { cause: unknown }).cause = { code: 'UND_ERR_SOCKET' };
        throw err;
      }
      message = 'tencent boom';
      throw new TypeError(message);
    }) as unknown as FetchLike;

    const provider = new KlineProvider({ fetchImpl: bothFailFetch });
    await expect(provider.fetchDaily('002384.SZ')).rejects.toThrow(/UND_ERR_SOCKET/);
  });
});
