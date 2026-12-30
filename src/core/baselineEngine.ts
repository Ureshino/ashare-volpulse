/**
 * 多日同期均值对比基线引擎（纯 TypeScript，零 Electron / DOM / IO 依赖）
 *
 * 严格对齐 docs/specs/multi-day-baseline.md：
 * - 支持「上一交易日（prev_day，默认）」与「近 5 日同期均值（avg_5d）」两种对比基线口径
 * - 仅采信具备完整 240 根连续分钟（0..239）且收盘累计成交额 > 0 的历史日，残缺日直接排除，绝不补零/插值
 * - 09:25 集合竞价均值锚点仅在全部参与平均的样本日均存在有效竞价记录时计算（且不超过首分钟均值），
 *   任一样本日缺失竞价时置为 null
 * - 两市总成交额均值基线仅采用 000001.SH 与 399106.SZ 双边均完整的交易日
 * - 创业板指（399006.SZ）仅采用与当前生效行情同属同一口径组（tx_sina / em_hithink / custom）的完整历史日
 * - 有效样本日 ∈ [2, 5] 时按实际天数 N 求平均；不足 2 日时返回 null，由调用方自动回退至上一交易日
 */

import type { MinuteTurnoverPoint } from './energyEngine';
import {
  aggregateMarketTotalAuction,
  aggregateMarketTotalSeries,
  type SymbolMinuteBar,
} from './marketAggregator';

export type BaselineMode = 'prev_day' | 'avg_5d';
export type CybScopeGroup = 'tx_sina' | 'em_hithink' | 'custom';

export const DEFAULT_BASELINE_MODE: BaselineMode = 'prev_day';
export const MULTI_DAY_BASELINE_TARGET_DAYS = 5;
export const MULTI_DAY_BASELINE_MIN_DAYS = 2;

const TOTAL_TRADING_MINUTES = 240;
const CYB_INDEX_SYMBOL = '399006.SZ';

export interface BaselineMinuteBar {
  readonly minuteIndex: number;
  readonly cumTurnover: number;
  /** 单分钟均值净增量；m=0 且均值竞价锚点为 null 时保持 null（不将 09:25 竞价并入首分钟增量柱） */
  readonly barTurnover: number | null;
}

export interface BaselineCandidateDay {
  readonly tradeDate: string;
  readonly bars: readonly MinuteTurnoverPoint[];
  /** 09:25 开盘集合竞价成交额（元）；缺失或无效为 null/undefined */
  readonly auctionTurnover?: number | null;
  /** 该日所有分钟的行情源列表（仅对 399006.SZ 同源过滤生效） */
  readonly sources?: readonly (string | null | undefined)[];
}

export interface MarketTotalBaselineCandidateDay {
  readonly tradeDate: string;
  readonly shBars: readonly SymbolMinuteBar[];
  readonly szBars: readonly SymbolMinuteBar[];
  readonly shAuctionTurnover?: number | null;
  readonly szAuctionTurnover?: number | null;
}

export interface BuildMultiDayBaselineOptions {
  readonly symbol?: string;
  readonly targetDays?: number;
  readonly minDays?: number;
  /** 当前生效行情的创业板口径组（仅对 399006.SZ 生效） */
  readonly requiredCybScopeGroup?: CybScopeGroup | null;
  /** 自定义源（source='custom'）映射的创业板口径组，默认独立口径 'custom' */
  readonly customCybScopeGroup?: CybScopeGroup;
}

export interface MultiDayBaselineResult {
  readonly sampleDays: number;
  readonly sampleDates: readonly string[];
  readonly bars: readonly BaselineMinuteBar[];
  /** 全部样本日均存在有效 09:25 竞价记录时为均值（且 <= 首分钟均值），否则为 null */
  readonly auctionTurnover: number | null;
  /** 样本日全天累计成交额均值（等于 bars[239].cumTurnover） */
  readonly fullDayTurnover: number;
}

export interface BaselineMetaInfo {
  readonly requestedMode: BaselineMode;
  readonly effectiveMode: BaselineMode;
  readonly targetDays: number;
  readonly sampleDays: number;
  readonly fallbackToPrevDay: boolean;
  readonly sampleDates: readonly string[];
}

