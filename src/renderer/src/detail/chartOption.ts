import type { EChartsCoreOption } from 'echarts/core';
import {
  CHART_SLOT_COUNT,
  LUNCH_DIVIDER_SLOT,
  type ChartAlertMarker,
  type ChartPluginMarker,
  type EnergyChartDataset,
} from '../../../shared/chartData';
import type { PluginLineStyle, PluginMarkerShape } from '../../../shared/pluginTypes';
import { isExchangeFundSymbol } from '../../../shared/constants';
import {
  formatBaselineCopy,
  formatSignedPct,
  formatTurnover,
  formatVolumePriceQuadrant,
  getSignedToneColor,
} from '../utils/format';

export interface AxisUnitScale {
  divisor: number;
  unit: '亿' | '万' | '元';
}

/** 对 Tooltip 内插文本做 HTML 转义，防止上游标的名称中的特殊字符破坏浮层 DOM */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 根据指定序列的最大值独立选择金额轴单位（亿 / 万 / 元），避免累计轴与 1 分钟增量轴量级错配 */
export function pickTurnoverAxisUnit(
  ...seriesList: ReadonlyArray<ReadonlyArray<number | null>>
): AxisUnitScale {
  let maxVal = 0;
  for (const series of seriesList) {
    for (const v of series) {
      if (v !== null && Number.isFinite(v) && v > maxVal) {
        maxVal = v;
      }
    }
  }
  if (maxVal >= 1e8) return { divisor: 1e8, unit: '亿' };
  if (maxVal >= 1e4) return { divisor: 1e4, unit: '万' };
  return { divisor: 1, unit: '元' };
}

export function formatAxisNumber(val: number, unit: string): string {
  if (unit === '亿' && Math.abs(val) >= 10000) {
    return `${(val / 10000).toFixed(1)}万亿`;
  }
  if (Math.abs(val) >= 100) return `${Math.round(val)}${unit}`;
  return `${val.toFixed(1)}${unit}`;
}

/**
 * 从 ECharts tooltip 参数安全解析时间轴槽位索引（0..240）：
 * - 当用户隐藏折线/柱状图仅保留稀疏异动散点时，scatter 的 dataIndex 为散点序号而非时间槽位，
 *   优先从 axisValueIndex / 散点 meta.slotIndex / 二维坐标 [slotIndex, y] / axisValue 解析真实槽位。
 */
export function resolveTooltipSlotIndex(
  rawParams: unknown,
  xLabels: readonly string[]
): number | null {
  const list = Array.isArray(rawParams) ? rawParams : rawParams ? [rawParams] : [];
  if (list.length === 0) return null;

  const normalizeSlot = (v: unknown): number | null => {
    if (typeof v !== 'number' || !Number.isInteger(v)) return null;
    return v >= 0 && v < xLabels.length ? v : null;
  };

  for (const rawItem of list) {
    const item = rawItem as {
      seriesType?: string;
      axisValueIndex?: number;
      axisValue?: string | number;
      dataIndex?: number;
      value?: unknown;
      data?: { value?: unknown; meta?: { slotIndex?: number } };
    };

    const fromAxisIdx = normalizeSlot(item.axisValueIndex);
    if (fromAxisIdx !== null) return fromAxisIdx;

    const fromMeta = normalizeSlot(item.data?.meta?.slotIndex);
    if (fromMeta !== null) return fromMeta;

    const tuple = Array.isArray(item.value)
      ? item.value
      : Array.isArray(item.data?.value)
        ? item.data.value
        : null;
    if (tuple && tuple.length > 0) {
      const fromTuple = normalizeSlot(tuple[0]);
      if (fromTuple !== null) return fromTuple;
    }

    if (typeof item.axisValue === 'string') {
      const matched = xLabels.indexOf(item.axisValue);
      if (matched >= 0) return matched;
    } else {
      const fromAxisNum = normalizeSlot(item.axisValue);
      if (fromAxisNum !== null) return fromAxisNum;
    }

    if (item.seriesType !== 'scatter') {
      const fromDataIdx = normalizeSlot(item.dataIndex);
      if (fromDataIdx !== null) return fromDataIdx;
    }
  }

  return null;
}

