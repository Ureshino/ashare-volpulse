import {
  MULTI_DAY_BASELINE_TARGET_DAYS,
  buildMarketTotalMultiDayBaseline,
  buildMultiDayAverageBaseline,
  type BaselineCandidateDay,
  type CybScopeGroup,
  type MarketTotalBaselineCandidateDay,
  type MultiDayBaselineResult,
} from '../../core';
import { MARKET_TOTAL_COMPONENTS } from '../../shared/constants';
import { toAggregatorBars } from '../../shared/seriesGuards';
import type { AppDatabase } from './database';

const CYB_INDEX_SYMBOL = '399006.SZ';

/**
 * 从本地 SQLite 最近已落盘的完整历史交易日（240 分钟）构建单标的多日同期均值基线。
 * - 零网络开销，仅读取本地 SQLite，绝不对残缺日补零或插值；
 * - 创业板指（399006.SZ）扩大扫描窗口并严格过滤至与当前行情同属同一口径组的完整历史日。
 */
export function loadSymbolMultiDayBaseline(
  db: AppDatabase,
  symbol: string,
  beforeTradeDate: string | null,
  options?: {
    requiredCybScopeGroup?: CybScopeGroup | null;
    customCybScopeGroup?: CybScopeGroup;
    targetDays?: number;
  }
): MultiDayBaselineResult | null {
  if (!beforeTradeDate) return null;
  if (symbol === CYB_INDEX_SYMBOL && !options?.requiredCybScopeGroup) {
    return null;
  }

  const targetDays = options?.targetDays ?? MULTI_DAY_BASELINE_TARGET_DAYS;
  const queryLimit =
    symbol === CYB_INDEX_SYMBOL ? Math.max(30, targetDays * 6) : Math.max(15, targetDays * 3);
  const dates = db.getRecentCompleteBarDatesForSymbol(symbol, beforeTradeDate, queryLimit);
  if (dates.length === 0) return null;

  const days: BaselineCandidateDay[] = [];
  for (const tradeDate of dates) {
    const bars = db.getIntradayBars(symbol, tradeDate);
    if (bars.length === 0) continue;
    const auction = db.getAuctionSnapshot(symbol, tradeDate);
    days.push({
      tradeDate,
      bars,
      auctionTurnover: auction?.auctionTurnover ?? null,
      sources: bars.map((b) => b.source),
    });
  }

  return buildMultiDayAverageBaseline(days, {
    symbol,
    targetDays,
    requiredCybScopeGroup: options?.requiredCybScopeGroup,
    customCybScopeGroup: options?.customCybScopeGroup,
  });
}

/**
 * 从本地 SQLite 最近已落盘的双边完整交易日构建沪深两市总成交额（000001.SH + 399106.SZ）多日同期均值基线。
 */
export function loadMarketTotalMultiDayBaseline(
  db: AppDatabase,
  beforeTradeDate: string | null,
  options?: {
    targetDays?: number;
  }
): MultiDayBaselineResult | null {
  if (!beforeTradeDate) return null;

  const targetDays = options?.targetDays ?? MULTI_DAY_BASELINE_TARGET_DAYS;
  const [shSym, szSym] = MARKET_TOTAL_COMPONENTS;
  const dates = db.getRecentCompletePairBarDates(
    shSym,
    szSym,
    beforeTradeDate,
    Math.max(15, targetDays * 3)
  );
  if (dates.length === 0) return null;

  const days: MarketTotalBaselineCandidateDay[] = [];
  for (const tradeDate of dates) {
    const shBars = db.getIntradayBars(shSym, tradeDate);
    const szBars = db.getIntradayBars(szSym, tradeDate);
    if (shBars.length === 0 || szBars.length === 0) continue;
    const shAuc = db.getAuctionSnapshot(shSym, tradeDate);
    const szAuc = db.getAuctionSnapshot(szSym, tradeDate);
    days.push({
      tradeDate,
      shBars: toAggregatorBars(shBars),
      szBars: toAggregatorBars(szBars),
      shAuctionTurnover: shAuc?.auctionTurnover ?? null,
      szAuctionTurnover: szAuc?.auctionTurnover ?? null,
    });
  }

  return buildMarketTotalMultiDayBaseline(days, { targetDays });
}
