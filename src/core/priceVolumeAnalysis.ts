import type { KlineBarRow, KlinePeriod } from '../shared/kline';

export type DivergenceType = 'PRICE_UP_VOLUME_DOWN' | 'PRICE_DOWN_VOLUME_UP' | 'NONE' | 'UNAVAILABLE';
export interface PriceVolumeDivergence {
  type: DivergenceType;
  priceChangePct: number | null;
  volumeChangePct: number | null;
  score: number;
  message: string;
}

export interface ResonancePeriodResult {
  period: KlinePeriod;
  trend: 'UP' | 'DOWN' | 'FLAT' | 'UNAVAILABLE';
  volumeTrend: 'UP' | 'DOWN' | 'FLAT' | 'UNAVAILABLE';
  bars: number;
}

export interface MultiPeriodResonance {
  direction: 'BULLISH' | 'BEARISH' | 'MIXED' | 'UNAVAILABLE';
  score: number;
  message: string;
  periods: ResonancePeriodResult[];
}

function pct(from: number, to: number): number | null {
  return Number.isFinite(from) && from > 0 && Number.isFinite(to) ? ((to - from) / from) * 100 : null;
}

function trend(v: number | null, threshold = 0.5): ResonancePeriodResult['trend'] {
  if (v === null) return 'UNAVAILABLE';
  if (v >= threshold) return 'UP';
  if (v <= -threshold) return 'DOWN';
  return 'FLAT';
}

export function detectPriceVolumeDivergence(bars: readonly KlineBarRow[], lookback = 5): PriceVolumeDivergence {
  if (bars.length < Math.max(2, lookback)) return { type: 'UNAVAILABLE', priceChangePct: null, volumeChangePct: null, score: 0, message: '数据不足，无法判断量价背离' };
  const start = bars[bars.length - lookback];
  const end = bars[bars.length - 1];
  const priceChangePct = pct(start.close, end.close);
  const volumes = bars.slice(-lookback).map((b) => b.volume).filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  if (priceChangePct === null || volumes.length < lookback) return { type: 'UNAVAILABLE', priceChangePct, volumeChangePct: null, score: 0, message: '成交量缺失，无法判断量价背离' };
  const firstVol = volumes.slice(0, Math.ceil(volumes.length / 2)).reduce((a, b) => a + b, 0) / Math.ceil(volumes.length / 2);
  const lastVol = volumes.slice(Math.floor(volumes.length / 2)).reduce((a, b) => a + b, 0) / (volumes.length - Math.floor(volumes.length / 2));
  const volumeChangePct = pct(firstVol, lastVol);
  if (volumeChangePct === null) return { type: 'UNAVAILABLE', priceChangePct, volumeChangePct: null, score: 0, message: '成交量无效，无法判断量价背离' };
  const divergent = Math.sign(priceChangePct) !== Math.sign(volumeChangePct) && Math.abs(priceChangePct) >= 1 && Math.abs(volumeChangePct) >= 5;
  const type = divergent ? (priceChangePct > 0 ? 'PRICE_UP_VOLUME_DOWN' : 'PRICE_DOWN_VOLUME_UP') : 'NONE';
  return { type, priceChangePct, volumeChangePct, score: divergent ? Math.min(100, Math.round((Math.abs(priceChangePct) + Math.abs(volumeChangePct)) * 2)) : 0, message: divergent ? (type === 'PRICE_UP_VOLUME_DOWN' ? '价格上涨但成交量走弱，注意放量不足' : '价格下跌但成交量放大，注意抛压增强') : '暂未发现明显量价背离' };
}

export function evaluateMultiPeriodResonance(series: ReadonlyMap<KlinePeriod, readonly KlineBarRow[]>): MultiPeriodResonance {
  const periods: ResonancePeriodResult[] = [];
  for (const [period, bars] of series) {
    if (bars.length < 3) { periods.push({ period, trend: 'UNAVAILABLE', volumeTrend: 'UNAVAILABLE', bars: bars.length }); continue; }
    const price = pct(bars[Math.max(0, bars.length - 3)].close, bars[bars.length - 1].close);
    const vols = bars.slice(-3).map((b) => b.volume).filter((v): v is number => v !== null && Number.isFinite(v));
    const volume = vols.length === 3 ? pct(vols[0], (vols[1] + vols[2]) / 2) : null;
    periods.push({ period, trend: trend(price), volumeTrend: trend(volume, 5), bars: bars.length });
  }
  const usable = periods.filter((p) => p.trend !== 'UNAVAILABLE');
  if (!usable.length) return { direction: 'UNAVAILABLE', score: 0, message: '周期数据不足，无法判断共振', periods };
  const up = usable.filter((p) => p.trend === 'UP').length;
  const down = usable.filter((p) => p.trend === 'DOWN').length;
  const direction = up === usable.length ? 'BULLISH' : down === usable.length ? 'BEARISH' : 'MIXED';
  const score = Math.round((Math.max(up, down) / usable.length) * 100);
  return { direction, score, message: direction === 'BULLISH' ? `多周期看涨共振 ${score}%` : direction === 'BEARISH' ? `多周期看跌共振 ${score}%` : `多周期方向分化 ${score}%`, periods };
}
