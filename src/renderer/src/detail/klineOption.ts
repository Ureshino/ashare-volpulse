import type { EChartsCoreOption } from 'echarts/core';
import type { KlineBarRow, KlineMaSeries } from '../../../shared/kline';
import {
  klinePeriodLabel,
  lastMaValue,
  resolveKlineZoomStart,
  type KlinePeriod,
} from '../../../shared/kline';
import { escapeHtml, formatAxisNumber } from './chartOption';
import { formatPrice, formatSignedPct, getSignedToneColor } from '../utils/format';
import {
  buildIntradayBandSeries,
  buildIntradayBandSignals,
  resolveIntradayAxisBounds,
} from './intradaySeries';

/**
 * 均线配色：7 / 15 / 20 / 55 / 60 / 233，与同花顺习惯接近（短中长线区分明显）。
 * 20 与 60 是后加的档位，分别用橙、青，避免与既有四色的金/蓝/紫/绿混淆。
 */
export const MA_COLORS: Record<number, string> = {
  7: '#f0b72f',
  15: '#58a6ff',
  20: '#ff8a65',
  55: '#d2a8ff',
  60: '#39c5cf',
  233: '#56d364',
};

export function maColor(window: number): string {
  return MA_COLORS[window] ?? '#8b949e';
}

/** 实时分时图配色（与 IntradayView 上方均价数字共用，保证数字与曲线同色） */
export const INTRADAY_AVERAGE_COLOR = '#f0b72f';
export const INTRADAY_UPPER_BAND_COLOR = '#ff7b72';
export const INTRADAY_LOWER_BAND_COLOR = '#56d364';
export const INTRADAY_BUY_ARROW_COLOR = '#ff7b72';
export const INTRADAY_SELL_ARROW_COLOR = '#56d364';

/**
 * 图例文案：`MA7 12.34`。
 * 把最新一根的均线数值直接写进图例，用户不必再为了看均线数值去悬停 tooltip。
 * 数值随每次重建 option 刷新（日K/分钟K 都是盘后或盘中重新取数后重建）。
 */
function maLegendLabel(series: KlineMaSeries, name: string): string {
  const value = lastMaValue(series);
  if (value === null) return `${name} —`;
  return `${name} ${formatPrice(value)}`;
}

function pickVolumeScale(bars: readonly KlineBarRow[]): { divisor: number; unit: string } {
  let maxVal = 0;
  for (const b of bars) {
    if (b.volume !== null && Number.isFinite(b.volume) && b.volume > maxVal) maxVal = b.volume;
  }
  if (maxVal >= 1e8) return { divisor: 1e8, unit: '亿股' };
  if (maxVal >= 1e4) return { divisor: 1e4, unit: '万股' };
  return { divisor: 1, unit: '股' };
}

function maTooltipLines(maSeries: readonly KlineMaSeries[], index: number): string {
  return maSeries
    .map((s) => {
      const v = s.values[index];
      if (v === null || !Number.isFinite(v)) return '';
      return `<div style="color:${maColor(s.window)}">MA${s.window}: ${formatPrice(v)}</div>`;
    })
    .filter(Boolean)
    .join('');
}

/**
 * 构建蜡烛图（日K / 分钟K 共用）：
 * - 上网格：蜡烛 + 6 条均线（7/15/20/55/60/233，样本不足处断线，绝不补零）
 * - 下网格：成交量柱，红涨绿跌与蜡烛同色
 * - 图例直接展示每条均线的最新数值（`MA20 12.34`），不必悬停 tooltip
 * - 支持滚轮 / 拖拽缩放（分钟K 800 根需要局部放大观察）
 */
