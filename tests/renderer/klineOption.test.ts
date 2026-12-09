import { describe, expect, it } from 'vitest';
import type { KlineBarRow, KlineMaSeries } from '../../src/shared/kline';
import { buildKlineMaSeries, pickIntradayMaSeries } from '../../src/shared/kline';
import {
  MA_COLORS,
  buildCandlestickOption,
  buildIntradayLineOption,
  maColor,
} from '../../src/renderer/src/detail/klineOption';
import {
  DAY_MA_REFRESH_MIN_MS,
  INTRADAY_FINAL_SLOT,
  INTRADAY_LUNCH_SLOT,
  INTRADAY_SLOT_COUNT,
  INTRADAY_X_LABELS,
  MAX_AUTO_REFRESH_MS,
  MIN_AUTO_REFRESH_MS,
  buildIntradayPriceSeries,
  buildMaReferences,
  lastPositiveValue,
  resolveAutoRefreshIntervalMs,
  resolveChartHeaderQuote,
  resolveKlineRefreshIntervalMs,
  shouldAutoRefresh,
} from '../../src/renderer/src/detail/intradaySeries';
import { TOTAL_TRADING_MINUTES } from '../../src/core/tradingClock';

function makeBars(closes: number[]): KlineBarRow[] {
  return closes.map((close, index) => ({
    time: `2026-11-${String((index % 28) + 1).padStart(2, '0')}`,
    open: close - 0.1,
    close,
    high: close + 0.2,
    low: close - 0.2,
    volume: 1000 + index,
    amount: 100000 + index,
  }));
}

describe('MA colors', () => {
  it('gives each default window a distinct color', () => {
    const colors = [7, 15, 20, 55, 60, 233].map(maColor);
    expect(new Set(colors).size).toBe(6);
    expect(MA_COLORS[7]).toBe(colors[0]);
    // 20 / 60 是新增档位，必须各有色值，不能掉到中性灰
    expect(MA_COLORS[20]).not.toBe('#8b949e');
    expect(MA_COLORS[60]).not.toBe('#8b949e');
  });

  it('falls back to a neutral color for non-default windows', () => {
    expect(maColor(99)).toBe('#8b949e');
  });
});

