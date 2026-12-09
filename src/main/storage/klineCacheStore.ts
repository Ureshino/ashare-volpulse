/**
 * K 线本地文件缓存（一个标的的一个周期一份 JSON 文件）。
 *
 * 为什么用文件而不是 SQLite：自选股量级只有几只到几十只，每个周期最多 800 根，
 * 单文件 20~80KB；文件天然按 key 分片，写入只需落一份小文件，不需要动库结构，
 * 也不需要和轮询写库抢事务。等自选股规模上来了再迁到 SQLite（对外只暴露
 * read/write/remove/prune 四个方法，替换实现不影响调用方）。
 *
 * 落盘位置：`<userData>/kline-cache/<symbol>_<period>.json`
 *
 * 失败策略：**缓存永远不是真相来源**。读失败（文件缺失、JSON 损坏、版本不符、
 * 字段非法）一律当未命中返回 null，让上层正常回源；写失败只告警不抛错，
 * 绝不因为写不了缓存而让一次正常取数变成错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { KlineBarRow, KlinePeriod } from '../../shared/kline';
import type { ProviderId } from '../../shared/types';
import { KLINE_CACHE_VERSION } from '../../core/klineCachePolicy';

/** 缓存目录名（位于 Electron userData 下） */
export const KLINE_CACHE_DIRNAME = 'kline-cache';

/** 缓存文件最长保留时间：超过就认为不会再被访问（自选股增删会留下孤儿文件） */
export const KLINE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** 一份缓存文件的内容 */
export interface KlineCacheEntry {
  version: number;
  symbol: string;
  period: KlinePeriod;
  name: string | null;
  source: ProviderId;
  degraded: boolean;
  degradedReason: string | null;
  /** 写入时间（毫秒时间戳），TTL 判定用 */
  cachedAt: number;
  /** 最后一根的上海日期（YYYY-MM-DD），跨日失效判定用 */
  lastBarDate: string | null;
  bars: KlineBarRow[];
}

/** 最小文件系统抽象，便于单测注入桩（无需真实磁盘） */
export interface KlineCacheFs {
  readFileSync(filePath: string, encoding: 'utf8'): string;
  writeFileSync(filePath: string, data: string, options: { encoding: 'utf8' }): void;
  renameSync(from: string, to: string): void;
  unlinkSync(filePath: string): void;
  mkdirSync(dirPath: string, options: { recursive: true }): void;
  readdirSync(dirPath: string): string[];
  statSync(filePath: string): { mtimeMs: number };
}

/** A 股代码：只接受 6 位数字 + 沪深后缀，顺带挡住路径穿越 */
const CACHE_SYMBOL_PATTERN = /^\d{6}\.(SH|SZ)$/;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 逐根校验，丢弃上游改动或文件截断造成的坏行，绝不补占位 */
function sanitizeBars(raw: unknown): KlineBarRow[] {
  if (!Array.isArray(raw)) return [];
  const bars: KlineBarRow[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const time = row.time;
    if (typeof time !== 'string' || time.length < 10) continue;
    const open = row.open;
    const close = row.close;
    const high = row.high;
    const low = row.low;
    if (!isFiniteNumber(open) || !isFiniteNumber(close)) continue;
    if (!isFiniteNumber(high) || !isFiniteNumber(low)) continue;
    if (close <= 0) continue;
    const volume = isFiniteNumber(row.volume) ? row.volume : null;
    const amount = isFiniteNumber(row.amount) ? row.amount : null;
    bars.push({ time, open, close, high, low, volume, amount });
  }
  bars.sort((a, b) => a.time.localeCompare(b.time));
  return bars;
}

/**
 * 解析缓存文件内容；任何不合规都返回 null（等价于未命中）。
 */
