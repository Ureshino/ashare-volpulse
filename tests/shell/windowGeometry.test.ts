import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, quit: vi.fn() },
  BrowserWindow: vi.fn(),
  screen: { getAllDisplays: vi.fn(() => []), getPrimaryDisplay: vi.fn() },
}));

import {
  BossVisibilityController,
  clampHudOpacity,
  clampHudStandardSize,
  computeDetailOverlayBounds,
  computeResizedHudBounds,
  computeZoomAdjustedHudBounds,
  getDefaultHudPosition,
  getHudMaxSizeForMode,
  getHudMinSizeForMode,
  getHudSizeForMode,
  isRectSufficientlyVisible,
  resolveHudBounds,
  type Rect,
} from '../../src/main/windows';
import {
  HUD_DEFAULT_HEIGHT,
  HUD_DEFAULT_WIDTH,
  HUD_MAX_HEIGHT,
  HUD_MAX_WIDTH,
  HUD_MINIMAL_HEIGHT,
  HUD_MINIMAL_WIDTH,
  HUD_MIN_HEIGHT,
  HUD_MIN_WIDTH,
  clampUiZoomFactor,
  formatUiZoomPct,
  stepUiZoomFactor,
} from '../../src/shared/constants';

const PRIMARY_WORK_AREA: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const SECONDARY_WORK_AREA: Rect = { x: 1920, y: 0, width: 1920, height: 1040 };
const HUD_SIZE = { width: 376, height: 336 };
const DETAIL_SIZE = { width: 860, height: 580 };