export function buildCandlestickOption(params: {
  bars: readonly KlineBarRow[];
  maSeries: readonly KlineMaSeries[];
  period: KlinePeriod;
  name: string;
}): EChartsCoreOption {
  const { bars, maSeries, period, name } = params;
  const volumeScale = pickVolumeScale(bars);

  const categories = bars.map((b) => b.time);
  // ECharts 蜡烛图数值顺序固定为 [开, 收, 低, 高]
  const candleData = bars.map((b) => [b.open, b.close, b.low, b.high]);
  const volumeData = bars.map((b) => {
    if (b.volume === null) return null;
    return Math.round((b.volume / volumeScale.divisor) * 100) / 100;
  });

  const maSeriesOption = maSeries.map((s) => ({
    name: `MA${s.window}`,
    type: 'line' as const,
    data: s.values,
    smooth: false,
    symbol: 'none',
    connectNulls: false,
    lineStyle: { width: 1.2, color: maColor(s.window) },
    itemStyle: { color: maColor(s.window) },
    z: 3,
  }));

  const volumeSeries = {
    name: '成交量',
    type: 'bar' as const,
    xAxisIndex: 1,
    yAxisIndex: 2,
    data: volumeData,
    itemStyle: {
      color: (p: { dataIndex: number }) => {
        const bar = bars[p.dataIndex];
        if (!bar) return '#8b949e';
        return bar.close >= bar.open ? '#f85149' : '#2ea043';
      },
    },
    barMaxWidth: 12,
  };

  const safeName = escapeHtml(name || '');
  const periodText = klinePeriodLabel(period);
  // 默认视窗：日K 最近 120 根；分钟周期统一最近 50 根；数据不足则全量展示
  const zoomStart = resolveKlineZoomStart(period, bars.length);

  // 图例：series 名保持 `MA7` 这类纯窗口名（图例点击开关要按名字匹配 series），
  // 数值通过 formatter 追加，每条图例文字用它自己的均线色。
  const maNameToSeries = new Map(maSeries.map((s) => [`MA${s.window}`, s]));

  return {
    animation: false,
    backgroundColor: 'transparent',
    legend: {
      top: 4,
      left: 56,
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 10,
      textStyle: { color: '#8b949e', fontSize: 10 },
      data: maSeries.map((s) => ({
        name: `MA${s.window}`,
        textStyle: { color: maColor(s.window) },
      })),
      formatter: (label: string) => {
        const series = maNameToSeries.get(label);
        return series ? maLegendLabel(series, label) : label;
      },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      backgroundColor: 'rgba(13,17,23,0.94)',
      borderColor: 'rgba(139,148,158,0.35)',
      textStyle: { color: '#e6edf3', fontSize: 11 },
      formatter: (raw: unknown) => {
        const items = Array.isArray(raw) ? raw : [raw];
        const first = items[0] as { dataIndex?: number } | undefined;
        const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
        const bar = bars[idx];
        if (!bar) return '';
        const up = bar.close >= bar.open;
        const tone = up ? '#f85149' : '#2ea043';
        const amount =
          bar.amount !== null && Number.isFinite(bar.amount)
            ? `<div>成交额: ${formatAxisNumber(bar.amount / 1e8, '亿')}</div>`
            : '';
        const volume =
          bar.volume !== null && Number.isFinite(bar.volume)
            ? `<div>成交量: ${formatAxisNumber(bar.volume / volumeScale.divisor, volumeScale.unit)}</div>`
            : '';
        // 收盘价后面附涨跌幅：K 线口径为「相对前一根 K 线收盘价」，首根无前收则不显示
        // （不能用当日昨收兜底——日K 序列跨数百个交易日，首根的前收是另一个交易日）
        let closePctSuffix = '';
        const prevBar = idx > 0 ? bars[idx - 1] : undefined;
        if (prevBar && Number.isFinite(prevBar.close) && prevBar.close > 0) {
          const pct = ((bar.close - prevBar.close) / prevBar.close) * 100;
          const pctTone = getSignedToneColor(pct);
          closePctSuffix = ` <span style="color:${pctTone};font-weight:600;">${formatSignedPct(pct, 2)}</span>`;
        }
        return (
          `<div style="font-weight:600;margin-bottom:4px">${safeName} · ${periodText}</div>` +
          `<div style="color:#8b949e">${escapeHtml(bar.time)}</div>` +
          `<div style="color:${tone}">开 ${formatPrice(bar.open)}　高 ${formatPrice(bar.high)}</div>` +
          `<div style="color:${tone}">低 ${formatPrice(bar.low)}　收 ${formatPrice(bar.close)}${closePctSuffix}</div>` +
          volume +
          amount +
          maTooltipLines(maSeries, idx)
        );
      },
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: [
      { left: 62, right: 58, top: 34, height: '56%' },
      { left: 62, right: 58, top: '76%', bottom: 44 },
    ],
    xAxis: [
      {
        type: 'category',
        data: categories,
        gridIndex: 0,
        boundaryGap: true,
        axisLine: { lineStyle: { color: 'rgba(139,148,158,0.35)' } },
        axisLabel: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
      },
      {
        type: 'category',
        data: categories,
        gridIndex: 1,
        boundaryGap: true,
        axisLine: { lineStyle: { color: 'rgba(139,148,158,0.35)' } },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          hideOverlap: true,
          formatter: (val: string) => {
            if (period === 'day') return val.slice(2);
            return val.slice(5);
          },
        },
        axisTick: { show: false },
        splitLine: { show: false },
      },
    ],
    yAxis: [
      {
        scale: true,
        gridIndex: 0,
        position: 'left',
        axisLine: { show: false },
        axisLabel: { color: '#8b949e', fontSize: 10, formatter: (v: number) => formatPrice(v) },
        splitLine: { lineStyle: { color: 'rgba(139,148,158,0.12)' } },
      },
      {
        scale: true,
        gridIndex: 0,
        position: 'right',
        axisLine: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
      },
      {
        scale: true,
        gridIndex: 1,
        position: 'left',
        axisLine: { show: false },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          formatter: (v: number) => formatAxisNumber(v, volumeScale.unit),
        },
        splitLine: { show: false },
      },
    ],
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: [0, 1],
        start: zoomStart,
        end: 100,
        minValueSpan: 10,
      },
      {
        type: 'slider',
        xAxisIndex: [0, 1],
        bottom: 6,
        height: 16,
        start: zoomStart,
        end: 100,
        borderColor: 'rgba(139,148,158,0.25)',
        fillerColor: 'rgba(88,166,255,0.12)',
        handleStyle: { color: '#58a6ff' },
        textStyle: { color: '#8b949e', fontSize: 10 },
      },
    ],
    series: [
      {
        name: 'K线',
        type: 'candlestick',
        data: candleData,
        itemStyle: {
          color: '#f85149',
          color0: '#2ea043',
          borderColor: '#f85149',
          borderColor0: '#2ea043',
        },
        z: 2,
      },
      ...maSeriesOption,
      volumeSeries,
    ],
  } as EChartsCoreOption;
}

