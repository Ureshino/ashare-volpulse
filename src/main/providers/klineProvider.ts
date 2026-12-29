import type {
  KlineBarRow,
  KlinePeriod,
  KlineResponse,
  MinuteKlinePeriod,
} from '../../shared/kline';
import {
  DAILY_KLINE_LIMIT,
  MINUTE_KLINE_LIMIT,
  isValidMinutePeriod,
} from '../../shared/kline';
import type { ProviderId } from '../../shared/types';
import {
  fetchBufferWithTimeout,
  normalizeDateStr,
  parseStrictFiniteNumber,
  toEastmoneySecid,
  toTxSinaCode,
} from './http';
import { ProviderRequestError, type FetchLike } from './types';

const EASTMONEY_REFERER = 'https://quote.eastmoney.com/';
const TENCENT_REFERER = 'https://gu.qq.com/';

export interface KlineProviderOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * 单次取数选项。
 * - `limit`：只取最近 N 根（增量刷新用）。不传则按 DAILY/MINUTE_KLINE_LIMIT 取满，
 *   保证 MA233 有足够预热。上限不得越过全量条数，否则会上游直接给截断值。
 */
export interface KlineFetchOptions {
  limit?: number;
}

export interface KlineQualityReport {
  valid: boolean;
  issues: string[];
}

/** 检查已解析 K 线，避免异常价格、负成交量和时间倒序进入图表。 */
export function validateKlineQuality(bars: readonly KlineBarRow[]): KlineQualityReport {
  const issues: string[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!(b.open > 0 && b.close > 0 && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close))) {
      issues.push(`第 ${i + 1} 根 OHLC 不一致`);
    }
    if (b.volume !== null && (!Number.isFinite(b.volume) || b.volume < 0)) issues.push(`第 ${i + 1} 根成交量异常`);
    if (b.amount !== null && (!Number.isFinite(b.amount) || b.amount < 0)) issues.push(`第 ${i + 1} 根成交额异常`);
    if (i > 0 && b.time <= bars[i - 1].time) issues.push('K 线时间未严格递增');
  }
  return { valid: issues.length === 0, issues: [...new Set(issues)].slice(0, 3) };
}

/** 把请求根数夹到 [1, max]；非法值一律退回 max（绝不把 0/NaN 发到上游） */
function clampKlineLimit(limit: number | undefined, max: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return max;
  return Math.min(Math.floor(limit), max);
}

/** 把上游错误压成一句可读原因（剥掉 `[provider]` 前缀，中文化网络错误） */
function describeProviderError(err: unknown): string {
  if (err instanceof ProviderRequestError) {
    const raw = err.message.replace(/^\[[^\]]+\]\s*/, '');
    const network = raw.match(/^Network request failed:\s*(.+)$/);
    if (network) return `网络请求失败 ${network[1]}`;
    return raw;
  }
  return err instanceof Error ? err.message : String(err);
}

/** 腾讯 mkline 的周期参数 */
const TENCENT_MINUTE_PERIOD_PARAM: Record<MinuteKlinePeriod, string> = {
  m5: 'm5',
  m15: 'm15',
  m30: 'm30',
  m60: 'm60',
  m120: 'm120',
};

interface EastmoneyKlinePayload {
  rc?: number;
  data?: {
    code?: string;
    name?: string;
    decimal?: number;
    preKPrice?: number;
    klines?: string[] | null;
  } | null;
}

interface TencentDailyKlinePayload {
  code?: number;
  msg?: string;
  data?: Record<
    string,
    {
      prec?: number | string;
      qt?: Record<string, unknown[]>;
      /** 前复权序列（请求带 qfq 时为该键） */
      qfqday?: string[][] | null;
      /** 不复权序列；指数与「无复权档」标的只有这个键 */
      day?: string[][] | null;
    }
  >;
}

interface TencentMklinePayload {
  code?: number;
  msg?: string;
  data?: Record<
    string,
    {
      prec?: number | string;
      qt?: Record<string, unknown[]>;
      m5?: string[][] | null;
      m15?: string[][] | null;
      m30?: string[][] | null;
      m60?: string[][] | null;
      m120?: string[][] | null;
    }
  >;
}

/**
 * 解析东方财富 push2his kline 日K响应（fqt=1 前复权）。
 * klines 元素格式：`日期,开,收,高,低,成交量(手),成交额(元)`
 * 任一行字段非法则整行丢弃，绝不补零。
 */
