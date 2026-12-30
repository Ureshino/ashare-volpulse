import { useRef, useState } from 'react';
import {
  DEFAULT_UI_ZOOM_FACTOR,
  MAX_UI_ZOOM_FACTOR,
  MIN_UI_ZOOM_FACTOR,
  UI_ZOOM_PRESETS,
  clampUiZoomFactor,
  formatUiZoomPct,
} from '../../../../shared/constants';
import type { BossKeyStatus, DesktopShellState } from '../../../../shared/types';

/**
 * 基于物理屏幕坐标（screenX）的实时缩放滑块状态机：
 * - 页面执行 setZoomFactor 时，CSS clientX 与元素 getBoundingClientRect 会随之位移，导致原生 range 产生正反馈跳变
 * - 改用不受网页缩放影响的 screenX 相对位移计算目标倍率，实现拖动全程逐档实时生效且 0 漂移
 */
export interface RealtimeZoomDragAnchor {
  startScreenX: number;
  startPct: number;
  trackPhysicalWidth: number;
}

export function resolveClickedZoomPct(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  minPct: number,
  maxPct: number
): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) {
    return formatUiZoomPct(DEFAULT_UI_ZOOM_FACTOR);
  }
  const ratio = Math.max(0, Math.min(1, (clientX - rectLeft) / rectWidth));
  const rawPct = minPct + ratio * (maxPct - minPct);
  return formatUiZoomPct(clampUiZoomFactor(rawPct / 100));
}

export function resolveDraggedZoomPct(
  anchor: RealtimeZoomDragAnchor,
  currentScreenX: number,
  minPct: number,
  maxPct: number
): number {
  const safeWidth = Math.max(60, anchor.trackPhysicalWidth);
  const deltaRatio = (currentScreenX - anchor.startScreenX) / safeWidth;
  const rawPct = anchor.startPct + deltaRatio * (maxPct - minPct);
  return formatUiZoomPct(clampUiZoomFactor(rawPct / 100));
}

export interface DesktopShellSectionProps {
  shell: DesktopShellState | null;
  bossKeyInput: string;
  bossKeyFeedback: BossKeyStatus | null;
  onBossKeyInputChange: (val: string) => void;
  onSaveBossKey: () => Promise<void>;
  onKeepCurrentBossKey: () => Promise<void>;
}

