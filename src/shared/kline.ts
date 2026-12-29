import type { ProviderId } from './types';

/** 分时页面支持的 K 线周期：日K + 五种分钟周期 */
export type KlinePeriod = 'day' | 'm5' | 'm15' | 'm30' | 'm60' | 'm120';

/** 分钟模式可选周期（顺序即界面按钮顺序） */
export const KLINE_MINUTE_PERIODS = ['m5', 'm15', 'm30', 'm60', 'm120'] as const;

export type MinuteKlinePeriod = (typeof KLINE_MINUTE_PERIODS)[number];

/** 默认分钟周期：15 分（同花顺默认档位） */
export const DEFAULT_MINUTE_KLINE_PERIOD: MinuteKlinePeriod = 'm15';

/**
 * 每张图默认叠加的均线窗口（日K / 分钟K 的曲线）：7 / 15 / 20 / 55 / 60 / 233。
 * 顺序即图例顺序，按窗口由短到长排列，短中期均线聚在一起便于比较。
 */
export const KLINE_MA_WINDOWS = [7, 15, 20, 55, 60, 233] as const;

/**
 * 实时分时图水平参考线沿用的窗口：仍保持 7 / 15 / 55 / 233 四条。
 * 分时图一天只有一条价格曲线，6 条水平虚线会互相压住标签、反而看不清，
 * 因此 20 / 60 日均线只在日K 与分钟K 的曲线上出现。
 */
export const INTRADAY_REFERENCE_MA_WINDOWS = [7, 15, 55, 233] as const;

/**
 * 日K 单次请求条数。
 *
 * 必须满足「MA233 预热 + 默认视窗 + 向左拖动余量」：
 * - MA233 在第 233 根（index 232）才开始有值 —— 前 232 根只能当预热样本，画不出线；
 * - 默认视窗是最近 120 根，若只取 320 根，视窗起点是 index 200 < 232，
 *   前 32 根的 MA233 为 null（无样本），表现为「233 日线是断的」；
 * - 取 233 + 120 - 1 = 352 根才让默认视窗全程有 MA233，再留约 148 根拖动余量 → 500。
 *
 * 不足 352 根的新股无法算出正确 MA233，此时该点保持 null（绝不补零缩短窗口）。
 */
export const DAILY_KLINE_LIMIT = 500;

/** 分钟K 单次请求条数：腾讯 mkline 实测上限 800（≥900 会被服务端截回 320） */
export const MINUTE_KLINE_LIMIT = 800;

/** 日K 图表默认缩放窗口：最近 120 根（约半年交易日） */
export const DEFAULT_DAY_ZOOM_BARS = 120;

/**
 * 分钟周期（5/15/30/60/120 分）默认缩放窗口：最近 50 根 K 线。
 * 统一按「根数」而不是「天数」取视窗，各档位切换后看到的密度一致。
 */
export const DEFAULT_MINUTE_ZOOM_BARS = 50;

/**
 * 求默认缩放起点（ECharts dataZoom 的 start 百分比）。
 * - 日K：最近 120 根
 * - 分钟周期：最近 50 根，与周期长短无关
 * - 数据不足视窗根数时返回 0，即展示全部，不人为拉伸
 * - 结果保留 2 位小数，避免浮点噪声；end 恒为 100（贴住最新一根）
 */
export function resolveKlineZoomStart(period: KlinePeriod, barCount: number): number {
  if (!Number.isFinite(barCount) || barCount <= 0) return 0;
  const visible = period === 'day' ? DEFAULT_DAY_ZOOM_BARS : DEFAULT_MINUTE_ZOOM_BARS;
  if (barCount <= visible) return 0;
  const start = 100 - (visible / barCount) * 100;
  return Math.round(start * 100) / 100;
}

/** 单根 K 线（价格均为前复权口径；缺失一律为 null，绝不补零） */
export interface KlineBarRow {
  /** 日K：YYYY-MM-DD；分钟K：YYYY-MM-DD HH:mm */
  time: string;
  open: number;
  close: number;
  high: number;
  low: number;
  /** 成交量（股）；上游未给出时保持 null */
  volume: number | null;
  /** 成交额（元）；腾讯分钟线不提供该字段，保持 null */
  amount: number | null;
}

