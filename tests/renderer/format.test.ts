import { describe, expect, it } from 'vitest';
import {
  formatClockTime,
  formatPhaseLabel,
  formatPrice,
  formatSignedPct,
  formatSignedTurnover,
  formatSlopeTrend,
  formatTurnover,
  formatVolumePriceQuadrant,
  formatVolumeState,
  getSignedToneClass,
  getSignedToneColor,
  resolveSymbolStatusBadge,
} from '../../src/renderer/src/utils/format';
import type { SymbolEnergySnapshot } from '../../src/shared/types';

describe('renderer format utils', () => {
  it('formats turnover, signed metrics, phase/volume labels, and Asia/Shanghai clock time', () => {
    expect(formatTurnover(1.28e12)).toBe('1.28 万亿');
    expect(formatTurnover(864.5e8)).toBe('864.5 亿');
    expect(formatTurnover(5820e4)).toBe('5,820 万');
    expect(formatTurnover(null)).toBe('—');

    expect(formatSignedTurnover(842e8)).toBe('+842.0 亿');
    expect(formatSignedTurnover(-320e8)).toBe('-320.0 亿');
    expect(formatSignedTurnover(0)).toBe('0 元');

    expect(formatSignedPct(12.44, 1)).toBe('+12.4%');
    expect(formatSignedPct(-5.2, 1)).toBe('-5.2%');
    expect(formatSignedPct(0, 2)).toBe('0.00%');

    expect(formatVolumeState('EXPANDING')).toEqual({ label: '放量', tone: 'up' });
    expect(formatVolumeState('SHRINKING')).toEqual({ label: '缩量', tone: 'down' });
    expect(formatPhaseLabel('LUNCH_BREAK')).toBe('午休折叠');
    expect(formatPhaseLabel('POST_MARKET')).toBe('盘后复盘');

    // UTC 02:05:09 恒对应北京时间 10:05:09（独立于宿主机时区）
    expect(formatClockTime(Date.parse('2026-11-25T02:05:09.000Z'))).toBe('10:05:09');
    expect(formatClockTime(Date.parse('2026-11-25T16:30:45.000Z'))).toBe('00:30:45');
    expect(formatClockTime(null)).toBe('—');
  });

  it('enforces A-share red-up/green-down/flat-neutral tones and marginal slope formatting', () => {
    expect(getSignedToneClass(0.01)).toBe('tone-up');
    expect(getSignedToneClass(-0.01)).toBe('tone-down');
    expect(getSignedToneClass(0)).toBe('');
    expect(getSignedToneClass(null)).toBe('');
    expect(getSignedToneClass(Number.NaN)).toBe('');

    expect(getSignedToneColor(1)).toBe('#ff7b72');
    expect(getSignedToneColor(-1)).toBe('#56d364');
    expect(getSignedToneColor(0)).toBe('#e6edf3');
    expect(getSignedToneColor(undefined)).toBe('#e6edf3');

    expect(formatPrice(3321.46)).toBe('3321.5');
    expect(formatPrice(18.526)).toBe('18.53');
    expect(formatPrice(18.526, '600519.SH')).toBe('18.53');
    expect(formatPrice(0.622, '588170.SH')).toBe('0.622');
    expect(formatPrice(2.196, '159915.SZ')).toBe('2.196');
    expect(formatPrice(1.45, '161005.SZ')).toBe('1.450');
    expect(formatPrice(0)).toBe('—');

    expect(formatSlopeTrend(0, 1.0)).toEqual({
      arrow: '→',
      label: '0.00%/分 · 1.00x',
      tone: 'flat',
    });
    expect(formatSlopeTrend(3.2, 1.6)).toEqual({
      arrow: '▲',
      label: '急放 +3.20%/分 · 1.60x',
      tone: 'surge',
    });
    expect(formatSlopeTrend(-3.2, 0.6)).toEqual({
      arrow: '▼',
      label: '急缩 -3.20%/分 · 0.60x',
      tone: 'shrink',
    });

    // 盘后/休市复盘态：保留尾盘斜率数值，去掉急放/急缩标签并降为中性灰样式
    expect(formatSlopeTrend(-17.45, 0.62, 3.0, -3.0, { postCloseReview: true })).toEqual({
      arrow: '',
      label: '尾盘 -17.45%/分 · 0.62x',
      tone: 'flat',
    });
    expect(formatSlopeTrend(5.5, 1.8, 3.0, -3.0, { postCloseReview: true })).toEqual({
      arrow: '',
      label: '尾盘 +5.50%/分 · 1.80x',
      tone: 'flat',
    });
  });

  it('maps volume-price quadrants with A-share red/green hierarchy and resolves symbol status badges with stale/degraded priority', () => {
    expect(formatVolumePriceQuadrant('EXPANDING_UP')).toMatchObject({
      label: '放量上涨',
      badgeClass: 'badge-vp-expanding-up',
      textColor: '#ffffff',
    });
    expect(formatVolumePriceQuadrant('EXPANDING_DOWN')).toMatchObject({
      label: '放量下跌',
      badgeClass: 'badge-vp-expanding-down',
      textColor: '#ffffff',
    });
    expect(formatVolumePriceQuadrant('SHRINKING_UP')).toMatchObject({
      label: '缩量上涨',
      badgeClass: 'badge-vp-shrinking-up',
    });
    expect(formatVolumePriceQuadrant('SHRINKING_DOWN')).toMatchObject({
      label: '缩量下跌',
      badgeClass: 'badge-vp-shrinking-down',
    });

    const baseSnap: SymbolEnergySnapshot = {
      symbol: '300750.SZ',
      name: '宁德时代',
      isIndex: false,
      quote: {
        symbol: '300750.SZ',
        name: '宁德时代',
        price: 210,
        prevClose: 200,
        open: 202,
        high: 212,
        low: 201,
        changeAmt: 10,
        changePct: 5.0,
        volumeShares: 1_000_000,
        turnover: 2.1e9,
        tradeDate: '2026-11-25',
        timestampMs: Date.now(),
        source: 'tencent',
      },
      metrics: {
        minuteIndex: 60,
        elapsedSeconds: 30,
        todayCumTurnover: 2.1e9,
        prevAlignedCumTurnover: 1.5e9,
        cumDiff: 0.6e9,
        cumRatio: 0.4,
        cumRatioPct: 40,
        predictedFullDayTurnover: null,
        volumeState: 'EXPANDING',
        slope: 1.2,
        windowMultiple: 1.4,
        windowDeviationPct: 40,
        slopeWindow: 5,
      },
      auctionTurnover: null,
      prevAuctionTurnover: null,
      prevFullDayTurnover: null,
      todaySeries: [],
      prevSeries: [],
      degraded: false,
      degradedReason: null,
    };

    // 正常四象限
    expect(resolveSymbolStatusBadge(baseSnap)).toEqual({
      label: '放量上涨',
      badgeClass: 'badge-vp-expanding-up',
      quadrant: 'EXPANDING_UP',
    });

    // 全局陈旧优先于降级与四象限
    expect(
      resolveSymbolStatusBadge({ ...baseSnap, degraded: true }, { stale: true })
    ).toMatchObject({
      label: '陈旧',
      badgeClass: 'badge-warn',
      quadrant: null,
    });

    // 标的降级显示「降级」，不显示四象限
    expect(
      resolveSymbolStatusBadge({
        ...baseSnap,
        degraded: true,
        degradedReason: 'MISSING_MINUTES',
      })
    ).toEqual({
      label: '降级',
      badgeClass: 'badge-warn',
      quadrant: null,
      title: 'MISSING_MINUTES',
    });

    // 平盘涨跌幅（+0.1%）回退为两字量能徽章「放量」
    expect(
      resolveSymbolStatusBadge({
        ...baseSnap,
        quote: { ...baseSnap.quote!, changePct: 0.1 },
      })
    ).toEqual({
      label: '放量',
      badgeClass: 'badge-up',
      quadrant: null,
    });

    // 平量回退「平量」
    expect(
      resolveSymbolStatusBadge({
        ...baseSnap,
        metrics: { ...baseSnap.metrics!, volumeState: 'FLAT' },
      })
    ).toEqual({
      label: '平量',
      badgeClass: 'badge-flat',
      quadrant: null,
    });

    // 现价无效（<= 0）时不显示四象限，回退两字量能徽章
    expect(
      resolveSymbolStatusBadge({
        ...baseSnap,
        quote: { ...baseSnap.quote!, price: 0 },
      })
    ).toEqual({
      label: '放量',
      badgeClass: 'badge-up',
      quadrant: null,
    });
  });
});
