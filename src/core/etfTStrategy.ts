export type EtfTDirection = 'LONG_T' | 'REVERSE_T';
export type EtfTPositionState = 'IDLE' | 'LONG_T_OPEN' | 'REVERSE_T_OPEN';

export interface EtfTConfig {
  feeRate: number;
  slippageRate: number;
  volumeWindow: number;
  shrinkThreshold: number;
  expandThreshold: number;
  maxVwapDistancePct: number;
  stopLossPct: number;
  sessionStartBar: number;
  sessionEndBar: number;
  confirmBars: number;
}

export const DEFAULT_ETF_T_CONFIG: EtfTConfig = {
  feeRate: 0.0004,
  slippageRate: 0.0002,
  volumeWindow: 5,
  shrinkThreshold: 0.95,
  expandThreshold: 1.35,
  maxVwapDistancePct: 1.5,
  stopLossPct: 2,
  sessionStartBar: 14,
  sessionEndBar: 209,
  confirmBars: 5,
};

export interface EtfTSignalInput {
  symbol: string;
  minuteIndex: number;
  price: number;
  vwap: number | null;
  priceReturn5Pct: number | null;
  ownVolumeMultiple: number | null;
  marketProjectedSlope5: number | null;
  marketRatioPct: number | null;
  state: EtfTPositionState;
  availableShares: number;
  isEtf: boolean;
  isLimitUp?: boolean;
  isLimitDown?: boolean;
}

export interface EtfTSignal {
  symbol: string;
  minuteIndex: number;
  direction: EtfTDirection | null;
  score: number;
  reasons: string[];
  blockedReason: string | null;
}

export interface EtfTAccountState {
  state: EtfTPositionState;
  availableShares: number;
  frozenShares: number;
  lastTradeDate: string | null;
}

export interface EtfTTrade {
  direction: EtfTDirection;
  openMinuteIndex: number;
  closeMinuteIndex: number | null;
  openPrice: number;
  closePrice: number | null;
  netReturn: number | null;
  reason: string;
}

export function evaluateEtfTSignal(input: EtfTSignalInput, config: Partial<EtfTConfig> = {}): EtfTSignal {
  const cfg = { ...DEFAULT_ETF_T_CONFIG, ...config };
  const base = { symbol: input.symbol, minuteIndex: input.minuteIndex, direction: null, score: 0, reasons: [] as string[], blockedReason: null as string | null };
  if (!input.isEtf) return { ...base, blockedReason: '仅支持 ETF 标的' };
  if (input.minuteIndex < cfg.sessionStartBar || input.minuteIndex > cfg.sessionEndBar) return { ...base, blockedReason: '不在策略开仓时段' };
  if (input.ownVolumeMultiple === null || input.vwap === null || input.priceReturn5Pct === null || input.marketProjectedSlope5 === null) return { ...base, blockedReason: '指标数据不足' };
  const nearVwap = Math.abs((input.price / input.vwap - 1) * 100) <= cfg.maxVwapDistancePct;
  const expanding = input.ownVolumeMultiple >= cfg.expandThreshold;
  const long = expanding && input.price > input.vwap && input.priceReturn5Pct > 0 && input.marketProjectedSlope5 >= 0 && !input.isLimitUp;
  const reverse = expanding && input.price < input.vwap && input.priceReturn5Pct < 0 && input.marketProjectedSlope5 <= 0 && !input.isLimitDown;
  if (long && input.state === 'IDLE' && input.availableShares > 0) return { ...base, direction: 'LONG_T', score: nearVwap ? 100 : 80, reasons: ['放量突破', '价格在均价线上方', '5分钟动量为正', '大盘预测斜率不弱'] };
  if (reverse && input.state === 'IDLE' && input.availableShares > 0) return { ...base, direction: 'REVERSE_T', score: nearVwap ? 100 : 80, reasons: ['放量下破', '价格在均价线下方', '5分钟动量为负', '大盘预测斜率走弱'] };
  return { ...base, blockedReason: input.state !== 'IDLE' ? '已有另一方向 T 仓位，互斥拦截' : input.availableShares <= 0 ? 'T+1 可用份额不足' : '条件未满足' };
}

export function settleEtfTDay(account: EtfTAccountState, tradeDate: string): EtfTAccountState {
  if (account.lastTradeDate === tradeDate) return account;
  return { ...account, availableShares: account.availableShares + account.frozenShares, frozenShares: 0, lastTradeDate: tradeDate };
}

export function openEtfT(account: EtfTAccountState, direction: EtfTDirection, tradeDate: string): EtfTAccountState {
  if (account.state !== 'IDLE' || account.availableShares <= 0) return account;
  return { state: direction === 'LONG_T' ? 'LONG_T_OPEN' : 'REVERSE_T_OPEN', availableShares: account.availableShares - 1, frozenShares: account.frozenShares + 1, lastTradeDate: tradeDate };
}

export function closeEtfT(account: EtfTAccountState, tradeDate: string): EtfTAccountState {
  if (account.state === 'IDLE') return account;
  return { ...account, state: 'IDLE', lastTradeDate: tradeDate };
}

export function calculateEtfTNetReturn(direction: EtfTDirection, openPrice: number, closePrice: number, config: Partial<EtfTConfig> = {}): number {
  const cfg = { ...DEFAULT_ETF_T_CONFIG, ...config };
  const gross = direction === 'LONG_T' ? (closePrice - openPrice) / openPrice : (openPrice - closePrice) / openPrice;
  return gross - cfg.feeRate - cfg.slippageRate;
}

export function summarizeEtfTTrades(trades: readonly EtfTTrade[]) {
  const returns = trades.map((t) => t.netReturn).filter((v): v is number => v !== null);
  const totalReturn = returns.reduce((a, b) => a + b, 0);
  const wins = returns.filter((v) => v > 0).length;
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const value of returns) { equity += value; peak = Math.max(peak, equity); maxDrawdown = Math.min(maxDrawdown, equity - peak); }
  return { tradeCount: returns.length, totalReturn, winRate: returns.length ? wins / returns.length : null, maxDrawdown, averageReturn: returns.length ? totalReturn / returns.length : null };
}