export function parseEastmoneyKlineResponse(
  payload: unknown,
  symbol: string,
  period: KlinePeriod = 'day'
): KlineBarRow[] {
  const json = payload as EastmoneyKlinePayload;
  const rows = json?.data?.klines;
  if (!Array.isArray(rows)) return [];

  const bars: KlineBarRow[] = [];
  for (const row of rows) {
    if (typeof row !== 'string') continue;
    const parts = row.split(',');
    if (parts.length < 6) continue;

    const time = normalizeDateStr(parts[0]);
    const open = parseStrictFiniteNumber(parts[1]);
    const close = parseStrictFiniteNumber(parts[2]);
    const high = parseStrictFiniteNumber(parts[3]);
    const low = parseStrictFiniteNumber(parts[4]);
    const volumeHands = parseStrictFiniteNumber(parts[5]);
    const amount = parts.length >= 7 ? parseStrictFiniteNumber(parts[6]) : Number.NaN;

    if (!time || !Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low)) continue;

    bars.push({
      time,
      open,
      close,
      high,
      low,
      volume: Number.isFinite(volumeHands) ? volumeHands * 100 : null,
      amount: Number.isFinite(amount) ? amount : null,
    });
  }

  // 服务端已按时间升序返回，这里再兜一次，防止上游改序导致均线错位
  bars.sort((a, b) => a.time.localeCompare(b.time));
  void symbol;
  void period;
  return bars;
}

/**
 * 从东财 kline 响应里取标的名称与昨收。
 *
 * 注意：`data.preKPrice` **不是昨收**，不能用。实测它与真实昨收不符：
 * `0.002384` 东山精密 preKPrice=72.7（真实昨收 72.52）、`0.300750` 宁德时代
 * preKPrice=227.37（真实昨收 204.22）、`1.600519` 贵州茅台 preKPrice=1460（真实 1469）。
 * 它是上游的「参考价/上一报告期收盘」，且与 fqt 复权参数无关（fqt=0 与 fqt=1 取值相同）。
 * 因此昨收改为从 K 线序列本身推导：最后一根（当日）的前收盘即倒数第二根收盘价，
 * 与快照 prevClose 口径一致。序列不足两根时返回 null，绝不补零。
 */
export function parseEastmoneyKlineMeta(payload: unknown): {
  name: string | null;
  preClose: number | null;
} {
  const json = payload as EastmoneyKlinePayload;
  const name = typeof json?.data?.name === 'string' ? json.data.name : null;
  const bars = parseEastmoneyKlineResponse(json, '', 'day');
  const raw = bars.length >= 2 ? bars[bars.length - 2].close : Number.NaN;
  return { name, preClose: Number.isFinite(raw) && raw > 0 ? raw : null };
}

/**
 * 解析腾讯 fqkline 日K响应。
 * 元素格式：`["YYYY-MM-DD", 开, 收, 高, 低, 成交量(手)]`——注意第 3、4 位是
 * 收/高，与东财 `日期,开,收,高,低,量` 顺序一致，但仍逐位显式取，不依赖位置巧合。
 * 腾讯日K**不提供成交额**，amount 固定为 null（与分钟K同口径），绝不估填。
 *
 * 请求带 `qfq` 时个股返回 `qfqday` 键；指数与部分无复权档标的只返回 `day` 键，
 * 两个键都接受，`qfqday` 优先（有前复权就用前复权，与东财 fqt=1 口径对齐）。
 */
export function parseTencentDailyKlineResponse(
  payload: unknown,
  symbol: string
): { bars: KlineBarRow[]; name: string | null; preClose: number | null } {
  const json = payload as TencentDailyKlinePayload;
  const txCode = toTxSinaCode(symbol);
  const node = json?.data?.[txCode];
  if (!node) return { bars: [], name: null, preClose: null };

  const rows = (node.qfqday ?? node.day) as string[][] | null | undefined;
  if (!Array.isArray(rows)) return { bars: [], name: null, preClose: null };

  const bars: KlineBarRow[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;

    const time = normalizeDateStr(String(row[0] ?? ''));
    const open = parseStrictFiniteNumber(row[1]);
    const close = parseStrictFiniteNumber(row[2]);
    const high = parseStrictFiniteNumber(row[3]);
    const low = parseStrictFiniteNumber(row[4]);
    const volumeHands = parseStrictFiniteNumber(row[5]);

    if (!time || !Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low)) continue;

    bars.push({
      time,
      open,
      close,
      high,
      low,
      volume: Number.isFinite(volumeHands) ? volumeHands * 100 : null,
      amount: null,
    });
  }

  bars.sort((a, b) => a.time.localeCompare(b.time));

  const qtEntry = node.qt?.[txCode];
  const name =
    Array.isArray(qtEntry) && typeof qtEntry[1] === 'string' && qtEntry[1].trim()
      ? qtEntry[1].trim()
      : null;

  // 昨收与东财口径一致：取序列倒数第二根收盘价，不用上游 prec
  // （腾讯 prec 实为「上一报告期参考价」，实测 sz002384 为 101.09 而真实昨收 74.98）
  const prevClose = bars.length >= 2 ? bars[bars.length - 2].close : Number.NaN;

  return {
    bars,
    name,
    preClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
  };
}

