import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import type { FusionManualAction } from '../../shared/types';
import type { AppDatabase } from './database';

export function recordFusion(db: AppDatabase, action: FusionManualAction, now = Date.now()) {
  const symbol = typeof action?.symbol === 'string' ? action.symbol.trim().toUpperCase() : '';
  if (!/^\d{6}\.(SH|SZ)$/.test(symbol)) throw new Error('标的代码无效');
  const row = db.getFusionPositions().find(p => p.symbol === symbol);
  if (action.kind === 'close') {
    if (row?.status !== 'OPEN' || row.updatedAt !== action.version)
      throw new Error('持仓已变化，请重新打开设置核对');
    db.upsertFusionPosition({ ...row, status: 'CLOSED', pendingExitReason: null, updatedAt: now });
    db.insertFusionTradeRecord({ symbol, name: row.name, action: 'SELL', tradeDate: getShanghaiParts(now).dateStr, minuteIndex: timestampToMinuteIndex(now), price: row.entryPrice ?? 0, quantity: 1, fee: 0, pnl: 0, reason: '手动平仓（按登记买入价记录）', createdAt: now });
  } else {
    if (action.kind !== 'buy' || !Number.isFinite(action.price) || action.price <= 0)
      throw new Error('买入价必须为正数');
    const item = db.getWatchlist().find(w => w.symbol === symbol);
    if (!item) throw new Error('请先加入自选股');
    if (row?.status === 'OPEN') throw new Error('该标的已有研究持仓');
    const { dateStr } = getShanghaiParts(now);
    const minute = timestampToMinuteIndex(now);
    const price = action.price;
    db.upsertFusionPosition({
      symbol, name: item.name, status: 'OPEN', entryDate: dateStr, entryMinuteIndex: minute,
      entryPrice: price, entryDayMaxPrice: price, holdTradingDays: 0,
      lastEvalDate: dateStr, lastEvalMinuteIndex: minute, refHigh: price,
      seenPullback: false, troughSinceHigh: price, inSurge: false,
      surgeStartMinuteIndex: null, surgeMaxPrice: null, surgeVolSum: 0, surgeVolCount: 0,
      seenAboveVwap: false, belowVwapCount: 0, pendingExitReason: null,
      entriesTodayDate: dateStr, entriesTodayCount: row?.entriesTodayDate === dateStr ? row.entriesTodayCount + 1 : 1,
      updatedAt: Math.max(now, (row?.updatedAt ?? 0) + 1),
    });
    db.markFusionPositionSource(symbol, 'MANUAL');
    db.insertFusionTradeRecord({ symbol, name: item.name, action: 'BUY', tradeDate: dateStr, minuteIndex: minute, price, quantity: 1, fee: 0, pnl: null, reason: '手动登记买入', createdAt: now });
  }
  return db.getFusionPositions();
}
