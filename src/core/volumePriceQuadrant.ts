import type { VolumeState } from './energyEngine';

export const VOLUME_PRICE_FLAT_THRESHOLD_PCT = 0.1;
const FLAT_BOUNDARY_EPSILON = 1e-9;
export type VolumePriceQuadrant = 'EXPANDING_UP' | 'EXPANDING_DOWN' | 'SHRINKING_UP' | 'SHRINKING_DOWN';
export type PriceDirection = 'UP' | 'DOWN' | 'FLAT' | 'UNAVAILABLE';
export interface MinutePricePoint { readonly minuteIndex: number; readonly price: number }
export interface VolumePriceQuadrantInput {
  readonly volumeState: VolumeState | null | undefined;
  readonly changePct?: number | null;
  readonly price?: number | null;
  readonly prevClose?: number | null;
  readonly prevSeries?: readonly MinutePricePoint[] | null;
  readonly degraded?: boolean;
  readonly stale?: boolean;
}
const isValidPositivePrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
export function resolvePrevClose(params: { quotePrevClose?: number | null; prevSeries?: readonly MinutePricePoint[] | null }): number | null {
  if (isValidPositivePrice(params.quotePrevClose)) return params.quotePrevClose;
  for (let i = (params.prevSeries?.length ?? 0) - 1; i >= 0; i--) {
    const bar = params.prevSeries![i];
    if (bar.minuteIndex === 239 && isValidPositivePrice(bar.price)) return bar.price;
  }
  return null;
}
export function computeChangePct(price: number | null | undefined, prevClose: number | null | undefined): number | null {
  if (!isValidPositivePrice(price) || !isValidPositivePrice(prevClose)) return null;
  return ((price - prevClose) / prevClose) * 100;
}
export function classifyPriceDirection(changePct: number | null | undefined): PriceDirection {
  if (typeof changePct !== 'number' || !Number.isFinite(changePct)) return 'UNAVAILABLE';
  const bound = VOLUME_PRICE_FLAT_THRESHOLD_PCT + FLAT_BOUNDARY_EPSILON;
  if (changePct > bound) return 'UP';
  if (changePct < -bound) return 'DOWN';
  return 'FLAT';
}
export function evaluateVolumePriceQuadrant(input: VolumePriceQuadrantInput): VolumePriceQuadrant | null {
  if (input.degraded || input.stale) return null;
  if (input.volumeState !== 'EXPANDING' && input.volumeState !== 'SHRINKING') return null;
  if (input.price !== undefined && !isValidPositivePrice(input.price)) return null;
  const hasPrev = input.prevClose !== undefined || input.prevSeries !== undefined;
  let change: number | null = null;
  if (!hasPrev) change = typeof input.changePct === 'number' && Number.isFinite(input.changePct) ? input.changePct : null;
  else {
    const prev = resolvePrevClose({ quotePrevClose: input.prevClose, prevSeries: input.prevSeries });
    if (prev === null) return null;
    change = isValidPositivePrice(input.prevClose) && typeof input.changePct === 'number' && Number.isFinite(input.changePct)
      ? input.changePct : computeChangePct(input.price, prev);
  }
  const direction = classifyPriceDirection(change);
  if (direction === 'UP') return input.volumeState === 'EXPANDING' ? 'EXPANDING_UP' : 'SHRINKING_UP';
  if (direction === 'DOWN') return input.volumeState === 'EXPANDING' ? 'EXPANDING_DOWN' : 'SHRINKING_DOWN';
  return null;
}
