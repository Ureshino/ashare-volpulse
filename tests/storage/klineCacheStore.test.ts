import { describe, expect, it, vi } from 'vitest';
import {
  KLINE_CACHE_MAX_AGE_MS,
  KlineCacheStore,
  parseKlineCacheEntry,
  type KlineCacheEntry,
  type KlineCacheFs,
} from '../../src/main/storage/klineCacheStore';
import { KLINE_CACHE_VERSION } from '../../src/core/klineCachePolicy';
import type { KlineBarRow } from '../../src/shared/kline';

/** 内存文件系统桩：只实现 store 用到的 7 个方法 */
function createMemoryFs(): KlineCacheFs & { files: Map<string, string>; mtimes: Map<string, number> } {
  const files = new Map<string, string>();
  const mtimes = new Map<string, number>();
  return {
    files,
    mtimes,
    readFileSync(filePath) {
      const content = files.get(filePath);
      if (content === undefined) {
        const err = new Error(`ENOENT: ${filePath}`);
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }
      return content;
    },
    writeFileSync(filePath, data) {
      files.set(filePath, data);
    },
    renameSync(from, to) {
      const content = files.get(from);
      if (content === undefined) throw new Error(`ENOENT: ${from}`);
      files.delete(from);
      files.set(to, content);
    },
    unlinkSync(filePath) {
      if (!files.delete(filePath)) throw new Error(`ENOENT: ${filePath}`);
    },
    mkdirSync() {
      // 内存桩无需真实目录
    },
    readdirSync(dirPath) {
      const prefix = `${dirPath}/`;
      return [...files.keys()]
        .filter((file) => file.startsWith(prefix))
        .map((file) => file.slice(prefix.length));
    },
    statSync(filePath) {
      if (!files.has(filePath)) throw new Error(`ENOENT: ${filePath}`);
      return { mtimeMs: mtimes.get(filePath) ?? 0 };
    },
  };
}

const DIR = '/userData/kline-cache';

function bars(count: number, startDate = '2026-11-01'): KlineBarRow[] {
  return Array.from({ length: count }, (_, i) => {
    const day = String(1 + (i % 28)).padStart(2, '0');
    return {
      time: `${startDate.slice(0, 8)}${day}`,
      open: 10 + i,
      close: 10 + i,
      high: 11 + i,
      low: 9 + i,
      volume: 1000,
      amount: null,
    };
  });
}

function entry(overrides: Partial<KlineCacheEntry> = {}): KlineCacheEntry {
  return {
    version: KLINE_CACHE_VERSION,
    symbol: '600519.SH',
    period: 'day',
    name: '贵州茅台',
    source: 'eastmoney',
    degraded: false,
    degradedReason: null,
    cachedAt: 1_700_000_000_000,
    lastBarDate: '2026-11-01',
    bars: bars(3),
    ...overrides,
  };
}

