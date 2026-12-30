import { useEffect, useRef, useState } from 'react';
import {
  MAX_UI_ZOOM_FACTOR,
  MIN_UI_ZOOM_FACTOR,
  clampUiZoomFactor,
  formatUiZoomPct,
} from '../../../shared/constants';
import type { UiZoomToastPayload } from '../../../shared/types';

const ZOOM_TOAST_DURATION_MS = 1500;

/** 将缩放快捷键载荷格式化为可读轻提示文案 */
export function formatZoomToastMessage(payload: UiZoomToastPayload): string {
  const normalized = clampUiZoomFactor(payload.zoomFactor);
  const pct = formatUiZoomPct(normalized);
  if (payload.action === 'reset') {
    return `界面缩放已重置为 ${pct}%`;
  }
  if (payload.action === 'in' && normalized >= MAX_UI_ZOOM_FACTOR) {
    return `界面缩放 ${pct}%（已达最大）`;
  }
  if (payload.action === 'out' && normalized <= MIN_UI_ZOOM_FACTOR) {
    return `界面缩放 ${pct}%（已达最小）`;
  }
  return `界面缩放 ${pct}%`;
}

/** 窗口角落短暂展示的界面缩放轻提示（仅在快捷键触发时出现，不阻塞鼠标交互） */
export function ZoomToast() {
  const [message, setMessage] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const subscribe = window.api?.onUiZoomToast;
    if (typeof subscribe !== 'function') return;

    const unsub = subscribe((payload) => {
      setMessage(formatZoomToastMessage(payload));
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        setMessage(null);
        timerRef.current = null;
      }, ZOOM_TOAST_DURATION_MS);
    });

    return () => {
      unsub();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  if (!message) return null;

  return (
    <div className="zoom-toast no-drag" role="status" aria-live="polite">
      {message}
    </div>
  );
}
