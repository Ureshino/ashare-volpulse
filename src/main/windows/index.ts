export { ShellSettingsStore } from './shellSettingsStore';
export {
  clampHudOpacity,
  clampHudStandardSize,
  computeDetailOverlayBounds,
  computeResizedHudBounds,
  computeZoomAdjustedHudBounds,
  findTargetWorkArea,
  getDefaultHudPosition,
  getHudMaxSizeForMode,
  getHudMinSizeForMode,
  getHudSizeForMode,
  isRectSufficientlyVisible,
  resolveHudBounds,
  type Rect,
  type Size,
  type ZoomAdjustedHudBoundsResult,
} from './windowGeometry';
export {
  BossVisibilityController,
  WindowManager,
  resolvePreloadPath,
  resolveRendererHtmlPath,
  resolveZoomShortcutAction,
  type WindowManagerOptions,
  type WindowVisibilitySnapshot,
  type ZoomShortcutInput,
} from './windowManager';
