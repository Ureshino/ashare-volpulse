import { getShanghaiParts, minuteIndexToLabel, shanghaiToTimestampMs } from '../../core/tradingClock';
import {
  CUSTOM_PROVIDER_PROTOCOL_VERSION,
  MAX_BATCH_SNAPSHOT_SYMBOLS,
  MONITORED_INDEX_NAMES,
  classifySupportedSymbol,
} from '../../shared/constants';
import type {
  CustomHttpProviderConfig,
  CustomProviderCapabilities,
  CustomProviderHealthDetail,
  CustomProviderTestInput,
  IntradayBarRow,
  IntradayDayData,
  ProviderHealthStatus,
  QuoteSnapshot,
  TickerSearchResult,
  TradingDayRow,
} from '../../shared/types';
import type { CybScopeGroup } from '../../core/baselineEngine';
import {
  chunkSymbols,
  normalizeDateStr,
  parseStrictFiniteNumber,
} from './http';
import { ProviderRequestError, type FetchLike, type MarketDataProvider } from './types';

export interface CustomHttpProviderOptions {
  getConfig: () => CustomHttpProviderConfig;
  getToken: () => string | null;
  fetchImpl?: FetchLike;
  nowFn?: () => number;
}

const THSCODE_REGEX = /^(\d{6})\.(SH|SZ)$/;
const STRICT_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_CALENDAR_LOOKBACK_DAYS = 400;
const DEFAULT_CALENDAR_LOOKAHEAD_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeThscode(raw: unknown): { symbol: string; ticker: string; exchange: 'SH' | 'SZ' } | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  const match = upper.match(THSCODE_REGEX);
  if (!match) return null;
  return {
    symbol: `${match[1]}.${match[2]}`,
    ticker: match[1],
    exchange: match[2] as 'SH' | 'SZ',
  };
}

function isValidStrictDate(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!STRICT_DATE_REGEX.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseCapabilities(raw: unknown): CustomProviderCapabilities | null {
  if (!isRecord(raw)) return null;
  return {
    snapshots: raw.snapshots === true,
    intraday: raw.intraday === true,
    calendar: raw.calendar === true,
    search: raw.search === true,
  };
}

function parseCybScopeGroup(raw: unknown): CybScopeGroup | null {
  if (raw === 'custom' || raw === 'tx_sina' || raw === 'em_hithink') {
    return raw;
  }
  return null;
}

function hasAnyCapability(caps: CustomProviderCapabilities): boolean {
  return caps.snapshots || caps.intraday || caps.calendar || caps.search;
}

function sanitizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function extractSafeErrorMessage(status: number, bodyText: string): string {
  if (status === 401 || status === 403) {
    return `认证失败（HTTP ${status}），请检查认证令牌`;
  }
  if (status === 429) {
    return `上游限流（HTTP 429）`;
  }
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
      const msg = parsed.error.message.trim().slice(0, 160);
      if (msg) return `HTTP ${status}: ${msg}`;
    }
  } catch {
    // 非 JSON 错误体直接回退到状态码说明
  }
  return `HTTP ${status}`;
}

function buildUtcDateOffset(baseDateStr: string, offsetDays: number): string {
  const baseMs = shanghaiToTimestampMs(baseDateStr, 12, 0, 0) + offsetDays * DAY_MS;
  return getShanghaiParts(baseMs).dateStr;
}

/**
 * 通用自定义 HTTP 数据源适配器（严格遵循 docs/CUSTOM_PROVIDER.md v1）。
 * - 所有请求仅通过 HTTP GET 发送 UTF-8 JSON，携带 X-Volpulse-Protocol: 1 与可选 Bearer Token；
 * - 边界层执行严格 Schema 与数值校验，绝不将非法/缺失数据补零或泄露凭据至错误消息。
 */
export class CustomHttpProvider implements MarketDataProvider {
  readonly id = 'custom' as const;

  private readonly getConfig: () => CustomHttpProviderConfig;
  private readonly getToken: () => string | null;
  private readonly fetchImpl: FetchLike;
  private readonly nowFn: () => number;

