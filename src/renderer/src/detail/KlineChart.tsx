import { useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts/core';
import { CandlestickChart, LineChart } from 'echarts/charts';
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';

echarts.use([
  CandlestickChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

export interface KlineChartProps {
  option: EChartsCoreOption;
  hasData: boolean;
  emptyReason: string | null;
}

/**
 * 通用 K 线 / 分时图容器：
 * - 与 EnergyDualChart 相同的 init + ResizeObserver + rAF resize + dispose 生命周期
 * - 用 notMerge:true 覆写（周期/标的切换时 series 数量会变：分时只有 1 条，日K 有 6 条）
 */
export function KlineChart({ option, hasData, emptyReason }: KlineChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const instance = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = instance;

    const observer = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        chartRef.current?.resize();
      });
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      instance.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = chartRef.current;
    if (!instance) return;
    instance.setOption(option, { notMerge: true });
  }, [option]);

  return (
    <div className="chart-container-wrap">
      <div className="chart-canvas" ref={containerRef} />
      {!hasData && (
        <div className="chart-empty-overlay">
          <span className="badge badge-warn">暂无K线数据</span>
          <span className="muted">
            {emptyReason ?? '当前标的在此周期尚无可用的 K 线数据，未用 0 填充'}
          </span>
        </div>
      )}
    </div>
  );
}

/** 仅在依赖真正变化时重建 option，避免每帧重建触发重绘 */
export function useChartOption(factory: () => EChartsCoreOption, deps: unknown[]): EChartsCoreOption {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(factory, deps);
}