/**
 * 解析腾讯 mkline 分钟K响应。
 * 元素格式：`["YYYYMMDDHHmm", 开, 收, 高, 低, 成交量(手), {}, 换手率]`
 * 成交量 ×100 转股；腾讯不提供成交额字段，amount 固定为 null。
 */
export function parseTencentMinuteKlineResponse(
  payload: unknown,
  symbol: string,
  period: MinuteKlinePeriod
): { bars: KlineBarRow[]; name: string | null; preClose: number | null } {
  const json = payload as TencentMklinePayload;
  const txCode = toTxSinaCode(symbol);
  const node = json?.data?.[txCode];
  if (!node) return { bars: [], name: null, preClose: null };

  const rows = node[TENCENT_MINUTE_PERIOD_PARAM[period] as keyof typeof node] as
    | string[][]
    | null
    | undefined;
  if (!Array.isArray(rows)) {
    return { bars: [], name: null, preClose: null };
  }

  const bars: KlineBarRow[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const rawTime = String(row[0] ?? '').trim();
    // 12 位 YYYYMMDDHHmm（腾讯 mkline 实际格式，例：202611271400）
    if (!/^\d{12}$/.test(rawTime)) continue;

    const open = parseStrictFiniteNumber(row[1]);
    const close = parseStrictFiniteNumber(row[2]);
    const high = parseStrictFiniteNumber(row[3]);
    const low = parseStrictFiniteNumber(row[4]);
    const volumeHands = parseStrictFiniteNumber(row[5]);
    if (!Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low)) continue;

    const time = `${rawTime.slice(0, 4)}-${rawTime.slice(4, 6)}-${rawTime.slice(6, 8)} ${rawTime.slice(8, 10)}:${rawTime.slice(10, 12)}`;
    bars.push({
      time,
      open,
      close,
      high,
      low,
      volume: Number.isFinite(volumeHands) ? volumeHands * 100 : null,
      amount: null,
    });
  }

  bars.sort((a, b) => a.time.localeCompare(b.time));

  const prec = parseStrictFiniteNumber(node.prec);
  const qtEntry = node.qt?.[txCode];
  const name =
    Array.isArray(qtEntry) && typeof qtEntry[1] === 'string' && qtEntry[1].trim()
      ? qtEntry[1].trim()
      : null;

  return {
    bars,
    name,
    preClose: Number.isFinite(prec) && prec > 0 ? prec : null,
  };
}

/**
 * K 线取数适配器：
 * - 日K 主源东方财富 push2his kline（fqt=1 前复权；条数见 DAILY_KLINE_LIMIT，
 *   需同时满足 MA233 预热 232 根 + 默认视窗 120 根，否则 233 日线在视窗内断裂）；
 *   东财该端点会主动断连（表现为 undici UND_ERR_SOCKET），故失败后自动切腾讯
 *   fqkline 日K 兜底（qfq 前复权，实测 500 根可用），切换后在响应里标记降级。
 * - 分钟K 走腾讯 mkline（前复权口径，n=800 上限；东财分钟最多 496 根，算不出 MA233）
 */
export class KlineProvider {
  private readonly fetchImpl?: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: KlineProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async request(
    provider: ProviderId,
    url: string,
    referer: string
  ): Promise<{ status: number; text: string }> {
    const res = await fetchBufferWithTimeout({
      provider,
      url,
      headers: { Referer: referer },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    return { status: res.status, text: res.buffer.toString('utf8') };
  }

  private parseJson(raw: string, provider: ProviderId, label: string, status: number): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      throw new ProviderRequestError({
        provider,
        message: `Invalid JSON in ${label}`,
        httpStatus: status,
        retryable: true,
      });
    }
  }

  async fetchDaily(symbol: string, options: KlineFetchOptions = {}): Promise<KlineResponse> {
    const limit = clampKlineLimit(options.limit, DAILY_KLINE_LIMIT);
    // 主源东财，失败（含端点被上游主动断连）自动切腾讯日K
    let primaryError: unknown = null;
    try {
      const eastmoney = await this.fetchDailyFromEastmoney(symbol, limit);
      // 东财返回空序列时也值得再试腾讯，避免单源空数据直接判降级
      if (eastmoney.bars.length > 0) return eastmoney;
      primaryError = new Error('东方财富返回空日K序列');
    } catch (err) {
      primaryError = err;
    }

    try {
      const fallback = await this.fetchDailyFromTencent(symbol, limit);
      if (fallback.bars.length > 0) {
        return {
          ...fallback,
          // 主源失败后由备用源补齐：明确标记降级，让界面能看到「已切换数据源」
          degraded: true,
          degradedReason: `东方财富日K不可用（${describeProviderError(primaryError)}），已切换腾讯财经`,
        };
      }
      return fallback;
    } catch (fallbackError) {
      // 两源都失败：优先抛真正来自上游的那个错误（空序列占位错误没有诊断价值）
      const primary = primaryError instanceof ProviderRequestError ? primaryError : null;
      throw primary ?? fallbackError;
    }
  }

