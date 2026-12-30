import { resolveCybScopeGroup, type CybScopeGroup, type SymbolMinuteBar } from '../core';
import type { IntradayBarRow, QuoteSnapshot } from './types';

export type { CybScopeGroup };

/**
 * 创业板指（399006.SZ）口径分组（docs/DATA_SOURCES.md §2.2 & docs/CUSTOM_PROVIDER.md）：
 * - 腾讯与新浪口径 100% 一致（创业板全市场股票）
 * - 东财与同花顺口径一致（含扩展统计口径，较腾讯/新浪高约 +1.13%）
 * - 自定义 HTTP 数据源默认独立口径组 'custom'，也可按配置显式映射至 tx_sina / em_hithink
 */
export function getCybScopeGroup(
  source: string | null | undefined,
  customCybScopeGroup: CybScopeGroup = 'custom'
): CybScopeGroup | null {
  return resolveCybScopeGroup(source, customCybScopeGroup);
}

/**
 * 解析 399006.SZ 当日生效行情（实时快照 + 今日分时）的口径组及自身是否存在跨口径冲突。
 */
export function resolveActiveCybScopeGroup(params: {
  symbol: string;
  todayBars: readonly Pick<IntradayBarRow, 'source'>[];
  liveSnap: Pick<QuoteSnapshot, 'source'> | null;
  customCybScopeGroup?: CybScopeGroup;
}): { group: CybScopeGroup | null; conflict: boolean } {
  if (params.symbol !== '399006.SZ') {
    return { group: null, conflict: false };
  }
  const customGroup = params.customCybScopeGroup ?? 'custom';
  const groups = new Set<CybScopeGroup>();
  let hasUnknownSource = false;
  for (const bar of params.todayBars) {
    const g = getCybScopeGroup(bar.source, customGroup);
    if (g) {
      groups.add(g);
    } else if (bar.source) {
      hasUnknownSource = true;
    }
  }
  if (params.liveSnap) {
    const g = getCybScopeGroup(params.liveSnap.source, customGroup);
    if (g) {
      groups.add(g);
    } else if (params.liveSnap.source) {
      hasUnknownSource = true;
    }
  }
  if (groups.size > 1 || (hasUnknownSource && groups.size > 0)) {
    return { group: null, conflict: true };
  }
  if (hasUnknownSource) {
    return { group: null, conflict: false };
  }
  const [only] = [...groups];
  return { group: only ?? null, conflict: false };
}

/**
 * 检测 399006.SZ 在昨日基线、今日已落盘分时与实时快照之间是否存在跨口径混用。
 * 覆盖实盘 LIVE、复盘 REPLAY 与 --replay 全天回放，防止将不同口径相除制造 +1.13% 假放量。
 */
export function hasCybCrossSourceMismatch(params: {
  symbol: string;
  todayBars: readonly Pick<IntradayBarRow, 'source'>[];
  prevBars: readonly Pick<IntradayBarRow, 'source'>[];
  liveSnap: Pick<QuoteSnapshot, 'source'> | null;
  customCybScopeGroup?: CybScopeGroup;
}): boolean {
  if (params.symbol !== '399006.SZ') return false;
  const customGroup = params.customCybScopeGroup ?? 'custom';
  const groups = new Set<CybScopeGroup>();

  for (const bar of params.prevBars) {
    const g = getCybScopeGroup(bar.source, customGroup);
    if (g) groups.add(g);
  }
  for (const bar of params.todayBars) {
    const g = getCybScopeGroup(bar.source, customGroup);
    if (g) groups.add(g);
  }
  if (params.liveSnap) {
    const g = getCybScopeGroup(params.liveSnap.source, customGroup);
    if (g) groups.add(g);
  }

  return groups.size > 1;
}

/**
 * 构造传给 aggregateMarketTotalSeries 的分钟点，对跨缺口首分钟省略 barTurnover，
 * 让核心聚合引擎将其标为 null，避免将多分钟累计差值虚增到单分钟柱状图。
 */
export function toAggregatorBars(
  bars: readonly Pick<IntradayBarRow, 'minuteIndex' | 'cumTurnover' | 'barTurnover'>[]
): SymbolMinuteBar[] {
  return bars.map((bar, i) => {
    const prev = i > 0 ? bars[i - 1] : null;
    const isContiguous =
      bar.minuteIndex === 0 || (prev !== null && prev.minuteIndex === bar.minuteIndex - 1);
    return isContiguous && bar.barTurnover !== null
      ? {
          minuteIndex: bar.minuteIndex,
          cumTurnover: bar.cumTurnover,
          barTurnover: bar.barTurnover,
        }
      : {
          minuteIndex: bar.minuteIndex,
          cumTurnover: bar.cumTurnover,
        };
  });
}

/**
 * 检查有序分钟序列是否存在缺口（含头部缺 09:30、内部跳号或尾部截断）。
 * 当 expectedLastClosedIndex < 0（如 09:30 第一分钟尚未闭合）时，空序列不视为缺口。
 */
export function hasSeriesGap(
  bars: readonly { minuteIndex: number }[],
  expectedLastClosedIndex: number | null
): boolean {
  if (bars.length === 0) {
    return expectedLastClosedIndex !== null && expectedLastClosedIndex >= 0;
  }
  if (bars[0].minuteIndex > 0) {
    return true;
  }
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].minuteIndex !== bars[i - 1].minuteIndex + 1) {
      return true;
    }
  }
  if (
    expectedLastClosedIndex !== null &&
    expectedLastClosedIndex >= 0 &&
    bars[bars.length - 1].minuteIndex < expectedLastClosedIndex
  ) {
    return true;
  }
  return false;
}
