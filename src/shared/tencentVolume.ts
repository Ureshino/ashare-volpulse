/** 腾讯科创板可能直接返回股数。仅在按股计算的均价与现价同量级时采用。 */
export function tencentVolumeShares(symbol: string, raw: number, turnover: number, price: number) {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (/^68[89]\d{3}\.SH$/.test(symbol) && price > 0) {
    const ratio = turnover / raw / price;
    if (ratio >= 0.5 && ratio <= 2) return raw;
  }
  return raw * 100;
}