/** 区块 4：桌面外壳、透明度、界面缩放、提示音、全局老板键与托盘控制 */
export function DesktopShellSection({
  shell,
  bossKeyInput,
  bossKeyFeedback,
  onBossKeyInputChange,
  onSaveBossKey,
  onKeepCurrentBossKey,
}: DesktopShellSectionProps) {
  const [zoomDragging, setZoomDragging] = useState(false);
  const zoomTrackRef = useRef<HTMLDivElement | null>(null);
  const zoomDragAnchorRef = useRef<RealtimeZoomDragAnchor | null>(null);
  const zoomDragPointerIdRef = useRef<number | null>(null);
  const lastDispatchedZoomRef = useRef<number>(
    clampUiZoomFactor(shell?.settings.uiZoomFactor ?? DEFAULT_UI_ZOOM_FACTOR)
  );

  const opacityPct = Math.round((shell?.settings.hudOpacity ?? 0.9) * 100);
  const uiZoomFactor = clampUiZoomFactor(shell?.settings.uiZoomFactor ?? DEFAULT_UI_ZOOM_FACTOR);
  const uiZoomPct = formatUiZoomPct(uiZoomFactor);
  const minZoomPct = formatUiZoomPct(MIN_UI_ZOOM_FACTOR);
  const maxZoomPct = formatUiZoomPct(MAX_UI_ZOOM_FACTOR);
  const zoomRatioPct = ((uiZoomPct - minZoomPct) / Math.max(1, maxZoomPct - minZoomPct)) * 100;

  if (!zoomDragAnchorRef.current) {
    lastDispatchedZoomRef.current = uiZoomFactor;
  }

  const dispatchZoomFactorIfChanged = (nextPct: number) => {
    const nextFactor = clampUiZoomFactor(nextPct / 100);
    if (nextFactor === lastDispatchedZoomRef.current) return;
    lastDispatchedZoomRef.current = nextFactor;
    void window.api.setUiZoomFactor(nextFactor);
  };

  const endZoomDrag = (target?: HTMLDivElement | null, pointerId?: number) => {
    zoomDragAnchorRef.current = null;
    if (
      target &&
      typeof pointerId === 'number' &&
      typeof target.releasePointerCapture === 'function'
    ) {
      try {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {
        // 忽略释放捕获时的瞬时状态异常
      }
    }
    zoomDragPointerIdRef.current = null;
    setZoomDragging(false);
  };

  const handleZoomTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const track = zoomTrackRef.current;
    if (!track) return;
    e.preventDefault();
    track.focus();

    const rect = track.getBoundingClientRect();
    const clickedPct = resolveClickedZoomPct(e.clientX, rect.left, rect.width, minZoomPct, maxZoomPct);
    const trackPhysicalWidth = Math.max(60, rect.width * uiZoomFactor);

    zoomDragAnchorRef.current = {
      startScreenX: e.screenX,
      startPct: clickedPct,
      trackPhysicalWidth,
    };
    zoomDragPointerIdRef.current = e.pointerId;
    setZoomDragging(true);

    if (typeof track.setPointerCapture === 'function') {
      try {
        track.setPointerCapture(e.pointerId);
      } catch {
        // 某些无头测试环境不支持 pointer capture，静默跳过
      }
    }

    dispatchZoomFactorIfChanged(clickedPct);
  };

  const handleZoomTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const anchor = zoomDragAnchorRef.current;
    if (!anchor) return;
    if (zoomDragPointerIdRef.current !== null && e.pointerId !== zoomDragPointerIdRef.current) {
      return;
    }
    const nextPct = resolveDraggedZoomPct(anchor, e.screenX, minZoomPct, maxZoomPct);
    dispatchZoomFactorIfChanged(nextPct);
  };

  const handleZoomTrackPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!zoomDragAnchorRef.current) return;
    endZoomDrag(e.currentTarget, e.pointerId);
  };

  const handleZoomSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      dispatchZoomFactorIfChanged(uiZoomPct + 5);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      dispatchZoomFactorIfChanged(uiZoomPct - 5);
    } else if (e.key === 'Home') {
      e.preventDefault();
      dispatchZoomFactorIfChanged(minZoomPct);
    } else if (e.key === 'End') {
      e.preventDefault();
      dispatchZoomFactorIfChanged(maxZoomPct);
    }
  };

  const handleApplyZoomPreset = (factor: number) => {
    endZoomDrag(zoomTrackRef.current, zoomDragPointerIdRef.current ?? undefined);
    const normalized = clampUiZoomFactor(factor);
    lastDispatchedZoomRef.current = normalized;
    void window.api.setUiZoomFactor(normalized);
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>桌面外壳、提示音与全局老板键</span>
      </h2>
      <div className="settings-grid">
        <div className="setting-row">
          <div>
            <div>悬浮窗展示模式</div>
            <div className="setting-desc">
              极简模式仅展示沪深总成交与前 3 条自选股，并隐藏大部分控制按钮
            </div>
          </div>
          <div className="segmented-group">
            <button
              type="button"
              className={`seg-btn ${(shell?.settings.hudMode ?? 'standard') === 'standard' ? 'active' : ''}`}
              onClick={() => void window.api.setHudMode('standard')}
            >
              标准模式
            </button>
            <button
              type="button"
              className={`seg-btn ${shell?.settings.hudMode === 'minimal' ? 'active' : ''}`}
              onClick={() => void window.api.setHudMode('minimal')}
            >
              极简模式
            </button>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div>HUD 窗口透明度（{opacityPct}%）</div>
            <div className="setting-desc">支持 30%–100%，重启后自动恢复</div>
          </div>
          <input
            type="range"
            min={30}
            max={100}
            step={5}
            value={opacityPct}
            onChange={(e) => void window.api.setHudOpacity(Number(e.target.value) / 100)}
          />
        </div>

        <div className="setting-row setting-row-zoom">
          <div>
            <div>界面缩放（{uiZoomPct}%）</div>
            <div className="setting-desc">
              支持 {minZoomPct}%–{maxZoomPct}%（步进 5%），同步实时缩放悬浮窗、详情浮层与分时双图；快捷键 Ctrl/Cmd + +/-/0
            </div>
          </div>
          <div className="zoom-controls">
            <div className="segmented-group">
              {UI_ZOOM_PRESETS.map((preset) => {
                const pct = formatUiZoomPct(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    className={`seg-btn ${uiZoomFactor === preset ? 'active' : ''}`}
                    onClick={() => handleApplyZoomPreset(preset)}
                  >
                    {pct}%
                  </button>
                );
              })}
            </div>
            <div className="zoom-slider-row">
              <div
                ref={zoomTrackRef}
                role="slider"
                tabIndex={0}
                aria-label="界面缩放比例"
                aria-valuemin={minZoomPct}
                aria-valuemax={maxZoomPct}
                aria-valuenow={uiZoomPct}
                aria-valuetext={`${uiZoomPct}%`}
                className={`zoom-slider-track ${zoomDragging ? 'dragging' : ''}`}
                onPointerDown={handleZoomTrackPointerDown}
                onPointerMove={handleZoomTrackPointerMove}
                onPointerUp={handleZoomTrackPointerUp}
                onPointerCancel={handleZoomTrackPointerUp}
                onLostPointerCapture={handleZoomTrackPointerUp}
                onKeyDown={handleZoomSliderKeyDown}
              >
                <div className="zoom-slider-rail">
                  <div
                    className="zoom-slider-fill"
                    style={{ width: `${zoomRatioPct}%` }}
                  />
                </div>
                <div
                  className="zoom-slider-thumb"
                  style={{ left: `${zoomRatioPct}%` }}
                />
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={uiZoomFactor === DEFAULT_UI_ZOOM_FACTOR}
                onClick={() => handleApplyZoomPreset(DEFAULT_UI_ZOOM_FACTOR)}
              >
                恢复默认 100%
              </button>
            </div>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div>窗口行为与提示音</div>
            <div className="setting-desc">静音仅关闭提示音，写库、通知与呼吸高亮照常</div>
          </div>
          <div style={{ display: 'flex', gap: '14px', alignItems: 'center' }}>
            <label className="inline-check">
              <input
                type="checkbox"
                checked={shell?.settings.alwaysOnTop ?? true}
                onChange={(e) => void window.api.setAlwaysOnTop(e.target.checked)}
              />
              <span>始终置顶</span>
            </label>
            <label className="inline-check">
              <input
                type="checkbox"
                checked={shell?.settings.muted ?? false}
                onChange={(e) => void window.api.setMuted(e.target.checked)}
              />
              <span>静音提醒</span>
            </label>
            <label className="inline-check">
              <input
                type="checkbox"
                checked={shell?.settings.autoLaunch ?? false}
                onChange={(e) => void window.api.setAutoLaunch(e.target.checked)}
              />
              <span>开机自启</span>
            </label>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div>全局老板键（一键隐藏 / 恢复所有窗口）</div>
            <div className="setting-desc">
              当前生效：
              {bossKeyFeedback?.registered
                ? `已生效 (${bossKeyFeedback.accelerator})`
                : '未注册'}
            </div>
            {bossKeyFeedback?.conflictMessage && (
              <div className="setting-desc tone-warn" role="alert">
                ⚠ {bossKeyFeedback.conflictMessage}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="text"
              className="text-input"
              value={bossKeyInput}
              onChange={(e) => onBossKeyInputChange(e.target.value)}
              placeholder="例如 Alt+Shift+A"
            />
            <button type="button" className="btn" onClick={() => void onSaveBossKey()}>
              应用改绑
            </button>
            {bossKeyFeedback?.registered && bossKeyFeedback.conflictMessage && (
              <button
                type="button"
                className="btn"
                title="清除冲突提示并恢复当前生效快捷键"
                onClick={() => void onKeepCurrentBossKey()}
              >
                保留当前键
              </button>
            )}
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div>系统托盘与应用退出</div>
            <div
              className={`setting-desc ${shell?.trayStatus && !shell.trayStatus.available ? 'tone-warn' : ''}`}
            >
              {shell?.trayStatus.state === 'retrying'
                ? `正在尝试重新注册系统托盘图标（已尝试 ${shell.trayStatus.attempts} 次）…`
                : shell?.trayStatus && !shell.trayStatus.available
                  ? shell.trayStatus.message ?? '未检测到系统托盘图标'
                  : '系统托盘运行正常（若资源管理器重启后图标消失，可点击重建）'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn"
              onClick={() => void window.api.retryTray()}
            >
              重建托盘图标
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void window.api.quitApp()}
            >
              退出应用
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