  private async fetchDailyFromEastmoney(symbol: string, limit: number): Promise<KlineResponse> {
    const secid = toEastmoneySecid(symbol);
    const url =
      'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
      '?fields1=f1,f2,f3,f4,f5,f6' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57' +
      '&klt=101&fqt=1&end=20500101' +
      `&lmt=${limit}&secid=${secid}`;

    const { status, text } = await this.request('eastmoney', url, EASTMONEY_REFERER);
    const json = this.parseJson(text, 'eastmoney', 'kline response', status);
    const bars = parseEastmoneyKlineResponse(json, symbol, 'day');
    const meta = parseEastmoneyKlineMeta(json);
    const quality = validateKlineQuality(bars);

    if (bars.length === 0) {
      return {
        symbol,
        name: meta.name,
        period: 'day',
        bars: [],
        preClose: meta.preClose,
        source: 'eastmoney',
        degraded: true,
        degradedReason: `暂无 ${symbol} 日K数据`,
      };
    }

    return {
      symbol,
      name: meta.name,
      period: 'day',
      bars,
      preClose: meta.preClose,
      source: 'eastmoney',
      degraded: !quality.valid,
      degradedReason: quality.valid ? null : `行情数据质量异常：${quality.issues.join('，')}`,
    };
  }

  private async fetchDailyFromTencent(symbol: string, limit: number): Promise<KlineResponse> {
    const txCode = toTxSinaCode(symbol);
    const url =
      'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get' +
      `?param=${txCode},day,,,${limit},qfq`;

    const { status, text } = await this.request('tencent', url, TENCENT_REFERER);
    const json = this.parseJson(text, 'tencent', 'fqkline response', status);
    const parsed = parseTencentDailyKlineResponse(json, symbol);
    const quality = validateKlineQuality(parsed.bars);

    if (parsed.bars.length === 0) {
      return {
        symbol,
        name: parsed.name,
        period: 'day',
        bars: [],
        preClose: parsed.preClose,
        source: 'tencent',
        degraded: true,
        degradedReason: `暂无 ${symbol} 日K数据`,
      };
    }

    return {
      symbol,
      name: parsed.name,
      period: 'day',
      bars: parsed.bars,
      preClose: parsed.preClose,
      source: 'tencent',
      degraded: !quality.valid,
      degradedReason: quality.valid ? null : `行情数据质量异常：${quality.issues.join('，')}`,
    };
  }

  async fetchMinute(
    symbol: string,
    period: MinuteKlinePeriod,
    options: KlineFetchOptions = {}
  ): Promise<KlineResponse> {
    if (!isValidMinutePeriod(period)) {
      throw new ProviderRequestError({
        provider: 'tencent',
        message: `Unsupported minute kline period: ${String(period)}`,
        retryable: false,
      });
    }

    const limit = clampKlineLimit(options.limit, MINUTE_KLINE_LIMIT);
    const txCode = toTxSinaCode(symbol);
    const url =
      'https://ifzq.gtimg.cn/appstock/app/kline/mkline' +
      `?param=${txCode},${TENCENT_MINUTE_PERIOD_PARAM[period]},,${limit}`;

    const { status, text } = await this.request('tencent', url, TENCENT_REFERER);
    const json = this.parseJson(text, 'tencent', 'mkline response', status);
    const parsed = parseTencentMinuteKlineResponse(json, symbol, period);
    const quality = validateKlineQuality(parsed.bars);

    if (parsed.bars.length === 0) {
      return {
        symbol,
        name: parsed.name,
        period,
        bars: [],
        preClose: parsed.preClose,
        source: 'tencent',
        degraded: true,
        degradedReason: `暂无 ${symbol} ${period} 分钟K数据`,
      };
    }

    return {
      symbol,
      name: parsed.name,
      period,
      bars: parsed.bars,
      preClose: parsed.preClose,
      source: 'tencent',
      degraded: !quality.valid,
      degradedReason: quality.valid ? null : `行情数据质量异常：${quality.issues.join('，')}`,
    };
  }
}