export interface BaselineCopyLabels {
  readonly isMultiDay: boolean;
  readonly isFallback: boolean;
  /** 详情页与通用同比标签（默认 prev_day 为「较昨日同期」） */
  readonly comparisonLabel: string;
  /** 复盘控制台同比标签（默认 prev_day 保持原「较基线日同期」） */
  readonly replayComparisonLabel: string;
  /** 非默认模式展示的显式口径徽章文案（prev_day 为 null） */
  readonly badgeLabel: string | null;
  /** 告警消息括号内口径标签（prev_day 为 null，保持既有格式零改动） */
  readonly alertTag: string | null;
  /** 系统托盘悬停 Tooltip 口径后缀（prev_day 为 null，保持既有格式零改动） */
  readonly trayTag: string | null;
  /** 分时图上图虚线基线图例 */
  readonly chartCumLegend: string;
  /** 分时图下图对比 1m 增量柱图例 */
  readonly chartBarLegend: string;
  /** 分时图 Tooltip 对比基线行标签 */
  readonly tooltipBaselineLabel: string;
  /** 分时图 Tooltip 1m 增量对比简称 */
  readonly tooltipBarShortLabel: string;
}

function isValidTurnover(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * 创业板指（399006.SZ）口径分组：
 * - 腾讯与新浪口径 100% 一致（tx_sina）
 * - 东财与同花顺口径一致（em_hithink）
 * - 自定义 HTTP 数据源默认独立口径（custom），也可按配置显式归入 tx_sina / em_hithink
 */
export function resolveCybScopeGroup(
  source: string | null | undefined,
  customGroup: CybScopeGroup = 'custom'
): CybScopeGroup | null {
  if (source === 'tencent' || source === 'sina') return 'tx_sina';
  if (source === 'eastmoney' || source === 'hithink') return 'em_hithink';
  if (source === 'custom') {
    if (customGroup === 'tx_sina' || customGroup === 'em_hithink' || customGroup === 'custom') {
      return customGroup;
    }
    return 'custom';
  }
  return null;
}

function toCompleteDayMap(series: readonly MinuteTurnoverPoint[]): Map<number, number> | null {
  const map = new Map<number, number>();
  for (const p of series) {
    if (
      Number.isInteger(p.minuteIndex) &&
      p.minuteIndex >= 0 &&
      p.minuteIndex < TOTAL_TRADING_MINUTES &&
      isValidTurnover(p.cumTurnover)
    ) {
      map.set(p.minuteIndex, p.cumTurnover);
    }
  }
  if (map.size !== TOTAL_TRADING_MINUTES) {
    return null;
  }
  const fullDay = map.get(TOTAL_TRADING_MINUTES - 1);
  if (fullDay === undefined || fullDay <= 0) {
    return null;
  }
  return map;
}

function matchesRequiredCybGroup(
  sources: readonly (string | null | undefined)[] | undefined,
  requiredGroup: CybScopeGroup,
  customCybScopeGroup: CybScopeGroup = 'custom'
): boolean {
  if (!sources || sources.length === 0) {
    return false;
  }
  for (const src of sources) {
    if (resolveCybScopeGroup(src, customCybScopeGroup) !== requiredGroup) {
      return false;
    }
  }
  return true;
}

/**
 * 从候选历史完整交易日构建多日同期均值对比基线：
 * - 按 tradeDate 降序选取最近最多 targetDays（默认 5）个有效完整日；
 * - 残缺日、收盘成交额 <= 0 或 399006.SZ 异源/混源日直接排除；
 * - 有效天数不足 minDays（默认 2）时返回 null（调用方自动回退上一交易日）。
 */
export function buildMultiDayAverageBaseline(
  days: readonly BaselineCandidateDay[],
  options: BuildMultiDayBaselineOptions = {}
): MultiDayBaselineResult | null {
  const targetDays =
    typeof options.targetDays === 'number' &&
    Number.isInteger(options.targetDays) &&
    options.targetDays >= 2
      ? options.targetDays
      : MULTI_DAY_BASELINE_TARGET_DAYS;
  const minDays =
    typeof options.minDays === 'number' && Number.isInteger(options.minDays) && options.minDays >= 2
      ? Math.min(options.minDays, targetDays)
      : MULTI_DAY_BASELINE_MIN_DAYS;
  if (options.symbol === CYB_INDEX_SYMBOL && !options.requiredCybScopeGroup) {
    return null;
  }
  const filterCybGroup =
    options.symbol === CYB_INDEX_SYMBOL ? options.requiredCybScopeGroup! : null;

  // 去重并按交易日降序排列，始终选取最近的完整交易日
  const deduped = new Map<string, BaselineCandidateDay>();
  for (const day of days) {
    if (!day.tradeDate || deduped.has(day.tradeDate)) continue;
    deduped.set(day.tradeDate, day);
  }
  const sortedDays = [...deduped.values()].sort((a, b) => b.tradeDate.localeCompare(a.tradeDate));

  const selected: Array<{
    tradeDate: string;
    map: Map<number, number>;
    auctionTurnover: number | null;
  }> = [];

  for (const day of sortedDays) {
    if (selected.length >= targetDays) break;
    if (filterCybGroup && !matchesRequiredCybGroup(day.sources, filterCybGroup, options.customCybScopeGroup)) {
      continue;
    }
    const map = toCompleteDayMap(day.bars);
    if (!map) {
      continue;
    }
    const auctionTurnover = isValidTurnover(day.auctionTurnover) ? day.auctionTurnover : null;
    selected.push({
      tradeDate: day.tradeDate,
      map,
      auctionTurnover,
    });
  }

  if (selected.length < minDays) {
    return null;
  }

  const n = selected.length;
  const avgCumByMinute: number[] = new Array<number>(TOTAL_TRADING_MINUTES);
  for (let m = 0; m < TOTAL_TRADING_MINUTES; m++) {
    let sum = 0;
    for (const d of selected) {
      sum += d.map.get(m)!;
    }
    avgCumByMinute[m] = sum / n;
  }

  // 09:25 竞价均值锚点：仅当全部参与平均的样本日均存在有效竞价记录时计算，且不超过首分钟均值
  let avgAuctionTurnover: number | null = null;
  if (selected.every((d) => d.auctionTurnover !== null)) {
    let aucSum = 0;
    for (const d of selected) {
      aucSum += d.auctionTurnover!;
    }
    avgAuctionTurnover = Math.min(avgCumByMinute[0], aucSum / n);
  }

  const bars: BaselineMinuteBar[] = new Array<BaselineMinuteBar>(TOTAL_TRADING_MINUTES);
  for (let m = 0; m < TOTAL_TRADING_MINUTES; m++) {
    const cumTurnover = avgCumByMinute[m];
    const barTurnover =
      m === 0
        ? avgAuctionTurnover !== null
          ? Math.max(0, cumTurnover - avgAuctionTurnover)
          : null
        : Math.max(0, cumTurnover - avgCumByMinute[m - 1]);
    bars[m] = {
      minuteIndex: m,
      cumTurnover,
      barTurnover,
    };
  }

  return {
    sampleDays: n,
    sampleDates: selected.map((d) => d.tradeDate),
    bars,
    auctionTurnover: avgAuctionTurnover,
    fullDayTurnover: avgCumByMinute[TOTAL_TRADING_MINUTES - 1],
  };
}

/**
 * 构建沪深两市总成交额（000001.SH + 399106.SZ）多日同期均值基线：
 * 严格要求双边均具备完整 240 分钟且无缺失分钟；09:25 竞价要求全部样本日双边均存在有效竞价。
 */
export function buildMarketTotalMultiDayBaseline(
  days: readonly MarketTotalBaselineCandidateDay[],
  options: Omit<BuildMultiDayBaselineOptions, 'symbol' | 'requiredCybScopeGroup'> = {}
): MultiDayBaselineResult | null {
  const candidates: BaselineCandidateDay[] = [];

  for (const day of days) {
    const agg = aggregateMarketTotalSeries(day.shBars, day.szBars);
    if (agg.degraded || agg.bars.length !== TOTAL_TRADING_MINUTES) {
      continue;
    }
    const auctionInputs: Array<{ symbol: string; tradeDate: string; auctionTurnover: number }> = [];
    if (isValidTurnover(day.shAuctionTurnover)) {
      auctionInputs.push({
        symbol: '000001.SH',
        tradeDate: day.tradeDate,
        auctionTurnover: day.shAuctionTurnover,
      });
    }
    if (isValidTurnover(day.szAuctionTurnover)) {
      auctionInputs.push({
        symbol: '399106.SZ',
        tradeDate: day.tradeDate,
        auctionTurnover: day.szAuctionTurnover,
      });
    }
    const aggAuc = aggregateMarketTotalAuction(auctionInputs);
    candidates.push({
      tradeDate: day.tradeDate,
      bars: agg.bars,
      auctionTurnover: !aggAuc.degraded ? aggAuc.auctionTurnover : null,
    });
  }

  return buildMultiDayAverageBaseline(candidates, options);
}

/**
 * 构造统一的对比基线元信息（供 HUD、详情头部、图表、托盘与告警共享）。
 */
export function createBaselineMeta(params: {
  readonly requestedMode: BaselineMode;
  readonly multiDayBaseline?: MultiDayBaselineResult | null;
  readonly prevTradeDate?: string | null;
  readonly hasPrevDayData?: boolean;
}): BaselineMetaInfo {
  const { requestedMode, multiDayBaseline, prevTradeDate, hasPrevDayData } = params;
  if (requestedMode === 'avg_5d' && multiDayBaseline) {
    return {
      requestedMode: 'avg_5d',
      effectiveMode: 'avg_5d',
      targetDays: MULTI_DAY_BASELINE_TARGET_DAYS,
      sampleDays: multiDayBaseline.sampleDays,
      fallbackToPrevDay: false,
      sampleDates: [...multiDayBaseline.sampleDates],
    };
  }
  const hasPrev = Boolean(hasPrevDayData);
  return {
    requestedMode,
    effectiveMode: 'prev_day',
    targetDays: requestedMode === 'avg_5d' ? MULTI_DAY_BASELINE_TARGET_DAYS : 1,
    sampleDays: hasPrev ? 1 : 0,
    fallbackToPrevDay: requestedMode === 'avg_5d',
    sampleDates: hasPrev && prevTradeDate ? [prevTradeDate] : [],
  };
}

/**
 * 统一解析各展示面与告警消息的对比基线口径文案：
 * - 默认 prev_day 模式下所有既有文案保持零改动；
 * - avg_5d 生效时按实际完整天数 N 输出「较近 N 日同期」（满 5 日为「较近 5 日同期」）；
 * - avg_5d 回退时统一显式标注「基线回退：上一交易日」。
 */
export function formatBaselineCopy(meta: BaselineMetaInfo | null | undefined): BaselineCopyLabels {
  if (!meta || meta.requestedMode === 'prev_day') {
    return {
      isMultiDay: false,
      isFallback: false,
      comparisonLabel: '较昨日同期',
      replayComparisonLabel: '较基线日同期',
      badgeLabel: null,
      alertTag: null,
      trayTag: null,
      chartCumLegend: '昨日累计',
      chartBarLegend: '昨日1m增量',
      tooltipBaselineLabel: '昨日同期',
      tooltipBarShortLabel: '昨',
    };
  }

  if (meta.effectiveMode === 'avg_5d' && meta.sampleDays >= MULTI_DAY_BASELINE_MIN_DAYS) {
    const n = meta.sampleDays;
    return {
      isMultiDay: true,
      isFallback: false,
      comparisonLabel: `较近 ${n} 日同期`,
      replayComparisonLabel: `较近 ${n} 日同期`,
      badgeLabel: `较近 ${n} 日同期`,
      alertTag: `较近 ${n} 日同期`,
      trayTag: `较近 ${n} 日同期`,
      chartCumLegend: `近${n}日均值累计`,
      chartBarLegend: `近${n}日均值1m增量`,
      tooltipBaselineLabel: `近 ${n} 日同期均值`,
      tooltipBarShortLabel: `近${n}日均`,
    };
  }

  return {
    isMultiDay: false,
    isFallback: true,
    comparisonLabel: '基线回退：上一交易日',
    replayComparisonLabel: '基线回退：上一交易日',
    badgeLabel: '基线回退：上一交易日',
    alertTag: '基线回退：上一交易日',
    trayTag: '基线回退：上一交易日',
    chartCumLegend: '昨日累计（回退）',
    chartBarLegend: '昨日1m增量（回退）',
    tooltipBaselineLabel: '昨日同期（基线回退）',
    tooltipBarShortLabel: '昨(回退)',
  };
}

const ALERT_BASELINE_TAG_RE = /（(较近 \d+ 日同期|基线回退：上一交易日)）/;

/** 从告警消息中提取触发时记录的非默认基线口径标签（默认 prev_day 返回 null，历史消息保持不可变） */
export function extractAlertBaselineTag(message: string | null | undefined): string | null {
  if (!message) return null;
  const match = ALERT_BASELINE_TAG_RE.exec(message);
  return match ? match[1] : null;
}