export interface KlineResponse {
  symbol: string;
  name: string | null;
  period: KlinePeriod;
  bars: KlineBarRow[];
  /** 昨收（前复权口径），分钟图基准线用；上游缺失为 null */
  preClose: number | null;
  source: ProviderId;
  degraded: boolean;
  degradedReason: string | null;
  /**
   * 本次结果是否直接来自本地缓存（未发上游请求，或仅取了尾部增量）。
   * 可选：外部/测试构造的对象不必提供，缺省视为 false。
   */
  fromCache?: boolean;
  /** 缓存写入时间（毫秒时间戳）；未知时缺省。 */
  cachedAt?: number | null;
}

/** 主进程取 K 线的入参 */
export interface KlineRequest {
  symbol: string;
  period: KlinePeriod;
  /**
   * 跳过「整段缓存命中」，强制回源（仍会走尾部增量，避免整车重取）。
   * 用户点「立即刷新」时传 true；自动刷新不传，让缓存尽量吃住重复请求。
   */
  forceRefresh?: boolean;
}

export interface MultiKlineRequest {
  symbol: string;
  periods?: KlinePeriod[];
  forceRefresh?: boolean;
}

export type MultiKlineResponse = Partial<Record<KlinePeriod, KlineResponse>>;

export interface KlineMaSeries {
  /** 均线窗口（交易日/交易周期根数） */
  window: number;
  values: Array<number | null>;
}

export function isValidMinutePeriod(period: unknown): period is MinuteKlinePeriod {
  return (
    typeof period === 'string' &&
    (KLINE_MINUTE_PERIODS as readonly string[]).includes(period)
  );
}

export function isValidKlinePeriod(period: unknown): period is KlinePeriod {
  return period === 'day' || isValidMinutePeriod(period);
}

export function klinePeriodLabel(period: KlinePeriod): string {
  switch (period) {
    case 'day':
      return '日K';
    case 'm5':
      return '5分';
    case 'm15':
      return '15分';
    case 'm30':
      return '30分';
    case 'm60':
      return '60分';
    case 'm120':
      return '120分';
  }
}

/**
 * 计算简单移动平均（SMA）。
 * - 窗口内样本不足（或含非法收盘价）时该点保持 null，绝不拿不完整窗口硬凑
 * - 保留 3 位小数，避免浮点累加噪声写进图例
 */
export function computeKlineMa(
  bars: readonly KlineBarRow[],
  window: number
): Array<number | null> {
  const values = new Array<number | null>(bars.length).fill(null);
  if (!Number.isInteger(window) || window <= 0) return values;

  let sum = 0;
  let invalidCount = 0;
  for (let i = 0; i < bars.length; i++) {
    const close = bars[i].close;
    if (Number.isFinite(close) && close > 0) {
      sum += close;
    } else {
      invalidCount += 1;
    }

    if (i >= window) {
      const oldClose = bars[i - window].close;
      if (Number.isFinite(oldClose) && oldClose > 0) {
        sum -= oldClose;
      } else {
        invalidCount -= 1;
      }
    }

    if (i >= window - 1 && invalidCount === 0) {
      values[i] = Math.round((sum / window) * 1000) / 1000;
    }
  }

  return values;
}

/** 一次性算出 7 / 15 / 20 / 55 / 60 / 233 六条均线 */
export function buildKlineMaSeries(bars: readonly KlineBarRow[]): KlineMaSeries[] {
  return KLINE_MA_WINDOWS.map((window) => ({
    window,
    values: computeKlineMa(bars, window),
  }));
}

/**
 * 从六条均线里挑出分时参考线要用的四条（7/15/55/233）。
 * 六条已经算好，这里只做筛选，不重复计算；顺序仍按窗口由短到长。
 */
export function pickIntradayMaSeries(maSeries: readonly KlineMaSeries[]): KlineMaSeries[] {
  const wanted = new Set<number>(INTRADAY_REFERENCE_MA_WINDOWS);
  return maSeries.filter((s) => wanted.has(s.window));
}

/** 取某条均线的最后一个有效值（分时图水平参考线用） */
export function lastMaValue(series: KlineMaSeries): number | null {
  for (let i = series.values.length - 1; i >= 0; i--) {
    const v = series.values[i];
    if (v !== null && Number.isFinite(v)) return v;
  }
  return null;
}

/** 读取一条均线最后一个有效值对应的窗口名，供参考线标签使用 */
export function maLabel(window: number): string {
  return `MA${window}`;
}
