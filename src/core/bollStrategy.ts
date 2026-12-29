/** ETF 日K BOLL 轨研究信号。只生成研究/提醒信号，不执行交易。 */
export type BollResearchAction = 'ACCUMULATE' | 'REDUCE' | 'PAUSE' | 'HOLD';
export interface BollBands { middle: number; upper: number; lower: number; stddev: number; }
export interface BollResearchInput { closes: readonly number[]; currentPrice: number; currentVolume?: number | null; averageVolume?: number | null; systemRisk?: boolean; }
export interface BollResearchSignal { action: BollResearchAction; bands: BollBands; reason: string; confidence: 'HIGH' | 'MEDIUM' | 'LOW'; }
export function calculateBollBands(closes: readonly number[], period = 20, multiplier = 2): BollBands | null {
  if (closes.length < period || !closes.slice(-period).every(v => Number.isFinite(v) && v > 0)) return null;
  const values = closes.slice(-period); const middle = values.reduce((a, b) => a + b, 0) / period;
  const variance = values.reduce((a, b) => a + (b - middle) ** 2, 0) / period; const stddev = Math.sqrt(variance);
  return { middle, upper: middle + multiplier * stddev, lower: middle - multiplier * stddev, stddev };
}
export function evaluateBollResearch(input: BollResearchInput): BollResearchSignal | null {
  const bands = calculateBollBands(input.closes); if (!bands || !Number.isFinite(input.currentPrice) || input.currentPrice <= 0) return null;
  if (input.systemRisk) return { action: 'PAUSE', bands, reason: '系统性风险信号，暂停 BOLL 加仓', confidence: 'HIGH' };
  const volumeKnown = Number.isFinite(input.currentVolume) && Number.isFinite(input.averageVolume) && (input.averageVolume ?? 0) > 0;
  const shrinking = volumeKnown ? (input.currentVolume as number) < (input.averageVolume as number) : false;
  const expanding = volumeKnown ? (input.currentVolume as number) > (input.averageVolume as number) : false;
  if (input.currentPrice <= bands.lower) {
    if (expanding) return { action: 'PAUSE', bands, reason: '放量跌穿 BOLL 下轨，暂停加仓', confidence: 'HIGH' };
    if (shrinking) return { action: 'ACCUMULATE', bands, reason: '缩量回踩 BOLL 下轨，研究性加仓', confidence: 'MEDIUM' };
    return { action: 'PAUSE', bands, reason: '触及 BOLL 下轨，成交量数据不足', confidence: 'LOW' };
  }
  if (input.currentPrice >= bands.upper) return { action: 'REDUCE', bands, reason: '触及 BOLL 上轨，减回部分仓位', confidence: 'MEDIUM' };
  return { action: 'HOLD', bands, reason: '价格位于 BOLL 通道内，维持观察', confidence: 'LOW' };
}