describe('KlineCacheStore', () => {
  it('写入后可原样读回（含昨收推导所需的序列）', () => {
    const fsImpl = createMemoryFs();
    const store = new KlineCacheStore({ dir: DIR, fsImpl });

    expect(store.write(entry())).toBe(true);
    const read = store.read('600519.SH', 'day');
    expect(read?.symbol).toBe('600519.SH');
    expect(read?.name).toBe('贵州茅台');
    expect(read?.bars).toHaveLength(3);
  });

  it('未写过的标的返回 null 而不是抛错', () => {
    const store = new KlineCacheStore({ dir: DIR, fsImpl: createMemoryFs() });
    expect(store.read('600519.SH', 'day')).toBeNull();
  });

  it('代码非法时拒绝拼接文件路径，读写都退化', () => {
    const store = new KlineCacheStore({ dir: DIR, fsImpl: createMemoryFs() });
    expect(store.fileNameFor('../../etc/passwd', 'day')).toBeNull();
    expect(store.fileNameFor('600519.XX', 'day')).toBeNull();
    expect(store.fileNameFor('60051.SH', 'day')).toBeNull();
    expect(store.write(entry({ symbol: '../../etc/passwd' }))).toBe(false);
    expect(store.read('../../etc/passwd', 'day')).toBeNull();
  });

  it('损坏的 JSON 按未命中处理并删除坏文件', () => {
    const fsImpl = createMemoryFs();
    const store = new KlineCacheStore({ dir: DIR, fsImpl });
    store.write(entry());
    fsImpl.files.set(`${DIR}/600519.SH_day.json`, '{not json');

    expect(store.read('600519.SH', 'day')).toBeNull();
    expect(fsImpl.files.has(`${DIR}/600519.SH_day.json`)).toBe(false);
  });

  it('版本不符按未命中处理（升级后不复用旧结构）', () => {
    const fsImpl = createMemoryFs();
    const store = new KlineCacheStore({ dir: DIR, fsImpl });
    store.write(entry({ version: KLINE_CACHE_VERSION + 1 }));
    expect(store.read('600519.SH', 'day')).toBeNull();
  });

  it('写失败只告警不抛错，避免缓存把正常取数变成错误', () => {
    const fsImpl = createMemoryFs();
    const writeSpy = vi.spyOn(fsImpl, 'writeFileSync').mockImplementation(() => {
      throw new Error('EACCES');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new KlineCacheStore({ dir: DIR, fsImpl });

    expect(() => store.write(entry())).not.toThrow();
    expect(store.write(entry())).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    writeSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('写入走临时文件再 rename，不留半截 JSON', () => {
    const fsImpl = createMemoryFs();
    const store = new KlineCacheStore({ dir: DIR, fsImpl });
    store.write(entry());
    expect(fsImpl.files.has(`${DIR}/600519.SH_day.json.tmp`)).toBe(false);
    expect(fsImpl.files.has(`${DIR}/600519.SH_day.json`)).toBe(true);
  });

  it('remove 对不存在的文件静默成功', () => {
    const store = new KlineCacheStore({ dir: DIR, fsImpl: createMemoryFs() });
    expect(() => store.remove('600519.SH', 'day')).not.toThrow();
  });

  it('pruneStale 只清理超龄文件', () => {
    const fsImpl = createMemoryFs();
    const store = new KlineCacheStore({ dir: DIR, fsImpl });
    const nowMs = 1_800_000_000_000;
    store.write(entry({ cachedAt: nowMs }));
    store.write(entry({ symbol: '000001.SZ', period: 'm15' }));

    fsImpl.mtimes.set(`${DIR}/600519.SH_day.json`, nowMs);
    fsImpl.mtimes.set(`${DIR}/000001.SZ_m15.json`, nowMs - KLINE_CACHE_MAX_AGE_MS - 1);

    expect(store.pruneStale(nowMs)).toBe(1);
    expect(store.read('600519.SH', 'day')).not.toBeNull();
    expect(store.read('000001.SZ', 'm15')).toBeNull();
  });

  it('目录不存在时 pruneStale 返回 0 而不抛错', () => {
    const fsImpl = createMemoryFs();
    vi.spyOn(fsImpl, 'readdirSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    const store = new KlineCacheStore({ dir: DIR, fsImpl });
    expect(store.pruneStale(Date.now())).toBe(0);
  });
});

describe('parseKlineCacheEntry', () => {
  const expected = { symbol: '600519.SH', period: 'day' as const };

  it('拒绝标的或周期与文件名不符的内容（防止改名串档）', () => {
    const raw = JSON.stringify(entry({ symbol: '000001.SZ' }));
    expect(parseKlineCacheEntry(raw, expected)).toBeNull();

    const rawPeriod = JSON.stringify(entry({ period: 'm5' }));
    expect(parseKlineCacheEntry(rawPeriod, expected)).toBeNull();
  });

  it('丢弃坏行并保持时间升序，不补占位', () => {
    const dirty = entry({
      bars: [
        { time: '2026-11-03', open: 1, close: 12, high: 12, low: 1, volume: null, amount: null },
        { time: 'bad', open: 1, close: 11, high: 12, low: 1, volume: null, amount: null },
        { time: '2026-11-01', open: 1, close: 10, high: 12, low: 1, volume: null, amount: null },
        { time: '2026-11-02', open: 1, close: 0, high: 12, low: 1, volume: null, amount: null },
        { time: '2026-11-04', open: 1, close: 13, high: 12, low: 1, volume: null, amount: null },
      ],
    });
    const parsed = parseKlineCacheEntry(JSON.stringify(dirty), expected);
    expect(parsed?.bars.map((b) => b.time)).toEqual(['2026-11-01', '2026-11-03', '2026-11-04']);
  });

  it('最后一根全坏导致空序列时按未命中处理', () => {
    const raw = JSON.stringify({
      ...entry(),
      bars: [{ time: 'x', open: 1, close: 1, high: 1, low: 1 }],
    });
    expect(parseKlineCacheEntry(raw, expected)).toBeNull();
  });

  it('lastBarDate 缺失时由序列回推', () => {
    const raw = JSON.stringify({ ...entry(), lastBarDate: undefined });
    // bars(3) 生成 11-01 / 11-02 / 11-03，应回推最后一根
    expect(parseKlineCacheEntry(raw, expected)?.lastBarDate).toBe('2026-11-03');
  });

  it('source 只接受已知枚举，其余归一到东财', () => {
    const raw = JSON.stringify({ ...entry(), source: 'unknown' });
    expect(parseKlineCacheEntry(raw, expected)?.source).toBe('eastmoney');
  });
});