export function parseKlineCacheEntry(
  raw: string,
  expected: { symbol: string; period: KlinePeriod }
): KlineCacheEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;

  if (obj.version !== KLINE_CACHE_VERSION) return null;
  if (obj.symbol !== expected.symbol) return null;
  if (obj.period !== expected.period) return null;
  if (!isFiniteNumber(obj.cachedAt)) return null;

  const bars = sanitizeBars(obj.bars);
  if (bars.length === 0) return null;

  const lastBarDate =
    typeof obj.lastBarDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.lastBarDate)
      ? obj.lastBarDate
      : bars[bars.length - 1].time.slice(0, 10);

  return {
    version: KLINE_CACHE_VERSION,
    symbol: expected.symbol,
    period: expected.period,
    name: typeof obj.name === 'string' ? obj.name : null,
    source: obj.source === 'tencent' ? 'tencent' : 'eastmoney',
    degraded: obj.degraded === true,
    degradedReason: typeof obj.degradedReason === 'string' ? obj.degradedReason : null,
    cachedAt: obj.cachedAt,
    lastBarDate,
    bars,
  };
}

/**
 * 文件缓存的读写门面。所有方法都不抛错（写失败只告警），
 * 让上层把「缓存」当成纯优化，而不是新的失败点。
 */
export class KlineCacheStore {
  private readonly dir: string;
  private readonly fsImpl: KlineCacheFs;

  constructor(options: { dir: string; fsImpl?: KlineCacheFs }) {
    this.dir = options.dir;
    this.fsImpl = options.fsImpl ?? fs;
  }

  /** 缓存文件绝对路径；symbol 非法时返回 null（不做任何文件名拼接） */
  fileNameFor(symbol: string, period: KlinePeriod): string | null {
    const normalized = symbol.trim().toUpperCase();
    if (!CACHE_SYMBOL_PATTERN.test(normalized)) return null;
    return path.join(this.dir, `${normalized}_${period}.json`);
  }

  read(symbol: string, period: KlinePeriod): KlineCacheEntry | null {
    const file = this.fileNameFor(symbol, period);
    if (!file) return null;
    let raw: string;
    try {
      raw = this.fsImpl.readFileSync(file, 'utf8');
    } catch {
      // 文件不存在 / 无权限：视为未命中，不告警（首次运行必然如此）
      return null;
    }
    const entry = parseKlineCacheEntry(raw, {
      symbol: symbol.trim().toUpperCase(),
      period,
    });
    if (!entry) {
      // 损坏或版本不符：直接删掉，避免每次都要解析一遍坏文件
      this.remove(symbol, period);
      return null;
    }
    return entry;
  }

  write(entry: KlineCacheEntry): boolean {
    const file = this.fileNameFor(entry.symbol, entry.period);
    if (!file) return false;
    try {
      this.fsImpl.mkdirSync(this.dir, { recursive: true });
      // 先写临时文件再 rename：避免进程被杀时留下半截 JSON
      const tmp = `${file}.tmp`;
      this.fsImpl.writeFileSync(tmp, JSON.stringify(entry), { encoding: 'utf8' });
      this.fsImpl.renameSync(tmp, file);
      return true;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[kline-cache] 写入失败（不影响取数）：${entry.symbol} ${entry.period} ${reason}`);
      return false;
    }
  }

  remove(symbol: string, period: KlinePeriod): void {
    const file = this.fileNameFor(symbol, period);
    if (!file) return;
    try {
      this.fsImpl.unlinkSync(file);
    } catch {
      // 已经不存在就算成功
    }
  }

  /** 清理长时间未更新的缓存文件（自选股移除后留下的孤儿），返回清理数量 */
  pruneStale(nowMs: number, maxAgeMs = KLINE_CACHE_MAX_AGE_MS): number {
    let names: string[];
    try {
      names = this.fsImpl.readdirSync(this.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.dir, name);
      try {
        const stat = this.fsImpl.statSync(file);
        if (nowMs - stat.mtimeMs > maxAgeMs) {
          this.fsImpl.unlinkSync(file);
          removed += 1;
        }
      } catch {
        // 单个文件处理失败不影响其余文件
      }
    }
    return removed;
  }
}