describe('buildCandlestickOption', () => {
  const bars = makeBars([10, 10.2, 10.1, 10.4, 10.3]);
  const maSeries: KlineMaSeries[] = buildKlineMaSeries(bars);

  it('orders each candle as [open, close, low, high]', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'day', name: '测试' }) as any;
    const candle = option.series[0];
    expect(candle.type).toBe('candlestick');
    expect(candle.data[0]).toEqual([bars[0].open, bars[0].close, bars[0].low, bars[0].high]);
  });

  it('emits one line series per MA window plus a volume bar series', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'm15', name: '测试' }) as any;
    const lineSeries = option.series.filter((s: any) => s.type === 'line');
    expect(lineSeries).toHaveLength(6);
    expect(lineSeries.map((s: any) => s.name)).toEqual([
      'MA7',
      'MA15',
      'MA20',
      'MA55',
      'MA60',
      'MA233',
    ]);
    // 样本不足的均线必须保留 null，不允许 connectNulls 把缺口连起来
    expect(lineSeries[0].connectNulls).toBe(false);
    expect(lineSeries[5].data.every((v: number | null) => v === null)).toBe(true);

    const volume = option.series.find((s: any) => s.type === 'bar');
    expect(volume).toBeDefined();
    expect(volume.xAxisIndex).toBe(1);
  });

  it('shows each MA latest value in the legend instead of tooltip only', () => {
    // 收盘价 10..14，MA7 最后一根 = (8+9+10+11+12+13+14)/7 之类 —— 这里只要求数值正确出现在图例文字里
    const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
    const legendBars = makeBars(closes);
    const legendMa = buildKlineMaSeries(legendBars);
    const option = buildCandlestickOption({
      bars: legendBars,
      maSeries: legendMa,
      period: 'day',
      name: '测试',
    }) as any;

    // 图例项名字必须是纯窗口名（点击开关靠它匹配 series），颜色是该均线自己的色
    const legendData = option.legend.data as Array<{ name: string; textStyle: { color: string } }>;
    expect(legendData.map((d) => d.name)).toEqual(['MA7', 'MA15', 'MA20', 'MA55', 'MA60', 'MA233']);
    expect(legendData[0].textStyle.color).toBe(maColor(7));
    expect(legendData[2].textStyle.color).toBe(maColor(20));

    // 图例文字 = `MAxx 最新值`
    const ma7Last = legendMa[0].values.at(-1) as number;
    expect(option.legend.formatter('MA7')).toBe(`MA7 ${ma7Last.toFixed(2)}`);
    // 样本不足的窗口不允许造假数值，显示破折号
    expect(option.legend.formatter('MA233')).toBe('MA233 —');
    // 未知名字原样返回，不至于把图例搞成空白
    expect(option.legend.formatter('K线')).toBe('K线');
  });

  it('keeps the two-grid layout and enables zoom for long minute series', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'm5', name: '测试' }) as any;
    expect(option.grid).toHaveLength(2);
    expect(option.xAxis).toHaveLength(2);
    expect(option.dataZoom.length).toBeGreaterThanOrEqual(2);
  });

  it('opens with the last 120 bars for daily and the last 50 bars for minute periods', () => {
    // 320 根日K → 只展示最近 120 根
    const dayOption = buildCandlestickOption({
      bars: makeBars(Array.from({ length: 320 }, (_v, i) => 10 + i * 0.01)),
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    expect(dayOption.dataZoom[0].start).toBe(62.5);
    expect(dayOption.dataZoom[0].end).toBe(100);
    expect(dayOption.dataZoom[1].start).toBe(62.5);
    expect(dayOption.dataZoom[1].end).toBe(100);

    // 800 根 15 分K → 只展示最近 50 根（与周期长短无关）
    const minuteOption = buildCandlestickOption({
      bars: makeBars(Array.from({ length: 800 }, (_v, i) => 10 + i * 0.01)),
      maSeries,
      period: 'm15',
      name: '测试',
    }) as any;
    expect(minuteOption.dataZoom[0].start).toBe(93.75);
    expect(minuteOption.dataZoom[1].start).toBe(93.75);

    // 数据不足视窗根数时展示全部，不硬拉出一个空白的左半边
    const shortOption = buildCandlestickOption({ bars, maSeries, period: 'm120', name: '测试' }) as any;
    expect(shortOption.dataZoom[0].start).toBe(0);
  });

  it('colours volume bars red on up-closes and green on down-closes', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'day', name: '测试' }) as any;
    const volume = option.series.find((s: any) => s.type === 'bar');
    const colorFn = volume.itemStyle.color;

    const upBar = { close: 10.5, open: 10.0 };
    const downBar = { close: 10.0, open: 10.5 };
    const upOption = buildCandlestickOption({
      bars: [{ ...bars[0], ...upBar }],
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    const downOption = buildCandlestickOption({
      bars: [{ ...bars[0], ...downBar }],
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    expect(upOption.series.find((s: any) => s.type === 'bar').itemStyle.color({ dataIndex: 0 })).toBe(
      '#f85149'
    );
    expect(
      downOption.series.find((s: any) => s.type === 'bar').itemStyle.color({ dataIndex: 0 })
    ).toBe('#2ea043');
    // 越界索引必须安全退化，不能抛
    expect(colorFn({ dataIndex: 999 })).toBe('#8b949e');
  });

  it('computes each candle pct against the previous candle close, not against today prevClose', () => {
    // close 序列 10 → 11 → 9.9，逐根涨跌幅应为 +10.00% 与 -10.00%
    const seriesBars = makeBars([10, 11, 9.9]);
    const seriesMa = buildKlineMaSeries(seriesBars);
    const option = buildCandlestickOption({
      bars: seriesBars,
      maSeries: seriesMa,
      period: 'day',
      name: '测试',
    }) as any;
    const formatter = option.tooltip.formatter;

    // 第一根没有前收 → 不显示涨跌幅
    const firstHtml: string = formatter([{ dataIndex: 0 }]);
    expect(firstHtml).not.toContain('%</span>');

    const upHtml: string = formatter([{ dataIndex: 1 }]);
    expect(upHtml).toContain('+10.00%');
    expect(upHtml).toContain('#ff7b72');

    const downHtml: string = formatter([{ dataIndex: 2 }]);
    expect(downHtml).toContain('-10.00%');
    expect(downHtml).toContain('#56d364');
  });
});

describe('buildIntradayLineOption', () => {
  const xLabels = ['09:25', '09:30', '09:31'];
  const priceSeries: Array<number | null> = [10.1, 10.2, null];

  it('draws MA references and the previous close as markLines', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      maReferences: [
        { window: 7, value: 10.05 },
        { window: 233, value: 9.8 },
      ],
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;

    const markLine = option.series[0].markLine;
    // 2 条均线 + 1 条昨收
    expect(markLine.data).toHaveLength(3);
    expect(markLine.data[0].yAxis).toBe(10.05);
    expect(markLine.data[0].lineStyle.type).toBe('dashed');
    expect(markLine.data[2].name).toBe('昨收');
    expect(markLine.data[2].lineStyle.type).toBe('dotted');
  });

  it('omits the previous-close line when preClose is missing', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      maReferences: [{ window: 7, value: 10.05 }],
      preClose: null,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    expect(option.series[0].markLine.data).toHaveLength(1);
  });

  it('keeps null gaps in the price line (no zero filling)', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      maReferences: [],
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    expect(option.series[0].data).toEqual([10.1, 10.2, null]);
    expect(option.series[0].connectNulls).toBe(false);
  });

  it('appends the day change pct after the intraday price in the tooltip', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries: [10.1, 11, null],
      priceSeriesName: '分时价',
      maReferences: [],
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    const html: string = option.tooltip.formatter([{ dataIndex: 1 }]);
    expect(html).toContain('11.00');
    expect(html).toContain('+10.00%');
    expect(html).toContain('#ff7b72');
  });

  it('omits the intraday pct when preClose is missing instead of faking it', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries: [10.1, 11, null],
      priceSeriesName: '分时价',
      maReferences: [],
      preClose: null,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    const html: string = option.tooltip.formatter([{ dataIndex: 1 }]);
    expect(html).toContain('11.00');
    expect(html).not.toContain('+10.00%');
  });

  it('labels the lunch divider and the closing slot on the x axis', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      maReferences: [],
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: 1,
      finalSlot: 2,
    }) as any;
    const formatter = option.xAxis[0].axisLabel.formatter;
    expect(formatter('x', 1)).toBe('11:30/13:00');
    expect(formatter('x', 2)).toBe('15:00');
    expect(formatter('09:30', 0)).toBe('09:30');
  });
});