export interface MaReferenceLine {
  window: number;
  value: number;
}

/**
 * 构建实时分时价格图（同花顺风格）：
 * - 价格曲线沿用主看板的 241 槽折叠时间轴（午休折叠、缺失留 null）
 * - 均价线（VWAP = 累计成交额 / 累计成交量）以黄色曲线叠加
 * - 同花顺乖离线：红线=均价/0.98848（红、粗 2），绿线=均价*0.98848（绿、粗 2）；
 *   CROSS(红线,最新) 画向下卖出箭头，CROSS(最新,绿线) 画向上买入箭头
 * - 上下限：个股按板块上限 ±10% / ±20% / ±30%（含主板 ST 5%），实际波动较小时以 5% 一档自动收缩
 *   （≤5% 展示 ±5%，>5% 且 ≤10% 展示 ±10%，以此类推至板块上限）；昨收为 0 轴；
 *   指数没有涨跌限制，不启用固定涨跌幅区间，沿用原自适应 scale
 * - 实时分时的日线均线不再画成水平线，改为在图表上方用文字展示（由 IntradayView 渲染）
 */
export function buildIntradayLineOption(params: {
  xLabels: readonly string[];
  priceSeries: ReadonlyArray<number | null>;
  priceSeriesName: string;
  preClose: number | null;
  name: string;
  lunchSlot: number;
  finalSlot: number;
  /** 分时均价线（VWAP）241 槽，可省略 */
  averageSeries?: ReadonlyArray<number | null>;
  /** 涨跌停幅度（%）：个股按板块传入；指数/聚合口径传 null，保持原自适应 scale（不固定涨跌区间） */
  priceLimitPct?: number | null;
}): EChartsCoreOption {
  const { xLabels, priceSeries, priceSeriesName, preClose, name, averageSeries } = params;
  const safeName = escapeHtml(name || '');
  const validPreClose = preClose !== null && Number.isFinite(preClose) && preClose > 0;

  const bounds = resolveIntradayAxisBounds({
    preClose,
    priceLimitPct: params.priceLimitPct ?? null,
    priceSeries,
    averageSeries,
  });
  const hasAverage =
    averageSeries?.some((v) => v !== null && Number.isFinite(v) && v > 0) ?? false;
  const band = hasAverage && averageSeries ? buildIntradayBandSeries(averageSeries) : null;
  const bandSignals = band
    ? buildIntradayBandSignals({
        priceSeries,
        upperSeries: band.upper,
        lowerSeries: band.lower,
      })
    : [];

  const validPrices = priceSeries.filter(
    (v): v is number => v !== null && Number.isFinite(v) && v > 0
  );
  const hasPrice = validPrices.length > 0;

  const toneToken = (value: number): string => {
    if (value > 1e-9) return 'up';
    if (value < -1e-9) return 'down';
    return 'flat';
  };
  const axisRich = {
    up: { color: '#ff7b72' },
    down: { color: '#56d364' },
    flat: { color: '#8b949e' },
  };

  const markLineData: Array<Record<string, unknown>> = [];
  if (validPreClose && preClose !== null) {
    markLineData.push({
      yAxis: preClose,
      name: '昨收',
      lineStyle: { color: '#8b949e', type: 'dotted', width: 1 },
      label: {
        formatter: `昨收 ${formatPrice(preClose)}`,
        position: 'insideStartTop',
        color: '#8b949e',
        fontSize: 10,
      },
    });
  }

  const priceLineSeries: Record<string, unknown> = {
    name: priceSeriesName,
    type: 'line',
    data: [...priceSeries],
    smooth: false,
    symbol: 'none',
    connectNulls: false,
    lineStyle: { width: 1.4, color: '#58a6ff' },
    itemStyle: { color: '#58a6ff' },
    areaStyle: hasPrice ? { color: 'rgba(88,166,255,0.08)' } : undefined,
    markLine:
      markLineData.length > 0 ? { symbol: 'none', silent: true, data: markLineData } : undefined,
  };
  const seriesList: Array<Record<string, unknown>> = [priceLineSeries];
  if (hasAverage && averageSeries) {
    seriesList.push({
      name: '均价',
      type: 'line',
      data: [...averageSeries],
      smooth: false,
      symbol: 'none',
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 1.1, color: INTRADAY_AVERAGE_COLOR },
      itemStyle: { color: INTRADAY_AVERAGE_COLOR },
      z: 3,
    });
  }
  if (band) {
    seriesList.push({
      name: '红线',
      type: 'line',
      data: [...band.upper],
      smooth: false,
      symbol: 'none',
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 2, color: INTRADAY_UPPER_BAND_COLOR },
      itemStyle: { color: INTRADAY_UPPER_BAND_COLOR },
      z: 4,
    });
    seriesList.push({
      name: '绿线',
      type: 'line',
      data: [...band.lower],
      smooth: false,
      symbol: 'none',
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 2, color: INTRADAY_LOWER_BAND_COLOR },
      itemStyle: { color: INTRADAY_LOWER_BAND_COLOR },
      z: 4,
    });
  }
  if (bandSignals.length > 0) {
    const buySignals = bandSignals.filter((signal) => signal.kind === 'buy');
    const sellSignals = bandSignals.filter((signal) => signal.kind === 'sell');
    if (buySignals.length > 0) {
      seriesList.push({
        name: '买入信号',
        type: 'scatter',
        silent: true,
        symbol: 'arrow',
        symbolRotate: 0,
        symbolSize: 11,
        itemStyle: { color: INTRADAY_BUY_ARROW_COLOR },
        z: 6,
        data: buySignals.map((signal) => ({
          value: [xLabels[signal.index] ?? signal.index, signal.value],
        })),
      });
    }
    if (sellSignals.length > 0) {
      seriesList.push({
        name: '卖出信号',
        type: 'scatter',
        silent: true,
        symbol: 'arrow',
        symbolRotate: 180,
        symbolSize: 11,
        itemStyle: { color: INTRADAY_SELL_ARROW_COLOR },
        z: 6,
        data: sellSignals.map((signal) => ({
          value: [xLabels[signal.index] ?? signal.index, signal.value],
        })),
      });
    }
  }

  return {
    animation: false,
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      backgroundColor: 'rgba(13,17,23,0.94)',
      borderColor: 'rgba(139,148,158,0.35)',
      textStyle: { color: '#e6edf3', fontSize: 11 },
      formatter: (raw: unknown) => {
        const items = Array.isArray(raw) ? raw : [raw];
        const first = items[0] as { dataIndex?: number; value?: unknown } | undefined;
        const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
        const price = idx >= 0 ? priceSeries[idx] : null;
        const average = idx >= 0 && averageSeries ? averageSeries[idx] : null;
        const label = idx >= 0 ? (xLabels[idx] ?? '') : '';
        const priceText =
          price !== null && Number.isFinite(price) ? formatPrice(price) : '—';
        // 分时价后面附当日涨跌幅（相对昨收），昨收缺失时不臆造涨跌幅
        let pctSuffix = '';
        if (
          price !== null &&
          Number.isFinite(price) &&
          validPreClose &&
          preClose !== null
        ) {
          const pct = ((price - preClose) / preClose) * 100;
          const color = getSignedToneColor(pct);
          pctSuffix = ` <span style="color:${color};font-weight:700;">${formatSignedPct(pct, 2)}</span>`;
        }
        let averageLine = '';
        if (average !== null && average !== undefined && Number.isFinite(average)) {
          let averagePctSuffix = '';
          if (validPreClose && preClose !== null) {
            const avgPct = ((average - preClose) / preClose) * 100;
            averagePctSuffix = ` <span style="color:${getSignedToneColor(avgPct)};font-weight:700;">${formatSignedPct(avgPct, 2)}</span>`;
          }
          averageLine = `<div style="color:${INTRADAY_AVERAGE_COLOR}">均价: ${formatPrice(average)}${averagePctSuffix}</div>`;
        }
        let bandLines = '';
        if (band && idx >= 0) {
          const upper = band.upper[idx];
          const lower = band.lower[idx];
          if (upper !== null && upper !== undefined && Number.isFinite(upper)) {
            bandLines += `<div style="color:${INTRADAY_UPPER_BAND_COLOR}">红线: ${formatPrice(upper)}</div>`;
          }
          if (lower !== null && lower !== undefined && Number.isFinite(lower)) {
            bandLines += `<div style="color:${INTRADAY_LOWER_BAND_COLOR}">绿线: ${formatPrice(lower)}</div>`;
          }
        }
        return (
          `<div style="font-weight:600;margin-bottom:4px">${safeName} · 实时分时</div>` +
          `<div style="color:#8b949e">${escapeHtml(label)}</div>` +
          `<div>${escapeHtml(priceSeriesName)}: ${priceText}${pctSuffix}</div>` +
          averageLine +
          bandLines
        );
      },
    },
    grid: [{ left: 66, right: 66, top: 30, bottom: 48 }],
    xAxis: [
      {
        type: 'category',
        data: [...xLabels],
        boundaryGap: false,
        axisLine: { lineStyle: { color: 'rgba(139,148,158,0.35)' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          interval: 30,
          formatter: (val: string, idx: number) => {
            if (idx === params.lunchSlot) return '11:30/13:00';
            if (idx === params.finalSlot) return '15:00';
            return val;
          },
        },
        splitLine: { show: false },
      },
    ],
    yAxis: [
      {
        // 个股按板块固定 ±10/20/30，0 轴即昨收，固定 4 等分保证中心刻度落在昨收；指数无固定区间时保持 scale 自适应
        min: bounds ? bounds.priceMin : undefined,
        max: bounds ? bounds.priceMax : undefined,
        interval: bounds ? (bounds.priceMax - bounds.priceMin) / 4 : undefined,
        scale: bounds ? false : true,
        position: 'left',
        axisLine: { show: false },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          rich: axisRich,
          formatter: (v: number) => {
            const text = formatPrice(v);
            if (!bounds) return text;
            const pct = validPreClose && preClose !== null ? ((v - preClose) / preClose) * 100 : 0;
            return `{${toneToken(pct)}|${text}}`;
          },
        },
        splitLine: { lineStyle: { color: 'rgba(139,148,158,0.12)' } },
      },
      {
        min: bounds ? bounds.pctMin : undefined,
        max: bounds ? bounds.pctMax : undefined,
        interval: bounds ? (bounds.pctMax - bounds.pctMin) / 4 : undefined,
        scale: bounds ? false : true,
        position: 'right',
        axisLine: { show: false },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          rich: axisRich,
          formatter: (v: number) => {
            if (bounds) {
              const text = `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
              return `{${toneToken(v)}|${text}}`;
            }
            if (!validPreClose || preClose === null) {
              return formatPrice(v);
            }
            const pct = ((v - preClose) / preClose) * 100;
            return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
          },
        },
        splitLine: { show: false },
      },
    ],
    series: seriesList,
  } as EChartsCoreOption;
}