/**
 * 构建上下联动 ECharts 配置：
 * - 单 ECharts 实例双 Grid，axisPointer 严格同步联动，左右留白恒定对齐（防止无价格曲线时裁切下表右轴）
 * - 上图累计成交额与下图 1 分钟增量各自独立选择金额单位（亿 / 万 / 元），杜绝中小盘个股下表刻度全显示 0.0亿
 * - 复用实例增量 setOption，3 秒高频刷新无闪烁、无内存泄漏
 */
export function buildEnergyChartOption(dataset: EnergyChartDataset): EChartsCoreOption {
  const cumScale = pickTurnoverAxisUnit(dataset.todayCum, dataset.prevCum);
  const barScale = pickTurnoverAxisUnit(dataset.todayBar, dataset.prevBar);

  const scaleCum = (v: number | null): number | null => (v === null ? null : v / cumScale.divisor);
  const scaleBar = (v: number | null): number | null => (v === null ? null : v / barScale.divisor);

  const todayCumScaled = dataset.todayCum.map(scaleCum);
  const prevCumScaled = dataset.prevCum.map(scaleCum);
  const todayBarScaled = dataset.todayBar.map(scaleBar);
  const prevBarScaled = dataset.prevBar.map(scaleBar);

  // 为放量淡红 / 缩量淡绿区间填充构造相邻点段：[slot0, today0, prev0, slot1, today1, prev1]
  const diffSegments: Array<[number, number, number, number, number, number]> = [];
  for (let i = 1; i < todayCumScaled.length - 1; i++) {
    const t0 = todayCumScaled[i];
    const p0 = prevCumScaled[i];
    const t1 = todayCumScaled[i + 1];
    const p1 = prevCumScaled[i + 1];
    if (t0 !== null && p0 !== null && t1 !== null && p1 !== null) {
      diffSegments.push([i, t0, p0, i + 1, t1, p1]);
    }
  }

  const baselineCopy = formatBaselineCopy(dataset.baselineMeta);
  // 09:25 集合竞价锚点标记（今/对比基线同在 x=0 且高度接近，仅给今竞价画偏移文字标签防止重叠，Tooltip 展示完整竞价）
  const auctionTodayScaled = scaleCum(dataset.todayAuctionTurnover);
  const auctionPrevScaled = scaleCum(dataset.prevAuctionTurnover);
  const auctionMarkData: Array<{
    name: string;
    coord: [number, number];
    itemStyle: { color: string };
    label?: { show: boolean; position?: string; offset?: [number, number] };
  }> = [];
  if (auctionTodayScaled !== null) {
    auctionMarkData.push({
      name: '09:25竞价',
      coord: [0, auctionTodayScaled],
      itemStyle: { color: '#f85149' },
      label: { show: true, position: 'top', offset: [24, -4] },
    });
  }
  if (auctionPrevScaled !== null) {
    auctionMarkData.push({
      name: baselineCopy.isMultiDay ? '均值竞价' : '昨竞价',
      coord: [0, auctionPrevScaled],
      itemStyle: { color: '#8b949e' },
      label: { show: false },
    });
  }

  // 异动告警散点（急放红 / 急缩绿，落在滚动边际量比趋势线上）
  const surgeScatter: Array<{ value: [number, number]; meta: ChartAlertMarker }> = [];
  const shrinkScatter: Array<{ value: [number, number]; meta: ChartAlertMarker }> = [];
  for (const m of dataset.alertMarkers) {
    const point = { value: [m.slotIndex, m.marginalDevPct] as [number, number], meta: m };
    if (m.direction === 'SURGE') {
      surgeScatter.push(point);
    } else {
      shrinkScatter.push(point);
    }
  }

  const hasPrice = dataset.priceSeries.some((p) => p !== null);
  const marginalLegendName = `滚动${dataset.slopeWindow}m量比`;
  const safeName = escapeHtml(dataset.name);
  const safePriceName = escapeHtml(dataset.priceSeriesName);

  // 过滤可在当前图上渲染的插件折线（MARKET_TOTAL 等无价格轴数据时安全跳过 price 轴折线）
  const activePluginLines = (dataset.pluginLines ?? []).filter(
    (line) => line.axis === 'marginal' || hasPrice
  );
  const activePluginPriceLines = (dataset.pluginPriceLines ?? []).filter(
    (line) => line.axis === 'marginal' || hasPrice
  );
  const activePluginMarkers = (dataset.pluginMarkers ?? []).filter(
    (marker) => marker.axis === 'marginal' || hasPrice
  );

  const mapLineStyle = (style: PluginLineStyle): 'solid' | 'dashed' | 'dotted' => style;
  const mapMarkerSymbol = (
    shape: PluginMarkerShape
  ): { symbol: string; symbolRotate?: number } => {
    switch (shape) {
      case 'triangleUp':
        return { symbol: 'triangle', symbolRotate: 0 };
      case 'triangleDown':
        return { symbol: 'triangle', symbolRotate: 180 };
      case 'diamond':
        return { symbol: 'diamond' };
      default:
        return { symbol: 'circle' };
    }
  };

  const pricePluginMarkers: Array<{
    value: [number, number];
    symbol: string;
    symbolRotate?: number;
    itemStyle: { color: string; borderColor: string; borderWidth: number };
    label: {
      show: boolean;
      formatter: () => string;
      position: string;
      color: string;
      fontSize: number;
      fontWeight: number;
    };
    meta: ChartPluginMarker;
  }> = [];
  const marginalPluginMarkers: typeof pricePluginMarkers = [];

  for (const marker of activePluginMarkers) {
    const resolvedVal =
      marker.value !== null
        ? marker.value
        : marker.axis === 'marginal'
          ? dataset.marginalDevSeries[marker.slotIndex]
          : dataset.priceSeries[marker.slotIndex];
    if (resolvedVal === null || resolvedVal === undefined || !Number.isFinite(resolvedVal)) {
      continue;
    }
    const symInfo = mapMarkerSymbol(marker.shape);
    const labelText = marker.label;
    const point = {
      value: [marker.slotIndex, resolvedVal] as [number, number],
      symbol: symInfo.symbol,
      ...(symInfo.symbolRotate !== undefined ? { symbolRotate: symInfo.symbolRotate } : {}),
      itemStyle: { color: marker.color, borderColor: '#ffffff', borderWidth: 1 },
      label: {
        show: true,
        formatter: () => labelText,
        position: marker.shape === 'triangleDown' ? 'bottom' : 'top',
        color: marker.color,
        fontSize: 10,
        fontWeight: 600,
      },
      meta: marker,
    };
    if (marker.axis === 'marginal') {
      marginalPluginMarkers.push(point);
    } else {
      pricePluginMarkers.push(point);
    }
  }

  const priceAxisPluginMarkLines = activePluginPriceLines
    .filter((pl) => pl.axis === 'price')
    .map((pl) => {
      const labelText = pl.label;
      return {
        yAxis: pl.value,
        name: pl.label,
        lineStyle: { color: pl.color, type: mapLineStyle(pl.style), width: 1 },
        label: {
          show: true,
          position: 'insideEndTop' as const,
          formatter: () => labelText,
          color: pl.color,
          fontSize: 10,
        },
      };
    });

  const marginalAxisPluginMarkLines = activePluginPriceLines
    .filter((pl) => pl.axis === 'marginal')
    .map((pl) => {
      const labelText = pl.label;
      return {
        yAxis: pl.value,
        name: pl.label,
        lineStyle: { color: pl.color, type: mapLineStyle(pl.style), width: 1 },
        label: {
          show: true,
          position: 'insideEndTop' as const,
          formatter: () => labelText,
          color: pl.color,
          fontSize: 10,
        },
      };
    });

  // 关键 X 轴刻度：均匀 5 节点（09:30、10:30、11:30/13:00、14:00、15:00），避免 09:25 与 09:30 紧邻重叠
  const keyTickIndices = new Set([1, 61, LUNCH_DIVIDER_SLOT, 181, 240]);

  return {
    animation: false,
    backgroundColor: 'transparent',
    legend: {
      top: 0,
      left: 8,
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 12,
      textStyle: { color: '#8b949e', fontSize: 11 },
      data: [
        '今日累计',
        baselineCopy.chartCumLegend,
        ...(hasPrice ? [dataset.priceSeriesName] : []),
        '今日1m增量',
        baselineCopy.chartBarLegend,
        marginalLegendName,
      ],
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'cross',
        lineStyle: { color: 'rgba(139, 148, 158, 0.5)', width: 1, type: 'dashed' },
        crossStyle: { color: 'rgba(139, 148, 158, 0.45)' },
        label: { backgroundColor: '#1f2937', color: '#e6edf3', fontSize: 10 },
      },
      backgroundColor: 'rgba(13, 17, 23, 0.96)',
      borderColor: 'rgba(139, 148, 158, 0.35)',
      textStyle: { color: '#e6edf3', fontSize: 11 },
      formatter: (rawParams: unknown) => {
        const slotIndex = resolveTooltipSlotIndex(rawParams, dataset.xLabels);
        if (slotIndex === null) return '';
        const timeLabel =
          slotIndex === 0
            ? '09:25（集合竞价锚点）'
            : slotIndex === LUNCH_DIVIDER_SLOT
              ? '13:00（午休折叠衔接）'
              : slotIndex === CHART_SLOT_COUNT - 1
                ? '15:00'
                : escapeHtml(dataset.xLabels[slotIndex] ?? '');

        const tCum = dataset.todayCum[slotIndex];
        const pCum = dataset.prevCum[slotIndex];
        const diff = tCum !== null && pCum !== null ? tCum - pCum : null;
        const pct = tCum !== null && pCum !== null && pCum > 0 ? ((tCum - pCum) / pCum) * 100 : null;
        const priceVal = dataset.priceSeries[slotIndex];
        const tBar = dataset.todayBar[slotIndex];
        const pBar = dataset.prevBar[slotIndex];
        const marginalDevVal = dataset.marginalDevSeries[slotIndex];
        const slopeVal = dataset.slopeSeries[slotIndex];
        const quadrantVal = slotIndex > 0 ? (dataset.quadrantSeries?.[slotIndex] ?? null) : null;

        const lines: string[] = [
          `<div style="font-weight:600;margin-bottom:4px;">${safeName} · ${timeLabel}</div>`,
        ];
        lines.push(`<div>今日累计：<b>${formatTurnover(tCum)}</b></div>`);
        lines.push(`<div>${baselineCopy.tooltipBaselineLabel}：${formatTurnover(pCum)}</div>`);
        if (diff !== null && pct !== null) {
          const color = getSignedToneColor(pct);
          const sign = diff > 0 ? '+' : diff < 0 ? '-' : '';
          lines.push(
            `<div>累计同比：<span style="color:${color};font-weight:600;">${formatSignedPct(pct, 1)} (${sign}${formatTurnover(Math.abs(diff))})</span></div>`
          );
        }
        if (priceVal !== null) {
          const priceDigits = isExchangeFundSymbol(dataset.symbol) ? 3 : 2;
          lines.push(`<div>${safePriceName}：<b>${priceVal.toFixed(priceDigits)}</b></div>`);
        }
        if (quadrantVal !== null) {
          const qMeta = formatVolumePriceQuadrant(quadrantVal);
          lines.push(
            `<div style="margin-top:2px;">量价状态：<span style="display:inline-block;padding:0 5px;border-radius:999px;font-size:10px;font-weight:600;line-height:1.5;background:${qMeta.bgColor};color:${qMeta.textColor};border:1px solid ${qMeta.borderColor};">${qMeta.label}</span></div>`
          );
        }
        if (slotIndex > 0) {
          lines.push(
            `<div style="margin-top:3px;border-top:1px solid rgba(139,148,158,0.2);padding-top:3px;">1m 增量：今 ${formatTurnover(tBar)} / ${baselineCopy.tooltipBarShortLabel} ${formatTurnover(pBar)}</div>`
          );
          if (marginalDevVal !== null) {
            const mc = getSignedToneColor(marginalDevVal);
            const mult = 1 + marginalDevVal / 100;
            lines.push(
              `<div>滚动 ${dataset.slopeWindow}m 边际量比：<span style="color:${mc};font-weight:600;">${formatSignedPct(marginalDevVal, 1)} (${mult.toFixed(2)}x)</span></div>`
            );
          }
          if (slopeVal !== null) {
            const sc = getSignedToneColor(slopeVal);
            lines.push(
              `<div>边际趋势斜率：<span style="color:${sc};font-weight:600;">${formatSignedPct(slopeVal, 2)}/分</span></div>`
            );
          }
        }
        const markersHere = dataset.alertMarkers.filter((m) => m.slotIndex === slotIndex);
        for (const m of markersHere) {
          const mc = m.direction === 'SURGE' ? '#ff7b72' : '#56d364';
          const tag = m.isReplay ? '[回放] ' : m.isSimulated ? '[模拟测试] ' : '';
          lines.push(
            `<div style="color:${mc};margin-top:3px;">● ${tag}${m.direction === 'SURGE' ? '快速放量' : '快速缩量'} (${m.windowMultiple.toFixed(2)}x)</div>`
          );
        }
        // 插件叠加折线与点位标注（强制标注 [插件名] 并全量 escapeHtml 防 XSS）
        const priceDigits = isExchangeFundSymbol(dataset.symbol) ? 3 : 2;
        for (const pline of activePluginLines) {
          const v = pline.data[slotIndex];
          if (v === null || v === undefined || !Number.isFinite(v)) continue;
          const formatted =
            pline.axis === 'marginal' ? formatSignedPct(v, 1) : v.toFixed(priceDigits);
          lines.push(
            `<div style="margin-top:2px;"><span style="color:${pline.color};">━</span> [${escapeHtml(pline.pluginName)}] ${escapeHtml(pline.name)}：<b>${formatted}</b></div>`
          );
        }
        const pluginMarkersHere = activePluginMarkers.filter((m) => m.slotIndex === slotIndex);
        for (const pm of pluginMarkersHere) {
          const detailSuffix = pm.detail ? ` · ${escapeHtml(pm.detail)}` : '';
          lines.push(
            `<div style="color:${pm.color};margin-top:3px;">◆ [${escapeHtml(pm.pluginName)}] ${escapeHtml(pm.label)}${detailSuffix}</div>`
          );
        }
        return lines.join('');
      },
    },
    axisPointer: {
      link: [{ xAxisIndex: 'all' }],
    },
    // 下表右轴（量比 %）始终渲染，两侧 Grid 统一固定 right: 66 确保刻度不裁剪且上下垂直对齐
    grid: [
      { left: 68, right: 66, top: 44, height: '41%' },
      { left: 68, right: 66, top: '68%', bottom: 24 },
    ],
    xAxis: [
      {
        type: 'category',
        gridIndex: 0,
        data: dataset.xLabels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: 'rgba(139, 148, 158, 0.28)' } },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
      },
      {
        type: 'category',
        gridIndex: 1,
        data: dataset.xLabels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: 'rgba(139, 148, 158, 0.28)' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          margin: 8,
          interval: 0,
          alignMinLabel: 'left',
          alignMaxLabel: 'right',
          formatter: (val: string, idx: number) => {
            if (!keyTickIndices.has(idx)) return '';
            if (idx === LUNCH_DIVIDER_SLOT) return '11:30/13:00';
            if (idx === 240) return '15:00';
            return val;
          },
        },
        splitLine: { show: false },
      },
    ],
    yAxis: [
      {
        type: 'value',
        gridIndex: 0,
        name: `累计(${cumScale.unit})`,
        nameGap: 10,
        nameTextStyle: { color: '#6e7681', fontSize: 10, align: 'right', padding: [0, 4, 0, 0] },
        splitNumber: 3,
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          margin: 8,
          formatter: (val: number) => formatAxisNumber(val, cumScale.unit),
        },
        splitLine: { lineStyle: { color: 'rgba(139, 148, 158, 0.12)' } },
      },
      {
        type: 'value',
        gridIndex: 0,
        show: hasPrice,
        name: dataset.priceSeriesName,
        nameGap: 10,
        nameTextStyle: { color: '#79c0ff', fontSize: 10, align: 'left', padding: [0, 0, 0, 4] },
        scale: true,
        splitNumber: 3,
        axisLabel: {
          color: '#79c0ff',
          fontSize: 10,
          margin: 8,
          formatter: (val: number) =>
            val.toFixed(isExchangeFundSymbol(dataset.symbol) ? 3 : val >= 1000 ? 0 : 2),
        },
        splitLine: { show: false },
      },
      {
        type: 'value',
        gridIndex: 1,
        name: `增量(${barScale.unit})`,
        nameGap: 10,
        nameTextStyle: { color: '#6e7681', fontSize: 10, align: 'right', padding: [0, 4, 0, 0] },
        splitNumber: 2,
        axisLabel: {
          color: '#8b949e',
          fontSize: 10,
          margin: 8,
          formatter: (val: number) => formatAxisNumber(val, barScale.unit),
        },
        splitLine: { lineStyle: { color: 'rgba(139, 148, 158, 0.12)' } },
      },
      {
        type: 'value',
        gridIndex: 1,
        name: `${dataset.slopeWindow}m量比(%)`,
        nameGap: 10,
        nameTextStyle: { color: '#d2a8ff', fontSize: 10, align: 'left', padding: [0, 0, 0, 4] },
        splitNumber: 2,
        axisLabel: {
          color: '#d2a8ff',
          fontSize: 10,
          margin: 8,
          formatter: (val: number) => `${val > 0 ? '+' : ''}${Math.round(val)}%`,
        },
        splitLine: { show: false },
      },
    ],
    series: [
      // 放量淡红 / 缩量淡绿区间差值填充（精确处理今昨交叉）
      {
        name: '放缩差值区',
        type: 'custom',
        xAxisIndex: 0,
        yAxisIndex: 0,
        silent: true,
        z: 1,
        tooltip: { show: false },
        renderItem: (
          _params: unknown,
          api: {
            value: (idx: number) => number;
            coord: (val: [number, number]) => [number, number];
          }
        ) => {
          const x0 = api.value(0);
          const t0 = api.value(1);
          const p0 = api.value(2);
          const x1 = api.value(3);
          const t1 = api.value(4);
          const p1 = api.value(5);
          const d0 = t0 - p0;
          const d1 = t1 - p1;

          const fillExpand = 'rgba(248, 81, 73, 0.16)';
          const fillShrink = 'rgba(46, 160, 67, 0.16)';

          if ((d0 >= 0 && d1 >= 0) || (d0 <= 0 && d1 <= 0)) {
            return {
              type: 'polygon',
              shape: {
                points: [
                  api.coord([x0, t0]),
                  api.coord([x1, t1]),
                  api.coord([x1, p1]),
                  api.coord([x0, p0]),
                ],
              },
              style: { fill: d0 + d1 >= 0 ? fillExpand : fillShrink },
            };
          }

          // 两点间发生交叉，求精确交点拆分为两个三角形
          const alpha = Math.abs(d0) / (Math.abs(d0) + Math.abs(d1));
          const xMid = x0 + (x1 - x0) * alpha;
          const yMid = t0 + (t1 - t0) * alpha;
          const midPt = api.coord([xMid, yMid]);

          return {
            type: 'group',
            children: [
              {
                type: 'polygon',
                shape: {
                  points: [api.coord([x0, t0]), midPt, api.coord([x0, p0])],
                },
                style: { fill: d0 >= 0 ? fillExpand : fillShrink },
              },
              {
                type: 'polygon',
                shape: {
                  points: [midPt, api.coord([x1, t1]), api.coord([x1, p1])],
                },
                style: { fill: d1 >= 0 ? fillExpand : fillShrink },
              },
            ],
          };
        },
        data: diffSegments,
      },
      // 今日累计成交额实线
      {
        name: '今日累计',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        showSymbol: false,
        connectNulls: false,
        z: 3,
        lineStyle: { color: '#ff7b72', width: 2 },
        itemStyle: { color: '#ff7b72' },
        data: todayCumScaled,
        markPoint:
          auctionMarkData.length > 0
            ? {
                symbol: 'diamond',
                symbolSize: 8,
                label: {
                  show: true,
                  position: 'right',
                  fontSize: 9,
                  color: '#e6edf3',
                  formatter: (p: { name?: string }) => p.name ?? '',
                },
                data: auctionMarkData,
              }
            : undefined,
        markLine: {
          silent: true,
          symbol: ['none', 'none'],
          lineStyle: { color: 'rgba(139, 148, 158, 0.35)', type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ xAxis: LUNCH_DIVIDER_SLOT }],
        },
      },
      // 对比基线累计成交额虚线（默认昨日累计；均值模式为近 N 日均值累计）
      {
        name: baselineCopy.chartCumLegend,
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        showSymbol: false,
        connectNulls: false,
        z: 2,
        lineStyle: { color: '#8b949e', width: 1.5, type: 'dashed' },
        itemStyle: { color: '#8b949e' },
        data: prevCumScaled,
      },
      // 右轴叠加分时价 / 点位曲线
      ...(hasPrice
        ? [
            {
              name: dataset.priceSeriesName,
              type: 'line',
              xAxisIndex: 0,
              yAxisIndex: 1,
              showSymbol: false,
              connectNulls: false,
              z: 4,
              lineStyle: { color: '#58a6ff', width: 1.3 },
              itemStyle: { color: '#58a6ff' },
              data: dataset.priceSeries,
              ...(priceAxisPluginMarkLines.length > 0
                ? {
                    markLine: {
                      silent: true,
                      symbol: ['none', 'none'],
                      data: priceAxisPluginMarkLines,
                    },
                  }
                : {}),
            },
          ]
        : []),
      // 插件叠加折线（命名空间 id = plugin:<pluginId>:<lineId> 防撞名，绝不补零）
      ...activePluginLines.map((pline) => ({
        id: pline.seriesKey,
        name: `[${pline.pluginName}] ${pline.name}`,
        type: 'line' as const,
        xAxisIndex: pline.axis === 'marginal' ? 1 : 0,
        yAxisIndex: pline.axis === 'marginal' ? 3 : 1,
        showSymbol: false,
        connectNulls: false,
        z: 5,
        lineStyle: {
          color: pline.color,
          width: pline.width,
          type: mapLineStyle(pline.style),
        },
        itemStyle: { color: pline.color },
        data: pline.data,
      })),
      // 插件主图点位标注（仅在存在价格/点位轴数据时渲染）
      ...(hasPrice && pricePluginMarkers.length > 0
        ? [
            {
              id: 'plugin:__markers__:price',
              name: '插件价格标注',
              type: 'scatter' as const,
              xAxisIndex: 0,
              yAxisIndex: 1,
              symbolSize: 10,
              z: 7,
              data: pricePluginMarkers,
            },
          ]
        : []),
      // 下图：对比基线 1 分钟增量柱
      {
        name: baselineCopy.chartBarLegend,
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 2,
        barGap: '-100%',
        barMaxWidth: 4,
        z: 1,
        itemStyle: { color: 'rgba(139, 148, 158, 0.28)' },
        data: prevBarScaled,
      },
      // 下图：今日 1 分钟增量柱（高于昨同分钟用红，低于用绿；图例色固定红色保持红涨绿跌一致）
      {
        name: '今日1m增量',
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 2,
        barMaxWidth: 4,
        z: 2,
        itemStyle: { color: '#f85149' },
        data: todayBarScaled.map((val, idx) => {
          if (val === null) return null;
          const prevVal = prevBarScaled[idx];
          const isHigher = prevVal === null || val >= prevVal;
          return {
            value: val,
            itemStyle: {
              color: isHigher ? 'rgba(248, 81, 73, 0.72)' : 'rgba(46, 160, 67, 0.72)',
            },
          };
        }),
        markLine: {
          silent: true,
          symbol: ['none', 'none'],
          lineStyle: { color: 'rgba(139, 148, 158, 0.35)', type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ xAxis: LUNCH_DIVIDER_SLOT }],
        },
      },
      // 下图：滚动 W 分钟边际量比偏离主趋势线（0% 为昨日同期水平，早盘尾盘量纲一致）
      {
        name: marginalLegendName,
        type: 'line',
        xAxisIndex: 1,
        yAxisIndex: 3,
        showSymbol: false,
        connectNulls: false,
        z: 4,
        lineStyle: { color: '#d2a8ff', width: 1.6 },
        itemStyle: { color: '#d2a8ff' },
        data: dataset.marginalDevSeries,
        markLine: {
          silent: true,
          symbol: ['none', 'none'],
          lineStyle: { color: 'rgba(210, 168, 255, 0.3)', type: 'dotted', width: 1 },
          label: { show: false },
          data: [{ yAxis: 0 }, ...marginalAxisPluginMarkLines],
        },
      },
      // 插件副图边际轴点位标注
      ...(marginalPluginMarkers.length > 0
        ? [
            {
              id: 'plugin:__markers__:marginal',
              name: '插件量比标注',
              type: 'scatter' as const,
              xAxisIndex: 1,
              yAxisIndex: 3,
              symbolSize: 10,
              z: 7,
              data: marginalPluginMarkers,
            },
          ]
        : []),
      // 异动散点：快速放量（红色上三角）
      {
        name: '急放异动',
        type: 'scatter',
        xAxisIndex: 1,
        yAxisIndex: 3,
        symbol: 'triangle',
        symbolSize: 10,
        z: 6,
        itemStyle: { color: '#f85149', borderColor: '#ffffff', borderWidth: 1 },
        data: surgeScatter,
      },
      // 异动散点：快速缩量（绿色下三角）
      {
        name: '急缩异动',
        type: 'scatter',
        xAxisIndex: 1,
        yAxisIndex: 3,
        symbol: 'triangle',
        symbolRotate: 180,
        symbolSize: 10,
        z: 6,
        itemStyle: { color: '#2ea043', borderColor: '#ffffff', borderWidth: 1 },
        data: shrinkScatter,
      },
    ],
  };
}