describe('intradaySeries helpers', () => {
  it('exposes a 241-slot folded axis', () => {
    expect(INTRADAY_SLOT_COUNT).toBe(TOTAL_TRADING_MINUTES + 1);
    expect(INTRADAY_SLOT_COUNT).toBe(241);
    expect(INTRADAY_X_LABELS).toHaveLength(241);
    expect(INTRADAY_X_LABELS[0]).toBe('09:25');
    expect(INTRADAY_LUNCH_SLOT).toBe(121);
    expect(INTRADAY_FINAL_SLOT).toBe(240);
  });

  it('places minute 0 at slot 1 and keeps missing minutes null', () => {
    const snapshot: any = {
      todaySeries: [
        { minuteIndex: 0, price: 10.1 },
        { minuteIndex: 2, price: 10.3 },
      ],
      quote: { price: 10.3 },
    };
    const series = buildIntradayPriceSeries(snapshot);
    expect(series).toHaveLength(241);
    expect(series[1]).toBe(10.1);
    expect(series[2]).toBeNull();
    expect(series[3]).toBe(10.3);
    expect(series.filter((v) => v !== null)).toHaveLength(3);
  });

  it('ignores out-of-range minute indices and non-positive prices', () => {
    const snapshot: any = {
      todaySeries: [
        { minuteIndex: -1, price: 10.1 },
        { minuteIndex: 240, price: 10.2 },
        { minuteIndex: 5, price: 0 },
        { minuteIndex: 6, price: Number.NaN },
      ],
      quote: null,
    };
    const series = buildIntradayPriceSeries(snapshot);
    expect(series.filter((v) => v !== null)).toHaveLength(0);
  });

  it('returns an all-null series when the snapshot is missing', () => {
    expect(buildIntradayPriceSeries(null).every((v) => v === null)).toBe(true);
    expect(buildIntradayPriceSeries(undefined)).toHaveLength(241);
  });

  it('skips MA windows without enough samples when building references', () => {
    const bars = makeBars(Array.from({ length: 20 }, (_v, i) => 10 + i * 0.01));
    // 分时参考线只取 7/15/55/233 四条；20 根样本只够 MA7 与 MA15
    const references = buildMaReferences(pickIntradayMaSeries(buildKlineMaSeries(bars)));
    expect(references.map((r) => r.window)).toEqual([7, 15]);
    for (const ref of references) {
      expect(ref.value).toBeGreaterThan(0);
    }
  });
});