  constructor(options: CustomHttpProviderOptions) {
    this.getConfig = options.getConfig;
    this.getToken = options.getToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  getEffectiveConfig(): CustomHttpProviderConfig {
    return this.getConfig();
  }

  private redactToken(message: string, token: string | null): string {
    if (!token) return message;
    return message.includes(token) ? message.split(token).join('***') : message;
  }

  private async requestJson(params: {
    baseUrl: string;
    pathAndQuery: string;
    timeoutMs: number;
    token: string | null;
  }): Promise<{ data: unknown; latencyMs: number }> {
    const cleanBase = sanitizeBaseUrl(params.baseUrl);
    if (!cleanBase) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '自定义数据源服务地址未配置或格式非法',
        httpStatus: 0,
        retryable: false,
      });
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Volpulse-Protocol': CUSTOM_PROVIDER_PROTOCOL_VERSION,
    };
    if (params.token) {
      headers.Authorization = `Bearer ${params.token}`;
    }

    const controller = new AbortController();
    const timeoutMs = Math.max(1000, Math.min(30000, Math.round(params.timeoutMs)));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = performance.now();
    const url = `${cleanBase}${params.pathAndQuery}`;

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const text = await response.text();
      const latencyMs = Math.round((performance.now() - startedAt) * 10) / 10;

      if (!response.ok) {
        const rateLimited = response.status === 429;
        const retryable = rateLimited || response.status >= 500;
        const rawMsg = extractSafeErrorMessage(response.status, text);
        throw new ProviderRequestError({
          provider: this.id,
          message: this.redactToken(rawMsg, params.token),
          httpStatus: response.status,
          rateLimited,
          retryable,
        });
      }

      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ProviderRequestError({
          provider: this.id,
          message: '上游响应不是有效的 UTF-8 JSON',
          httpStatus: response.status,
          retryable: true,
        });
      }

      return { data, latencyMs };
    } catch (err: unknown) {
      if (err instanceof ProviderRequestError) {
        throw err;
      }
      const rawReason =
        err instanceof Error
          ? err.name === 'AbortError'
            ? `请求超时（>${timeoutMs}ms）`
            : (err.cause as { code?: string } | undefined)?.code || err.name || err.message
          : String(err);
      throw new ProviderRequestError({
        provider: this.id,
        message: this.redactToken(`网络请求失败：${rawReason}`, params.token),
        httpStatus: 0,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 探测 /v1/health（支持传入草稿配置与临时令牌用于设置页即时测试）。
   */
  async probeHealth(override?: CustomProviderTestInput): Promise<CustomProviderHealthDetail> {
    const config = this.getConfig();
    const baseUrl = override?.baseUrl ?? config.baseUrl;
    const timeoutMs = override?.timeoutMs ?? config.timeoutMs;
    const draftToken = typeof override?.token === 'string' ? override.token.trim() : '';
    const token = override
      ? draftToken || (override.useStoredToken ? this.getToken() : null)
      : this.getToken();

    const startedAt = performance.now();
    try {
      const { data, latencyMs } = await this.requestJson({
        baseUrl,
        pathAndQuery: '/v1/health',
        timeoutMs,
        token,
      });

      if (!isRecord(data)) {
        return {
          provider: this.id,
          ok: false,
          latencyMs,
          error: '健康检查响应体必须是 JSON 对象',
          protocolVersion: null,
          serverName: null,
          capabilities: null,
          cybScopeGroup: null,
        };
      }

      const protocolVersion =
        typeof data.protocolVersion === 'string' ? data.protocolVersion.trim() : null;
      const serverName =
        typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 24) : null;
      const capabilities = parseCapabilities(data.capabilities);
      const cybScopeGroup = parseCybScopeGroup(data.cybScopeGroup) ?? 'custom';

      if (data.ok !== true) {
        const remoteMsg =
          typeof data.message === 'string' && data.message.trim()
            ? this.redactToken(data.message.trim().slice(0, 160), token)
            : '服务端返回 ok=false';
        return {
          provider: this.id,
          ok: false,
          latencyMs,
          error: remoteMsg,
          protocolVersion,
          serverName,
          capabilities,
          cybScopeGroup,
        };
      }

      if (protocolVersion !== CUSTOM_PROVIDER_PROTOCOL_VERSION) {
        return {
          provider: this.id,
          ok: false,
          latencyMs,
          error: `协议版本不兼容：期望 "${CUSTOM_PROVIDER_PROTOCOL_VERSION}"，实际 "${protocolVersion ?? '缺失'}"`,
          protocolVersion,
          serverName,
          capabilities,
          cybScopeGroup,
        };
      }

      if (!capabilities || !hasAnyCapability(capabilities)) {
        return {
          provider: this.id,
          ok: false,
          latencyMs,
          error: '服务端未声明任何可用能力（capabilities 至少需有一项为 true）',
          protocolVersion,
          serverName,
          capabilities,
          cybScopeGroup,
        };
      }

      return {
        provider: this.id,
        ok: true,
        latencyMs,
        error: null,
        protocolVersion,
        serverName,
        capabilities,
        cybScopeGroup,
      };
    } catch (err: unknown) {
      const latencyMs = Math.round((performance.now() - startedAt) * 10) / 10;
      const msg =
        err instanceof Error
          ? this.redactToken(err.message.replace(/^\[custom\]\s*/, ''), token)
          : String(err);
      return {
        provider: this.id,
        ok: false,
        latencyMs,
        error: msg,
        protocolVersion: null,
        serverName: null,
        capabilities: null,
        cybScopeGroup: null,
      };
    }
  }

  async healthCheck(): Promise<ProviderHealthStatus> {
    const detail = await this.probeHealth();
    return {
      provider: detail.provider,
      ok: detail.ok,
      latencyMs: detail.latencyMs,
      error: detail.error,
    };
  }

  async fetchBatchSnapshots(
    symbols: readonly string[],
    nameLookup?: ReadonlyMap<string, string>
  ): Promise<Map<string, QuoteSnapshot>> {
    const normalizedSymbols = [
      ...new Set(
        symbols
          .map((s) => normalizeThscode(s)?.symbol ?? null)
          .filter((s): s is string => s !== null)
      ),
    ];
    const result = new Map<string, QuoteSnapshot>();
    if (normalizedSymbols.length === 0) {
      return result;
    }

    const config = this.getConfig();
    const token = this.getToken();
    const batches = chunkSymbols(normalizedSymbols, MAX_BATCH_SNAPSHOT_SYMBOLS);

    for (const batch of batches) {
      const requestedSet = new Set(batch);
      const { data } = await this.requestJson({
        baseUrl: config.baseUrl,
        pathAndQuery: `/v1/snapshots?symbols=${encodeURIComponent(batch.join(','))}`,
        timeoutMs: config.timeoutMs,
        token,
      });

      if (!isRecord(data) || !Array.isArray(data.items)) {
        throw new ProviderRequestError({
          provider: this.id,
          message: '快照响应格式无效：缺少 items 数组',
          httpStatus: 200,
          retryable: true,
        });
      }

      for (const rawItem of data.items) {
        if (!isRecord(rawItem)) continue;
        const parsedCode = normalizeThscode(rawItem.symbol);
        if (!parsedCode || !requestedSet.has(parsedCode.symbol)) continue;

        const price = parseStrictFiniteNumber(rawItem.price);
        const prevClose = parseStrictFiniteNumber(rawItem.prevClose);
        const turnover = parseStrictFiniteNumber(rawItem.turnover);
        const timestampMs = parseStrictFiniteNumber(rawItem.timestampMs);
        const tradeDate =
          typeof rawItem.tradeDate === 'string' && isValidStrictDate(rawItem.tradeDate)
            ? rawItem.tradeDate.trim()
            : null;

        if (
          !Number.isFinite(price) ||
          price < 0 ||
          !Number.isFinite(prevClose) ||
          prevClose < 0 ||
          !Number.isFinite(turnover) ||
          turnover < 0 ||
          !Number.isInteger(timestampMs) ||
          timestampMs <= 0 ||
          !tradeDate
        ) {
          continue;
        }

        const rawVol = rawItem.volumeShares;
        let volumeShares = 0;
        if (rawVol !== undefined && rawVol !== null) {
          const parsedVol = parseStrictFiniteNumber(rawVol);
          if (!Number.isFinite(parsedVol) || parsedVol < 0) continue;
          volumeShares = parsedVol;
        }

        let open = price;
        if (rawItem.open !== undefined && rawItem.open !== null) {
          const parsedOpen = parseStrictFiniteNumber(rawItem.open);
          if (!Number.isFinite(parsedOpen) || parsedOpen < 0) continue;
          open = parsedOpen;
        }
        let high = price;
        if (rawItem.high !== undefined && rawItem.high !== null) {
          const parsedHigh = parseStrictFiniteNumber(rawItem.high);
          if (!Number.isFinite(parsedHigh) || parsedHigh < 0) continue;
          high = parsedHigh;
        }
        let low = price;
        if (rawItem.low !== undefined && rawItem.low !== null) {
          const parsedLow = parseStrictFiniteNumber(rawItem.low);
          if (!Number.isFinite(parsedLow) || parsedLow < 0) continue;
          low = parsedLow;
        }
        const rawChangeAmt = parseStrictFiniteNumber(rawItem.changeAmt);
        const rawChangePct = parseStrictFiniteNumber(rawItem.changePct);

        const canDeriveChange = price > 0 && prevClose > 0;
        const changeAmt = Number.isFinite(rawChangeAmt)
          ? rawChangeAmt
          : canDeriveChange
            ? price - prevClose
            : 0;
        const changePct = Number.isFinite(rawChangePct)
          ? rawChangePct
          : canDeriveChange
            ? ((price - prevClose) / prevClose) * 100
            : 0;

        const name =
          (typeof rawItem.name === 'string' && rawItem.name.trim()) ||
          nameLookup?.get(parsedCode.symbol) ||
          MONITORED_INDEX_NAMES[parsedCode.symbol] ||
          parsedCode.symbol;

        result.set(parsedCode.symbol, {
          symbol: parsedCode.symbol,
          name,
          price,
          prevClose,
          open,
          high,
          low,
          changeAmt,
          changePct,
          volumeShares,
          turnover,
          tradeDate,
          timestampMs,
          source: this.id,
        });
      }
    }

    if (result.size === 0) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '快照接口未返回任何有效标的数据',
        httpStatus: 200,
        retryable: true,
      });
    }

    return result;
  }

  async fetchIntradayMinutes(symbol: string, days = 5): Promise<IntradayDayData[]> {
    const parsedCode = normalizeThscode(symbol);
    if (!parsedCode) {
      throw new ProviderRequestError({
        provider: this.id,
        message: `不支持的标的代码：${symbol}`,
        httpStatus: 0,
        retryable: false,
      });
    }

    const safeDays = Math.max(1, Math.min(30, Math.round(days)));
    const config = this.getConfig();
    const { data } = await this.requestJson({
      baseUrl: config.baseUrl,
      pathAndQuery: `/v1/intraday?symbol=${encodeURIComponent(parsedCode.symbol)}&days=${safeDays}`,
      timeoutMs: config.timeoutMs,
      token: this.getToken(),
    });

    if (!isRecord(data) || !Array.isArray(data.days)) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '分时响应格式无效：缺少 days 数组',
        httpStatus: 200,
        retryable: true,
      });
    }

    const byDate = new Map<string, IntradayDayData>();
    for (const rawDay of data.days) {
      if (!isRecord(rawDay) || !isValidStrictDate(rawDay.tradeDate)) continue;
      const tradeDate = rawDay.tradeDate.trim();
      const rawPrevClose = parseStrictFiniteNumber(rawDay.prevClose);
      const prevClose = Number.isFinite(rawPrevClose) && rawPrevClose > 0 ? rawPrevClose : null;

      let auction: IntradayDayData['auction'] = null;
      if (isRecord(rawDay.auction)) {
        const openPrice = parseStrictFiniteNumber(rawDay.auction.openPrice);
        const auctionTurnover = parseStrictFiniteNumber(rawDay.auction.auctionTurnover);
        if (
          Number.isFinite(openPrice) &&
          openPrice > 0 &&
          Number.isFinite(auctionTurnover) &&
          auctionTurnover >= 0
        ) {
          auction = { openPrice, auctionTurnover };
        }
      }

      if (!Array.isArray(rawDay.bars)) continue;
      const barsByIndex = new Map<
        number,
        {
          minuteIndex: number;
          minuteStr: string;
          price: number;
          cumVolume: number;
          cumTurnover: number;
          barTurnover: number | null;
        }
      >();

      for (const rawBar of rawDay.bars) {
        if (!isRecord(rawBar)) continue;
        const minuteIndex = rawBar.minuteIndex;
        if (
          typeof minuteIndex !== 'number' ||
          !Number.isInteger(minuteIndex) ||
          minuteIndex < 0 ||
          minuteIndex > 239
        ) {
          continue;
        }

        const price = parseStrictFiniteNumber(rawBar.price);
        const cumTurnover = parseStrictFiniteNumber(rawBar.cumTurnover);
        if (!Number.isFinite(price) || price < 0 || !Number.isFinite(cumTurnover) || cumTurnover < 0) {
          continue;
        }

        let cumVolume = 0;
        if (rawBar.cumVolume !== undefined && rawBar.cumVolume !== null) {
          const parsedVol = parseStrictFiniteNumber(rawBar.cumVolume);
          if (!Number.isFinite(parsedVol) || parsedVol < 0) continue;
          cumVolume = parsedVol;
        }

        let barTurnover: number | null = null;
        if (rawBar.barTurnover !== undefined && rawBar.barTurnover !== null) {
          const parsedBar = parseStrictFiniteNumber(rawBar.barTurnover);
          if (Number.isFinite(parsedBar) && parsedBar >= 0) {
            barTurnover = parsedBar;
          }
        }

        const minuteStr =
          typeof rawBar.minuteStr === 'string' && rawBar.minuteStr.trim()
            ? rawBar.minuteStr.trim()
            : minuteIndexToLabel(minuteIndex);

        barsByIndex.set(minuteIndex, {
          minuteIndex,
          minuteStr,
          price,
          cumVolume,
          cumTurnover,
          barTurnover,
        });
      }

      const sortedRawBars = [...barsByIndex.values()].sort((a, b) => a.minuteIndex - b.minuteIndex);
      if (sortedRawBars.length === 0) continue;
      if (
        auction !== null &&
        sortedRawBars[0].minuteIndex === 0 &&
        auction.auctionTurnover > sortedRawBars[0].cumTurnover
      ) {
        auction = null;
      }

      const bars: IntradayBarRow[] = sortedRawBars.map((item, idx) => {
        let barTurnover = item.barTurnover;
        if (barTurnover === null) {
          if (item.minuteIndex === 0) {
            barTurnover =
              auction !== null ? Math.max(0, item.cumTurnover - auction.auctionTurnover) : null;
          } else if (idx > 0 && sortedRawBars[idx - 1].minuteIndex === item.minuteIndex - 1) {
            barTurnover = Math.max(0, item.cumTurnover - sortedRawBars[idx - 1].cumTurnover);
          }
        }
        return {
          symbol: parsedCode.symbol,
          tradeDate,
          minuteIndex: item.minuteIndex,
          minuteStr: item.minuteStr,
          price: item.price,
          cumVolume: item.cumVolume,
          cumTurnover: item.cumTurnover,
          barTurnover,
          source: this.id,
        };
      });

      byDate.set(tradeDate, {
        symbol: parsedCode.symbol,
        tradeDate,
        prevClose,
        auction,
        bars,
        source: this.id,
      });
    }

    return [...byDate.values()].sort((a, b) => b.tradeDate.localeCompare(a.tradeDate));
  }

  async fetchTradingDays(startDate?: string, endDate?: string): Promise<TradingDayRow[]> {
    const todayStr = getShanghaiParts(this.nowFn()).dateStr;
    const start =
      startDate && isValidStrictDate(startDate)
        ? startDate
        : buildUtcDateOffset(todayStr, -DEFAULT_CALENDAR_LOOKBACK_DAYS);
    const end =
      endDate && isValidStrictDate(endDate)
        ? endDate
        : buildUtcDateOffset(todayStr, DEFAULT_CALENDAR_LOOKAHEAD_DAYS);

    const config = this.getConfig();
    const { data } = await this.requestJson({
      baseUrl: config.baseUrl,
      pathAndQuery: `/v1/calendar?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
      timeoutMs: config.timeoutMs,
      token: this.getToken(),
    });

    if (!isRecord(data)) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '交易日历响应格式无效',
        httpStatus: 200,
        retryable: true,
      });
    }

    const byDate = new Map<string, boolean>();
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!isRecord(item) || typeof item.date !== 'string') continue;
        const normalized = normalizeDateStr(item.date);
        if (!normalized || !isValidStrictDate(normalized)) continue;
        if (typeof item.isOpen !== 'boolean') continue;
        byDate.set(normalized, item.isOpen);
      }
    } else if (Array.isArray(data.openDates)) {
      for (const rawDate of data.openDates) {
        if (typeof rawDate !== 'string') continue;
        const normalized = normalizeDateStr(rawDate);
        if (!normalized || !isValidStrictDate(normalized)) continue;
        byDate.set(normalized, true);
      }
    } else {
      throw new ProviderRequestError({
        provider: this.id,
        message: '交易日历响应缺少 items 或 openDates 数组',
        httpStatus: 200,
        retryable: true,
      });
    }

    const rows: TradingDayRow[] = [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, isOpen]) => ({ date, isOpen }));

    if (!rows.some((r) => r.isOpen)) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '交易日历未包含任何有效开市日',
        httpStatus: 200,
        retryable: true,
      });
    }

    return rows;
  }

  async searchTickers(keyword: string, limit = 10): Promise<TickerSearchResult[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];

    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
    const config = this.getConfig();
    const { data } = await this.requestJson({
      baseUrl: config.baseUrl,
      pathAndQuery: `/v1/search?q=${encodeURIComponent(trimmed)}&limit=${safeLimit}`,
      timeoutMs: config.timeoutMs,
      token: this.getToken(),
    });

    if (!isRecord(data) || !Array.isArray(data.items)) {
      throw new ProviderRequestError({
        provider: this.id,
        message: '搜索响应格式无效：缺少 items 数组',
        httpStatus: 200,
        retryable: true,
      });
    }

    const results: TickerSearchResult[] = [];
    const seen = new Set<string>();
    for (const rawItem of data.items) {
      if (!isRecord(rawItem)) continue;
      const parsedCode = normalizeThscode(rawItem.symbol);
      if (!parsedCode || seen.has(parsedCode.symbol)) continue;

      const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
      if (!name) continue;

      const rawType = typeof rawItem.assetType === 'string' ? rawItem.assetType.trim().toUpperCase() : '';
      const inferredType = classifySupportedSymbol(parsedCode.symbol);
      const assetType: TickerSearchResult['assetType'] | null =
        rawType === 'STOCK' || rawType === 'INDEX' || rawType === 'FUND'
          ? rawType
          : inferredType;
      if (!assetType) continue;

      if (rawItem.exchange !== undefined && rawItem.exchange !== null) {
        if (rawItem.exchange !== parsedCode.exchange) continue;
      }
      const exchange: 'SH' | 'SZ' = parsedCode.exchange;

      if (rawItem.ticker !== undefined && rawItem.ticker !== null) {
        if (typeof rawItem.ticker !== 'string' || rawItem.ticker.trim() !== parsedCode.ticker) {
          continue;
        }
      }
      const ticker = parsedCode.ticker;

      seen.add(parsedCode.symbol);
      results.push({
        symbol: parsedCode.symbol,
        ticker,
        name,
        exchange,
        assetType,
        source: this.id,
      });
      if (results.length >= safeLimit) break;
    }

    return results;
  }
}