describe('windowGeometry', () => {
  it('clamps HUD opacity to [0.3, 1.0] and falls back on non-finite input', () => {
    expect(clampHudOpacity(0.1)).toBe(0.3);
    expect(clampHudOpacity(0.3)).toBe(0.3);
    expect(clampHudOpacity(0.754)).toBe(0.75);
    expect(clampHudOpacity(1.5)).toBe(1.0);
    expect(clampHudOpacity(Number.NaN)).toBe(0.9);
    expect(clampHudOpacity(Number.POSITIVE_INFINITY)).toBe(0.9);
  });

  it('places default HUD inside primary workArea top-right without overlapping taskbar', () => {
    const pos = getDefaultHudPosition(HUD_SIZE, PRIMARY_WORK_AREA, 20);
    expect(pos.x).toBe(1920 - 376 - 20);
    expect(pos.y).toBe(20);
    expect(pos.y + HUD_SIZE.height).toBeLessThanOrEqual(PRIMARY_WORK_AREA.height);
  });

  it('restores saved HUD position when visible across multi-display setup', () => {
    const bounds = resolveHudBounds(
      { x: 2400, y: 120 },
      HUD_SIZE,
      [PRIMARY_WORK_AREA, SECONDARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(bounds).toEqual({ x: 2400, y: 120, ...HUD_SIZE });
  });

  it('recovers HUD into visible area when saved position is off-screen (disconnected monitor)', () => {
    const bounds = resolveHudBounds(
      { x: 2600, y: 180 },
      HUD_SIZE,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(isRectSufficientlyVisible(bounds, [PRIMARY_WORK_AREA])).toBe(true);
    expect(bounds.x).toBeGreaterThanOrEqual(PRIMARY_WORK_AREA.x);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      PRIMARY_WORK_AREA.x + PRIMARY_WORK_AREA.width
    );
    expect(bounds.y).toBeGreaterThanOrEqual(PRIMARY_WORK_AREA.y);
  });

  it('clamps partially off-screen HUD back into workArea', () => {
    const bounds = resolveHudBounds(
      { x: 1880, y: -120 },
      HUD_SIZE,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(bounds.x).toBe(PRIMARY_WORK_AREA.width - HUD_SIZE.width);
    expect(bounds.y).toBe(0);
    expect(isRectSufficientlyVisible(bounds, [PRIMARY_WORK_AREA])).toBe(true);
  });

  it('positions detail overlay adjacent to HUD (left first, then right) and centers when tight', () => {
    // HUD 在右上角 → 详情浮层优先贴近 HUD 左侧
    const hudRightTop: Rect = { x: 1524, y: 20, ...HUD_SIZE };
    const leftPlacement = computeDetailOverlayBounds(
      hudRightTop,
      DETAIL_SIZE,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA,
      12
    );
    expect(leftPlacement.x).toBe(1524 - 12 - DETAIL_SIZE.width);
    expect(leftPlacement.y).toBe(20);

    // HUD 在左上角 → 左侧不够，贴近右侧
    const hudLeftTop: Rect = { x: 20, y: 40, ...HUD_SIZE };
    const rightPlacement = computeDetailOverlayBounds(
      hudLeftTop,
      DETAIL_SIZE,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA,
      12
    );
    expect(rightPlacement.x).toBe(20 + HUD_SIZE.width + 12);
    expect(rightPlacement.y).toBe(40);

    // 较窄屏幕贴近四周均放不下 → 工作区居中
    const smallScreen: Rect = { x: 0, y: 0, width: 1024, height: 720 };
    const centeredHud: Rect = { x: 320, y: 200, ...HUD_SIZE };
    const centeredDetail = computeDetailOverlayBounds(
      centeredHud,
      DETAIL_SIZE,
      [smallScreen],
      smallScreen,
      12
    );
    expect(centeredDetail.x).toBe(Math.round((1024 - DETAIL_SIZE.width) / 2));
    expect(centeredDetail.y).toBe(Math.round((720 - DETAIL_SIZE.height) / 2));
  });

  it('resolves HUD sizes for standard/minimal modes and preserves edge anchors within workArea on resize', () => {
    expect(getHudSizeForMode('standard')).toEqual({
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    });
    expect(getHudSizeForMode('minimal')).toEqual({
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });

    // 右上角停靠：标准 -> 极简保持右边缘对齐；极简 -> 标准恢复原坐标
    const standardRightTop: Rect = {
      x: 1500,
      y: 20,
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    };
    const minimalRightTop = computeResizedHudBounds(
      standardRightTop,
      getHudSizeForMode('minimal'),
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(minimalRightTop).toEqual({
      x: 1500 + HUD_DEFAULT_WIDTH - HUD_MINIMAL_WIDTH,
      y: 20,
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });
    expect(
      computeResizedHudBounds(
        minimalRightTop,
        getHudSizeForMode('standard'),
        [PRIMARY_WORK_AREA],
        PRIMARY_WORK_AREA
      )
    ).toEqual(standardRightTop);

    // 左半侧停靠：保持左边缘对齐
    const standardLeftTop: Rect = {
      x: 24,
      y: 40,
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    };
    const minimalLeftTop = computeResizedHudBounds(
      standardLeftTop,
      getHudSizeForMode('minimal'),
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(minimalLeftTop).toEqual({
      x: 24,
      y: 40,
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });

    // 极简窗口贴近工作区底边后展开为标准模式：自动向上 clamp 不超出工作区
    const minimalNearBottom: Rect = {
      x: 1580,
      y: 820,
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    };
    const expanded = computeResizedHudBounds(
      minimalNearBottom,
      getHudSizeForMode('standard'),
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(expanded.x).toBe(1580 + HUD_MINIMAL_WIDTH - HUD_DEFAULT_WIDTH);
    expect(expanded.y).toBe(PRIMARY_WORK_AREA.height - HUD_DEFAULT_HEIGHT);
    expect(expanded.y + expanded.height).toBeLessThanOrEqual(PRIMARY_WORK_AREA.height);
  });

  it('clamps custom standard HUD sizes within [MIN, MAX] and workArea while keeping minimal mode fixed', () => {
    expect(clampHudStandardSize(null)).toEqual({
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    });
    expect(clampHudStandardSize({ width: 200, height: 100 })).toEqual({
      width: HUD_MIN_WIDTH,
      height: HUD_MIN_HEIGHT,
    });
    expect(clampHudStandardSize({ width: 1200, height: 1400 })).toEqual({
      width: HUD_MAX_WIDTH,
      height: HUD_MAX_HEIGHT,
    });
    expect(clampHudStandardSize({ width: 520, height: 680 })).toEqual({
      width: 520,
      height: 680,
    });

    expect(getHudSizeForMode('standard', { width: 520, height: 680 })).toEqual({
      width: 520,
      height: 680,
    });
    expect(getHudSizeForMode('minimal', { width: 520, height: 680 })).toEqual({
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });
    expect(getHudMinSizeForMode('standard')).toEqual({
      width: HUD_MIN_WIDTH,
      height: HUD_MIN_HEIGHT,
    });
    expect(getHudMaxSizeForMode('standard')).toEqual({
      width: HUD_MAX_WIDTH,
      height: HUD_MAX_HEIGHT,
    });
    expect(getHudMinSizeForMode('minimal')).toEqual({
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });
    expect(getHudMaxSizeForMode('minimal')).toEqual({
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });

    // 从大屏保存的 680×900 切到 800×600 小屏：宽高自动钳制进工作区
    const smallWorkArea: Rect = { x: 0, y: 0, width: 640, height: 560 };
    const resolved = resolveHudBounds(
      { x: 10, y: 10 },
      { width: 680, height: 900 },
      [smallWorkArea],
      smallWorkArea
    );
    expect(resolved.width).toBe(640);
    expect(resolved.height).toBe(560);
    expect(resolved.x).toBe(0);
    expect(resolved.y).toBe(0);
  });

  it('clamps and steps uiZoomFactor cleanly and adjusts HUD geometry with minimal intervention', () => {
    expect(clampUiZoomFactor(Number.NaN)).toBe(1);
    expect(clampUiZoomFactor(0.4)).toBe(0.85);
    expect(clampUiZoomFactor(2.0)).toBe(1.5);
    expect(clampUiZoomFactor(1.13)).toBe(1.15);
    expect(stepUiZoomFactor(1.0, 3)).toBe(1.15);
    expect(stepUiZoomFactor(1.15, -1)).toBe(1.1);
    expect(stepUiZoomFactor(1.5, 1)).toBe(1.5);
    expect(stepUiZoomFactor(0.85, -1)).toBe(0.85);
    expect(formatUiZoomPct(1.15)).toBe(115);

    // 极简模式随倍率等比联动尺寸（125% -> 400x265；150% -> 480x318）
    expect(getHudSizeForMode('minimal', null, 1.25)).toEqual({ width: 400, height: 265 });
    expect(getHudSizeForMode('minimal', null, 1.5)).toEqual({ width: 480, height: 318 });
    expect(getHudMinSizeForMode('standard', 1.25)).toEqual({ width: 425, height: 450 });
    expect(getHudMaxSizeForMode('standard', 1.25)).toEqual({ width: 900, height: 1200 });

    // 标准模式：当前窗口（480x560）已大于 125% 新最小尺寸（425x450），不主动改写窗口大小
    const largeStd: Rect = { x: 1400, y: 20, width: 480, height: 560 };
    const keepRes = computeZoomAdjustedHudBounds(
      'standard',
      largeStd,
      1.25,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(keepRes.shouldResize).toBe(false);
    expect(keepRes.nextBounds).toEqual(largeStd);
    expect(keepRes.minSize).toEqual({ width: 425, height: 450 });

    // 标准模式：当前窗口（360x400）小于 125% 新最小尺寸（425x450），沿右边缘最小干预撑大至 425x450
    const smallStd: Rect = { x: 1540, y: 20, width: 360, height: 400 };
    const expandRes = computeZoomAdjustedHudBounds(
      'standard',
      smallStd,
      1.25,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(expandRes.shouldResize).toBe(true);
    expect(expandRes.nextBounds).toEqual({
      x: 1540 + 360 - 425,
      y: 20,
      width: 425,
      height: 450,
    });

    // 极简模式：右半屏从 100% 切到 150%，保持右边缘对齐并按 480x318 放大
    const minimalRight: Rect = { x: 1580, y: 20, width: HUD_MINIMAL_WIDTH, height: HUD_MINIMAL_HEIGHT };
    const minZoomRes = computeZoomAdjustedHudBounds(
      'minimal',
      minimalRight,
      1.5,
      [PRIMARY_WORK_AREA],
      PRIMARY_WORK_AREA
    );
    expect(minZoomRes.shouldResize).toBe(true);
    expect(minZoomRes.nextBounds).toEqual({
      x: 1580 + HUD_MINIMAL_WIDTH - 480,
      y: 20,
      width: 480,
      height: 318,
    });

    // 极简模式在极小工作区下受工作区宽高钳制
    const tinyWorkArea: Rect = { x: 0, y: 0, width: 420, height: 280 };
    const clampedMin = computeZoomAdjustedHudBounds(
      'minimal',
      { x: 10, y: 10, width: 320, height: 212 },
      1.5,
      [tinyWorkArea],
      tinyWorkArea
    );
    expect(clampedMin.nextBounds.width).toBe(420);
    expect(clampedMin.nextBounds.height).toBe(280);
  });
});

describe('BossVisibilityController', () => {
  it('hides all visible windows and restores exact pre-hide visibility state', () => {
    const controller = new BossVisibilityController();

    // 仅 HUD 可见 -> 隐藏 -> 恢复仅 HUD
    const hide1 = controller.computeNextVisibility({ hudVisible: true, detailVisible: false });
    expect(hide1).toEqual({
      action: 'hide',
      target: { hudVisible: false, detailVisible: false },
    });
    const restore1 = controller.computeNextVisibility({ hudVisible: false, detailVisible: false });
    expect(restore1).toEqual({
      action: 'restore',
      target: { hudVisible: true, detailVisible: false },
    });

    // HUD + Detail 同显 -> 隐藏 -> 恢复同显
    const hide2 = controller.computeNextVisibility({ hudVisible: true, detailVisible: true });
    expect(hide2).toEqual({
      action: 'hide',
      target: { hudVisible: false, detailVisible: false },
    });
    const restore2 = controller.computeNextVisibility({ hudVisible: false, detailVisible: false });
    expect(restore2).toEqual({
      action: 'restore',
      target: { hudVisible: true, detailVisible: true },
    });

    // 初始均隐藏且无历史快照 -> 至少恢复 HUD
    const restoreDefault = controller.computeNextVisibility({
      hudVisible: false,
      detailVisible: false,
    });
    expect(restoreDefault).toEqual({
      action: 'restore',
      target: { hudVisible: true, detailVisible: false },
    });
  });
});