describe('auto refresh cadence', () => {
  function makeStatus(phase: string, pollingIntervalSec: number): any {
    return { phase, pollingIntervalSec };
  }

  it('enables auto refresh only during trading phases', () => {
    expect(shouldAutoRefresh(makeStatus('OPEN_AUCTION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('AUCTION_GAP', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('MORNING_SESSION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('AFTERNOON_SESSION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('LUNCH_BREAK', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('POST_MARKET', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('CLOSED_DAY', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('PRE_MARKET', 3))).toBe(false);
    expect(shouldAutoRefresh(null)).toBe(false);
    expect(shouldAutoRefresh(undefined)).toBe(false);
  });

  it('follows the scheduler polling interval and clamps it', () => {
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 3))).toBe(3000);
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 6))).toBe(6000);
    // 低于下限被抬到 3s，高于上限被压到 30s
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 0.5))).toBe(MIN_AUTO_REFRESH_MS);
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 120))).toBe(MAX_AUTO_REFRESH_MS);
    expect(resolveAutoRefreshIntervalMs(null)).toBeNull();
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', Number.NaN))).toBeNull();
  });

  it('keeps minute mode on the live cadence but throttles day-kline reloads', () => {
    expect(resolveKlineRefreshIntervalMs(3000, 'minute')).toBe(3000);
    expect(resolveKlineRefreshIntervalMs(3000, 'day')).toBe(DAY_MA_REFRESH_MIN_MS);
    expect(resolveKlineRefreshIntervalMs(3000, 'intraday')).toBe(DAY_MA_REFRESH_MIN_MS);
    // 已经比下限更慢时不再被拉快
    expect(resolveKlineRefreshIntervalMs(90_000, 'day')).toBe(90_000);
  });
});

describe('chart header quote', () => {
  it('prefers the live quote and derives the day change from preClose', () => {
    // 东山精密 002384：昨收 72.52，最新 79.77 -> +10.00%
    const quote = resolveChartHeaderQuote({ latestPrice: 79.77, fallbackPrice: 10, preClose: 72.52 });
    expect(quote.price).toBe(79.77);
    expect(quote.changePct?.toFixed(2)).toBe('10.00');
  });

  it('falls back to the loaded series when the live quote is missing', () => {
    const quote = resolveChartHeaderQuote({ latestPrice: null, fallbackPrice: 10.69, preClose: 10.72 });
    expect(quote.price).toBe(10.69);
    expect(quote.changePct?.toFixed(2)).toBe('-0.28');
  });

  it('never invents a change when preClose or price is invalid', () => {
    expect(resolveChartHeaderQuote({ latestPrice: 10, fallbackPrice: null, preClose: null })).toEqual({
      price: 10,
      changePct: null,
    });
    expect(resolveChartHeaderQuote({ latestPrice: 0, fallbackPrice: null, preClose: 10 })).toEqual({
      price: null,
      changePct: null,
    });
    expect(resolveChartHeaderQuote({ latestPrice: null, fallbackPrice: null, preClose: 10 })).toEqual({
      price: null,
      changePct: null,
    });
  });

  it('picks the last valid price from a slot series', () => {
    expect(lastPositiveValue([null, 10.1, 10.2, null, null])).toBe(10.2);
    expect(lastPositiveValue([null, null])).toBeNull();
    expect(lastPositiveValue([])).toBeNull();
    // 0 与 NaN 都不是有效成交价
    expect(lastPositiveValue([10.1, 0, Number.NaN])).toBe(10.1);
  });
});
