import path from 'node:path';
import { app, BrowserWindow, screen, type NativeImage } from 'electron';
import {
  DEFAULT_UI_ZOOM_FACTOR,
  DETAIL_DEFAULT_HEIGHT,
  DETAIL_DEFAULT_WIDTH,
  DETAIL_MIN_HEIGHT,
  DETAIL_MIN_WIDTH,
  MARKET_TOTAL_SYMBOL,
  clampUiZoomFactor,
} from '../../shared/constants';
import type {
  DesktopShellSettings,
  DetailTab,
  HudMode,
  OpenDetailOptions,
  UiZoomShortcutAction,
  WindowPosition,
  WindowSize,
} from '../../shared/types';
import {
  clampHudOpacity,
  clampHudStandardSize,
  computeDetailOverlayBounds,
  computeResizedHudBounds,
  computeZoomAdjustedHudBounds,
  findTargetWorkArea,
  getHudMaxSizeForMode,
  getHudMinSizeForMode,
  getHudSizeForMode,
  isRectSufficientlyVisible,
  resolveHudBounds,
  type Rect,
} from './windowGeometry';

export interface ZoomShortcutInput {
  type?: string;
  key?: string;
  code?: string;
  control?: boolean;
  meta?: boolean;
  alt?: boolean;
}

/**
 * 解析窗口内界面缩放快捷键（Ctrl/Cmd + +/-/0）：
 * - macOS 使用 Cmd（meta）且排除 Ctrl；Windows/Linux 使用 Ctrl 且排除 Meta
 * - 命中后应由调用方 preventDefault 拦截 Chromium 默认缩放，防止主进程与渲染层状态脱节
 */
export function resolveZoomShortcutAction(
  input: ZoomShortcutInput,
  platform: NodeJS.Platform = process.platform
): UiZoomShortcutAction | null {
  if (input.type !== 'keyDown' || input.alt) {
    return null;
  }
  const hasPrimaryModifier =
    platform === 'darwin'
      ? Boolean(input.meta) && !input.control
      : Boolean(input.control) && !input.meta;
  if (!hasPrimaryModifier) {
    return null;
  }

  const key = input.key ?? '';
  const code = input.code ?? '';
  if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') {
    return 'in';
  }
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') {
    return 'out';
  }
  if (key === '0' || code === 'Digit0' || (code === 'Numpad0' && key !== 'Insert')) {
    return 'reset';
  }
  return null;
}

export interface WindowVisibilitySnapshot {
  hudVisible: boolean;
  detailVisible: boolean;
}

/**
 * 老板键一键显隐状态机（纯逻辑，便于独立单测）：
 * - 隐藏前记忆 HUD 与详情浮层各自的可见状态
 * - 再次触发时按隐藏前状态精确恢复（若两者原均不可见则至少恢复 HUD）
 */
export class BossVisibilityController {
  private savedBeforeHide: WindowVisibilitySnapshot | null = null;

  computeNextVisibility(current: WindowVisibilitySnapshot): {
    action: 'hide' | 'restore';
    target: WindowVisibilitySnapshot;
  } {
    if (current.hudVisible || current.detailVisible) {
      this.savedBeforeHide = {
        hudVisible: current.hudVisible,
        detailVisible: current.detailVisible,
      };
      return {
        action: 'hide',
        target: { hudVisible: false, detailVisible: false },
      };
    }

    const restoreTarget: WindowVisibilitySnapshot = this.savedBeforeHide
      ? {
          hudVisible: this.savedBeforeHide.hudVisible || !this.savedBeforeHide.detailVisible,
          detailVisible: this.savedBeforeHide.detailVisible,
        }
      : { hudVisible: true, detailVisible: false };

    this.savedBeforeHide = null;
    return {
      action: 'restore',
      target: restoreTarget,
    };
  }

  clearSnapshot(): void {
    this.savedBeforeHide = null;
  }
}

export interface WindowManagerOptions {
  preloadPath: string;
  rendererHtmlPath: string;
  rendererDevUrl?: string;
  initialSettings: DesktopShellSettings;
  platform?: NodeJS.Platform;
  detailWindowIcon?: string | NativeImage;
  onHudPositionCommitted: (position: WindowPosition) => void;
  onHudSizeCommitted?: (size: WindowSize) => void;
  onZoomShortcut?: (action: UiZoomShortcutAction, view: 'hud' | 'detail') => void;
  onStateChanged: () => void;
  onDetailHidden?: () => void;
  onWindowReady?: (win: BrowserWindow, view: 'hud' | 'detail') => void;
}

/**
 * 双态桌面窗口管理器（紧凑 HUD 悬浮窗 + 详情浮层窗口）：
 * - HUD：无边框、透明圆角、置顶、不占任务栏、后台不节流（保障隐藏态提示音）、记忆坐标与 30%–100% 透明度
 * - Detail：贴近 HUD 弹出（空间不足则屏幕居中）、首次等待 ready-to-show 防闪屏、失焦不销毁、Esc 或点击收起隐藏
 * - 关闭按钮仅隐藏至托盘，只有明确 quit 时才允许真正销毁窗口
 */
export class WindowManager {
  private readonly options: WindowManagerOptions;
  private readonly platform: NodeJS.Platform;
  private readonly bossVisibility = new BossVisibilityController();
  private hudWindow: BrowserWindow | null = null;
  private detailWindow: BrowserWindow | null = null;
  private settings: DesktopShellSettings;
  private activeDetailSymbol = MARKET_TOTAL_SYMBOL;
  private activeDetailTab: DetailTab = 'chart';
  private detailFocusSeq = 0;
  private cleanupPromptSeq = 0;
  private hudReady = false;
  private hudDesiredVisible = true;
  private detailReady = false;
  private detailDesiredVisible = false;
  private detailEscapeSuppressed = false;
  private suppressStateEvents = false;
  private isApplyingModeBounds = false;
  private isQuitting = false;
  private moveSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeSaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WindowManagerOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.settings = {
      ...options.initialSettings,
      uiZoomFactor: clampUiZoomFactor(
        options.initialSettings.uiZoomFactor ?? DEFAULT_UI_ZOOM_FACTOR
      ),
    };
  }

  prepareForQuit(options?: { skipFlush?: boolean }): void {
    this.isQuitting = true;
    if (options?.skipFlush) {
      if (this.resizeSaveTimer) {
        clearTimeout(this.resizeSaveTimer);
        this.resizeSaveTimer = null;
      }
      if (this.moveSaveTimer) {
        clearTimeout(this.moveSaveTimer);
        this.moveSaveTimer = null;
      }
      return;
    }
    this.flushPendingResizeSave();
    this.flushPendingMoveSave();
  }

  isHudVisible(): boolean {
    return Boolean(this.hudWindow && !this.hudWindow.isDestroyed() && this.hudWindow.isVisible());
  }

  isDetailVisible(): boolean {
    return Boolean(
      this.detailWindow && !this.detailWindow.isDestroyed() && this.detailWindow.isVisible()
    );
  }

  isDetailWindow(win: BrowserWindow): boolean {
    return this.detailWindow === win;
  }

  isDetailMinimized(): boolean {
    return Boolean(
      this.detailDesiredVisible &&
        this.detailWindow &&
        !this.detailWindow.isDestroyed() &&
        typeof this.detailWindow.isMinimized === 'function' &&
        this.detailWindow.isMinimized()
    );
  }

  getActiveDetailSymbol(): string {
    return this.activeDetailSymbol;
  }

  getActiveDetailTab(): DetailTab {
    return this.activeDetailTab;
  }

  getDetailFocusSeq(): number {
    return this.detailFocusSeq;
  }

  getCleanupPromptSeq(): number {
    return this.cleanupPromptSeq;
  }

  /** 返回当前获得输入焦点的应用视图窗口（供 macOS 应用菜单缩放项精准定位轻提示目标） */
  getFocusedView(): 'hud' | 'detail' | null {
    if (
      this.detailWindow &&
      !this.detailWindow.isDestroyed() &&
      typeof this.detailWindow.isFocused === 'function' &&
      this.detailWindow.isFocused()
    ) {
      return 'detail';
    }
    if (
      this.hudWindow &&
      !this.hudWindow.isDestroyed() &&
      typeof this.hudWindow.isFocused === 'function' &&
      this.hudWindow.isFocused()
    ) {
      return 'hud';
    }
    return null;
  }

  private syncDetailTaskbarPresence(win: BrowserWindow, visible: boolean): void {
    if (this.platform !== 'win32' || win.isDestroyed()) return;
    if (typeof win.setSkipTaskbar === 'function') {
      win.setSkipTaskbar(!visible);
    }
  }

  private revealDetailWindow(
    win: BrowserWindow,
    options?: { ensureVisible?: boolean; preferRepositionNearHud?: boolean }
  ): void {
    // 必须先还原最小化窗口再读取/校正 bounds，避免 Windows 最小化坐标 (-32000,-32000,160x28) 污染尺寸
    if (typeof win.isMinimized === 'function' && win.isMinimized()) {
      win.restore?.();
    }
    if (options?.ensureVisible) {
      this.ensureDetailInVisibleWorkArea(win, Boolean(options.preferRepositionNearHud));
    }
    this.syncDetailTaskbarPresence(win, true);
    win.show();
    win.focus();
  }

  private hideDetailWindow(win: BrowserWindow): void {
    win.hide();
    this.syncDetailTaskbarPresence(win, false);
  }

  private emitStateChanged(): void {
    if (!this.suppressStateEvents) {
      this.options.onStateChanged();
    }
  }

  private withBatchedStateChange<T>(fn: () => T): T {
    const prev = this.suppressStateEvents;
    this.suppressStateEvents = true;
    try {
      return fn();
    } finally {
      this.suppressStateEvents = prev;
      if (!prev) {
        this.options.onStateChanged();
      }
    }
  }

  private applyWindowPinning(win: BrowserWindow, alwaysOnTop: boolean): void {
    if (alwaysOnTop) {
      win.setAlwaysOnTop(true, 'floating');
      // macOS 下开启跨桌面与全屏应用上方可见，保证全屏看盘/写代码时 HUD 仍可悬浮
      if (this.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
    } else {
      win.setAlwaysOnTop(false);
      if (this.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(false);
      }
    }
  }

  private applyZoomToWebContents(win: BrowserWindow): void {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    const factor = clampUiZoomFactor(this.settings.uiZoomFactor);
    if (typeof win.webContents.setZoomFactor === 'function') {
      win.webContents.setZoomFactor(factor);
    }
    if (typeof win.webContents.setVisualZoomLevelLimits === 'function') {
      void Promise.resolve(win.webContents.setVisualZoomLevelLimits(1, 1)).catch(() => {});
    }
  }

  private getDisplayMetrics(): { workAreas: Rect[]; primaryWorkArea: Rect } {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    return {
      workAreas: displays.map((d) => d.workArea),
      primaryWorkArea: primary.workArea,
    };
  }

  private ensureHudInVisibleWorkArea(win: BrowserWindow): void {
    const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
    const current = win.getBounds();
    const modeSize = getHudSizeForMode(
      this.settings.hudMode,
      this.settings.hudSize,
      this.settings.uiZoomFactor
    );
    const safeBounds = resolveHudBounds(
      { x: current.x, y: current.y },
      { width: current.width || modeSize.width, height: current.height || modeSize.height },
      workAreas,
      primaryWorkArea
    );
    if (safeBounds.width !== current.width || safeBounds.height !== current.height) {
      this.isApplyingModeBounds = true;
      try {
        win.setBounds(safeBounds);
      } finally {
        this.isApplyingModeBounds = false;
      }
    } else if (safeBounds.x !== current.x || safeBounds.y !== current.y) {
      win.setPosition(safeBounds.x, safeBounds.y);
    }
  }

  private ensureDetailInVisibleWorkArea(win: BrowserWindow, preferRepositionNearHud: boolean): void {
    const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
    const current = win.getBounds();
    const visible = isRectSufficientlyVisible(current, workAreas.length > 0 ? workAreas : [primaryWorkArea]);
    if (!preferRepositionNearHud && visible) {
      return;
    }

    const hudBounds =
      this.hudWindow && !this.hudWindow.isDestroyed() ? this.hudWindow.getBounds() : null;
    const nextBounds = computeDetailOverlayBounds(
      hudBounds,
      {
        width: current.width || DETAIL_DEFAULT_WIDTH,
        height: current.height || DETAIL_DEFAULT_HEIGHT,
      },
      workAreas,
      primaryWorkArea
    );
    win.setBounds(nextBounds);
  }

  private loadView(win: BrowserWindow, view: 'hud' | 'detail'): void {
    if (this.options.rendererDevUrl) {
      const url = new URL(this.options.rendererDevUrl);
      url.searchParams.set('view', view);
      void win.loadURL(url.toString());
    } else {
      void win.loadFile(this.options.rendererHtmlPath, { query: { view } });
    }
  }

  createHudWindow(): BrowserWindow {
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      return this.hudWindow;
    }

    const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
    const isMinimal = this.settings.hudMode === 'minimal';
    const zoomFactor = clampUiZoomFactor(this.settings.uiZoomFactor);
    const hudSize = getHudSizeForMode(this.settings.hudMode, this.settings.hudSize, zoomFactor);
    const minSize = getHudMinSizeForMode(this.settings.hudMode, zoomFactor);
    const maxSize = getHudMaxSizeForMode(this.settings.hudMode, zoomFactor);
    const bounds = resolveHudBounds(
      this.settings.hudPosition,
      hudSize,
      workAreas,
      primaryWorkArea
    );
    const targetWa = findTargetWorkArea(bounds, workAreas, primaryWorkArea);
    const clampedMaxWidth = Math.min(maxSize.width, Math.max(1, Math.round(targetWa.width)));
    const clampedMaxHeight = Math.min(maxSize.height, Math.max(1, Math.round(targetWa.height)));
    const effectiveMinWidth = Math.min(minSize.width, bounds.width);
    const effectiveMinHeight = Math.min(minSize.height, bounds.height);
    const effectiveMaxWidth = Math.max(effectiveMinWidth, bounds.width, clampedMaxWidth);
    const effectiveMaxHeight = Math.max(effectiveMinHeight, bounds.height, clampedMaxHeight);

    this.hudReady = false;
    this.hudDesiredVisible = true;

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: effectiveMinWidth,
      minHeight: effectiveMinHeight,
      maxWidth: effectiveMaxWidth,
      maxHeight: effectiveMaxHeight,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: !isMinimal,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: this.settings.alwaysOnTop,
      skipTaskbar: true,
      show: false,
      title: 'A 股实时能量看板 HUD',
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 保持隐藏至托盘期间 Web Audio 提示音不被 Chromium 后台节流挂起
        backgroundThrottling: false,
      },
    });

    win.setOpacity(clampHudOpacity(this.settings.hudOpacity));
    this.applyWindowPinning(win, this.settings.alwaysOnTop);
    this.applyZoomToWebContents(win);

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      this.hudReady = true;
      win.setOpacity(clampHudOpacity(this.settings.hudOpacity));
      this.applyWindowPinning(win, this.settings.alwaysOnTop);
      this.applyZoomToWebContents(win);

      if (this.hudDesiredVisible) {
        this.ensureHudInVisibleWorkArea(win);
        this.withBatchedStateChange(() => {
          win.show();
        });
      }

      if (!app.isPackaged) {
        const smokeExitMs = Number(process.env.A_SHARE_SMOKE_EXIT_MS || '0');
        if (smokeExitMs > 0) {
          setTimeout(() => {
            this.prepareForQuit();
            app.quit();
          }, smokeExitMs);
        }
      }
    });

    win.webContents.on('before-input-event', (event, input) => {
      const zoomAction = resolveZoomShortcutAction(input, this.platform);
      if (zoomAction) {
        event.preventDefault();
        this.options.onZoomShortcut?.(zoomAction, 'hud');
      }
    });

    win.webContents.on('did-finish-load', () => {
      this.applyZoomToWebContents(win);
      this.options.onWindowReady?.(win, 'hud');
    });

    win.on('moved', () => {
      if (win.isDestroyed() || this.isApplyingModeBounds) return;
      this.scheduleMoveSave();
    });

    win.on('resized', () => {
      if (win.isDestroyed() || this.isApplyingModeBounds) return;
      if (this.settings.hudMode !== 'standard') return;
      this.scheduleResizeSave();
    });

    win.on('show', () => this.emitStateChanged());
    win.on('hide', () => this.emitStateChanged());

    win.on('close', (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hudDesiredVisible = false;
        this.withBatchedStateChange(() => {
          win.hide();
        });
      }
    });

    win.on('closed', () => {
      if (this.hudWindow === win) {
        this.hudWindow = null;
        this.hudReady = false;
      }
    });

    this.hudWindow = win;
    this.loadView(win, 'hud');
    return win;
  }

  ensureDetailWindow(): BrowserWindow {
    if (this.detailWindow && !this.detailWindow.isDestroyed()) {
      return this.detailWindow;
    }

    const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
    const hudBounds =
      this.hudWindow && !this.hudWindow.isDestroyed() ? this.hudWindow.getBounds() : null;
    const bounds = computeDetailOverlayBounds(
      hudBounds,
      { width: DETAIL_DEFAULT_WIDTH, height: DETAIL_DEFAULT_HEIGHT },
      workAreas,
      primaryWorkArea
    );

    this.detailReady = false;

    const showDetailInTaskbar = this.platform === 'win32';
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: Math.min(DETAIL_MIN_WIDTH, bounds.width),
      minHeight: Math.min(DETAIL_MIN_HEIGHT, bounds.height),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: true,
      maximizable: false,
      minimizable: showDetailInTaskbar,
      fullscreenable: false,
      alwaysOnTop: this.settings.alwaysOnTop,
      // Windows 下详情浮层（含设置页）打开时驻留任务栏便于切换，HUD 仍保持不占任务栏
      skipTaskbar: !showDetailInTaskbar,
      ...(showDetailInTaskbar && this.options.detailWindowIcon
        ? { icon: this.options.detailWindowIcon }
        : {}),
      show: false,
      title: 'A 股实时能量看板 - 详情浮层',
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    this.applyWindowPinning(win, this.settings.alwaysOnTop);
    this.applyZoomToWebContents(win);

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      this.detailReady = true;
      this.applyZoomToWebContents(win);
      if (this.detailDesiredVisible) {
        this.applyWindowPinning(win, this.settings.alwaysOnTop);
        this.withBatchedStateChange(() => {
          this.revealDetailWindow(win, { ensureVisible: true, preferRepositionNearHud: true });
        });
      }
    });

    // 失焦不销毁、不自动隐藏；拦截缩放热键并支持 Esc（无页内模态框时）隐藏
    win.webContents.on('before-input-event', (event, input) => {
      const zoomAction = resolveZoomShortcutAction(input, this.platform);
      if (zoomAction) {
        event.preventDefault();
        this.options.onZoomShortcut?.(zoomAction, 'detail');
        return;
      }
      if (input.type === 'keyDown' && input.key === 'Escape' && !this.detailEscapeSuppressed) {
        event.preventDefault();
        this.hideDetail();
      }
    });

    win.webContents.on('did-finish-load', () => {
      this.applyZoomToWebContents(win);
      this.options.onWindowReady?.(win, 'detail');
    });

    win.on('show', () => this.emitStateChanged());
    win.on('hide', () => {
      this.emitStateChanged();
      this.options.onDetailHidden?.();
    });

    win.on('close', (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.detailDesiredVisible = false;
        this.withBatchedStateChange(() => {
          this.hideDetailWindow(win);
        });
      }
    });

    win.on('closed', () => {
      if (this.detailWindow === win) {
        this.detailWindow = null;
        this.detailReady = false;
        this.detailEscapeSuppressed = false;
      }
    });

    this.detailWindow = win;
    this.loadView(win, 'detail');
    return win;
  }

  showHud(): void {
    const win = this.createHudWindow();
    this.hudDesiredVisible = true;
    this.bossVisibility.clearSnapshot();
    this.ensureHudInVisibleWorkArea(win);
    if (this.settings.alwaysOnTop) {
      win.setAlwaysOnTop(true, 'floating');
    }
    win.setOpacity(clampHudOpacity(this.settings.hudOpacity));

    this.withBatchedStateChange(() => {
      if (this.hudReady || win.isVisible()) {
        win.show();
        win.focus();
      }
    });
  }

  hideHud(): void {
    this.hudDesiredVisible = false;
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.withBatchedStateChange(() => {
        this.hudWindow?.hide();
      });
    }
  }

  toggleHud(): void {
    if (this.isHudVisible()) {
      this.hideHud();
    } else {
      this.showHud();
    }
  }

  openDetail(options?: OpenDetailOptions): void {
    const requestedCleanup = Boolean(options?.openCleanupConfirm);
    if (options?.symbol && options.symbol.trim().length > 0) {
      this.activeDetailSymbol = options.symbol.trim();
    }
    if (requestedCleanup) {
      this.activeDetailTab = 'settings';
      this.cleanupPromptSeq += 1;
    } else if (options?.tab) {
      this.activeDetailTab = options.tab;
    }
    if (options?.symbol || options?.tab || requestedCleanup) {
      this.detailFocusSeq += 1;
    }

    this.detailDesiredVisible = true;
    const win = this.ensureDetailWindow();
    const wasVisible = win.isVisible();
    const wasMinimized = typeof win.isMinimized === 'function' && win.isMinimized();
    this.bossVisibility.clearSnapshot();

    if (this.settings.alwaysOnTop) {
      win.setAlwaysOnTop(true, 'floating');
    }

    this.withBatchedStateChange(() => {
      // 首次新建窗口等待 ready-to-show 避免透明窗闪黑/白帧；已就绪窗口立即还原、校正并聚焦
      if (this.detailReady || wasVisible || wasMinimized) {
        this.revealDetailWindow(win, {
          ensureVisible: !wasVisible || wasMinimized,
          preferRepositionNearHud: !wasVisible && !wasMinimized,
        });
      }
    });
  }

  setDetailEscapeSuppressed(suppressed: boolean): void {
    this.detailEscapeSuppressed = Boolean(suppressed);
  }

  hideDetail(): void {
    this.detailDesiredVisible = false;
    // 刻意保留 detailEscapeSuppressed 由渲染进程模态框生命周期维护，避免托盘隐藏再展开后按 Esc 误关详情窗
    if (
      this.detailWindow &&
      !this.detailWindow.isDestroyed() &&
      (this.detailWindow.isVisible() ||
        (typeof this.detailWindow.isMinimized === 'function' && this.detailWindow.isMinimized()))
    ) {
      this.withBatchedStateChange(() => {
        if (this.detailWindow) {
          this.hideDetailWindow(this.detailWindow);
        }
      });
    }
  }

  toggleDetail(): void {
    if (this.isDetailMinimized()) {
      this.openDetail();
    } else if (this.isDetailVisible()) {
      this.hideDetail();
    } else {
      this.openDetail();
    }
  }

  /** 老板键触发：隐藏所有窗口并记忆状态；再次触发时按可见性校验恢复到隐藏前状态 */
  toggleBossKeyVisibility(): { action: 'hide' | 'restore'; target: WindowVisibilitySnapshot } {
    const decision = this.bossVisibility.computeNextVisibility({
      hudVisible: this.isHudVisible(),
      detailVisible: this.isDetailVisible() || this.isDetailMinimized(),
    });

    this.withBatchedStateChange(() => {
      if (decision.action === 'hide') {
        this.hudDesiredVisible = false;
        this.detailDesiredVisible = false;
        if (this.hudWindow && !this.hudWindow.isDestroyed()) {
          this.hudWindow.hide();
        }
        if (this.detailWindow && !this.detailWindow.isDestroyed()) {
          this.hideDetailWindow(this.detailWindow);
        }
      } else {
        if (decision.target.hudVisible) {
          this.hudDesiredVisible = true;
          const hud = this.createHudWindow();
          this.ensureHudInVisibleWorkArea(hud);
          if (this.settings.alwaysOnTop) {
            hud.setAlwaysOnTop(true, 'floating');
          }
          hud.setOpacity(clampHudOpacity(this.settings.hudOpacity));
          if (this.hudReady || hud.isVisible()) {
            hud.show();
          }
        }
        if (decision.target.detailVisible) {
          this.detailDesiredVisible = true;
          const detail = this.ensureDetailWindow();
          if (this.settings.alwaysOnTop) {
            detail.setAlwaysOnTop(true, 'floating');
          }
          if (this.detailReady || detail.isVisible() || this.isDetailMinimized()) {
            this.revealDetailWindow(detail, {
              ensureVisible: true,
              preferRepositionNearHud: false,
            });
          }
        }
      }
    });

    return decision;
  }

  applyOpacity(opacity: number): number {
    const clamped = clampHudOpacity(opacity);
    this.settings = { ...this.settings, hudOpacity: clamped };
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.setOpacity(clamped);
    }
    return clamped;
  }

  applyAlwaysOnTop(alwaysOnTop: boolean): boolean {
    const normalized = Boolean(alwaysOnTop);
    this.settings = { ...this.settings, alwaysOnTop: normalized };

    for (const win of [this.hudWindow, this.detailWindow]) {
      if (win && !win.isDestroyed()) {
        this.applyWindowPinning(win, normalized);
      }
    }
    return normalized;
  }

  /**
   * 应用全局界面缩放倍率（方案 A：Electron webContents.setZoomFactor + 窗体边界最小干预联动）：
   * - HUD 与详情浮层同步应用 setZoomFactor
   * - 详情浮层不主动改写用户当前窗体大小
   * - 极简模式 HUD 等比联动尺寸防止 3 条自选股裁切；标准模式仅在超出新合法 [min, max] 时最小干预调整
   */
  applyUiZoomFactor(zoomFactor: number): number {
    const normalized = clampUiZoomFactor(zoomFactor);

    if (this.settings.hudMode === 'standard') {
      this.flushPendingResizeSave();
    }
    this.flushPendingMoveSave();

    this.settings = { ...this.settings, uiZoomFactor: normalized };

    for (const win of [this.hudWindow, this.detailWindow]) {
      if (win && !win.isDestroyed()) {
        this.applyZoomToWebContents(win);
      }
    }

    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      const win = this.hudWindow;
      const current = win.getBounds();
      const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
      const adjusted = computeZoomAdjustedHudBounds(
        this.settings.hudMode,
        current,
        normalized,
        workAreas,
        primaryWorkArea
      );

      if (adjusted.shouldResize) {
        if (this.moveSaveTimer) {
          clearTimeout(this.moveSaveTimer);
          this.moveSaveTimer = null;
        }
        if (this.resizeSaveTimer) {
          clearTimeout(this.resizeSaveTimer);
          this.resizeSaveTimer = null;
        }
      }

      const looseMaxW = Math.max(adjusted.maxSize.width, current.width, adjusted.nextBounds.width);
      const looseMaxH = Math.max(adjusted.maxSize.height, current.height, adjusted.nextBounds.height);
      const looseMinW = Math.min(adjusted.minSize.width, current.width, adjusted.nextBounds.width);
      const looseMinH = Math.min(adjusted.minSize.height, current.height, adjusted.nextBounds.height);

      this.isApplyingModeBounds = true;
      try {
        if (this.settings.hudMode === 'minimal') {
          // 先放宽必要约束再一次性按目标锚点 setBounds，最后收紧约束并锁定 resizable，避免跨屏约束冲突或单帧跳动
          win.setResizable(true);
          if (
            typeof win.setMaximumSize === 'function' &&
            (adjusted.nextBounds.width > current.width || adjusted.nextBounds.height > current.height)
          ) {
            win.setMaximumSize(looseMaxW, looseMaxH);
          }
          win.setMinimumSize(looseMinW, looseMinH);
          if (adjusted.shouldResize) {
            win.setBounds(adjusted.nextBounds);
          }
          if (adjusted.minSize.width !== looseMinW || adjusted.minSize.height !== looseMinH) {
            win.setMinimumSize(adjusted.minSize.width, adjusted.minSize.height);
          }
          if (typeof win.setMaximumSize === 'function') {
            win.setMaximumSize(adjusted.maxSize.width, adjusted.maxSize.height);
          }
          win.setResizable(false);
        } else {
          if (typeof win.setMaximumSize === 'function') {
            win.setMaximumSize(looseMaxW, looseMaxH);
          }
          win.setMinimumSize(looseMinW, looseMinH);
          if (adjusted.shouldResize) {
            win.setBounds(adjusted.nextBounds);
          }
          if (adjusted.minSize.width !== looseMinW || adjusted.minSize.height !== looseMinH) {
            win.setMinimumSize(adjusted.minSize.width, adjusted.minSize.height);
          }
          if (
            typeof win.setMaximumSize === 'function' &&
            (adjusted.maxSize.width !== looseMaxW || adjusted.maxSize.height !== looseMaxH)
          ) {
            win.setMaximumSize(adjusted.maxSize.width, adjusted.maxSize.height);
          }
        }
      } finally {
        this.isApplyingModeBounds = false;
      }

      if (
        adjusted.shouldResize &&
        (adjusted.nextBounds.x !== current.x || adjusted.nextBounds.y !== current.y)
      ) {
        const pos: WindowPosition = { x: adjusted.nextBounds.x, y: adjusted.nextBounds.y };
        this.settings = { ...this.settings, hudPosition: pos };
        this.options.onHudPositionCommitted(pos);
      }
    }

    return normalized;
  }

  /** 切换 HUD 标准/极简模式并按锚点同步缩放窗体物理尺寸（仅标准模式允许自由缩放） */
  applyHudMode(mode: HudMode): HudMode {
    const normalized: HudMode = mode === 'minimal' ? 'minimal' : 'standard';

    // 从标准模式切出前先刷盘刚结束拖拽的自定义尺寸与坐标，防止 200ms 防抖未触发而丢失
    if (this.settings.hudMode === 'standard' && normalized !== 'standard') {
      this.flushPendingResizeSave();
    }
    this.flushPendingMoveSave();

    this.settings = { ...this.settings, hudMode: normalized };

    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      const win = this.hudWindow;
      const current = win.getBounds();
      const zoomFactor = clampUiZoomFactor(this.settings.uiZoomFactor);
      const nextSize = getHudSizeForMode(normalized, this.settings.hudSize, zoomFactor);
      const minSize = getHudMinSizeForMode(normalized, zoomFactor);
      const maxSize = getHudMaxSizeForMode(normalized, zoomFactor);
      const { workAreas, primaryWorkArea } = this.getDisplayMetrics();
      const nextBounds = computeResizedHudBounds(current, nextSize, workAreas, primaryWorkArea);
      const targetWa = findTargetWorkArea(nextBounds, workAreas, primaryWorkArea);
      const finalMinW = Math.min(minSize.width, nextBounds.width);
      const finalMinH = Math.min(minSize.height, nextBounds.height);
      const finalMaxW =
        normalized === 'minimal'
          ? Math.min(maxSize.width, nextBounds.width)
          : Math.max(finalMinW, Math.min(maxSize.width, Math.max(1, Math.round(targetWa.width))));
      const finalMaxH =
        normalized === 'minimal'
          ? Math.min(maxSize.height, nextBounds.height)
          : Math.max(finalMinH, Math.min(maxSize.height, Math.max(1, Math.round(targetWa.height))));
      const looseMaxW = Math.max(finalMaxW, current.width, nextBounds.width);
      const looseMaxH = Math.max(finalMaxH, current.height, nextBounds.height);
      const looseMinW = Math.min(finalMinW, current.width, nextBounds.width);
      const looseMinH = Math.min(finalMinH, current.height, nextBounds.height);

      if (this.moveSaveTimer) {
        clearTimeout(this.moveSaveTimer);
        this.moveSaveTimer = null;
      }
      if (this.resizeSaveTimer) {
        clearTimeout(this.resizeSaveTimer);
        this.resizeSaveTimer = null;
      }

      this.isApplyingModeBounds = true;
      try {
        // Windows 下 resizable: false 窗口需先放开 resizable，再按最小必要变更放宽 min/max → setBounds → 收紧最终 min/max
        win.setResizable(true);
        if (normalized === 'minimal') {
          if (
            typeof win.setMaximumSize === 'function' &&
            (nextBounds.width > current.width || nextBounds.height > current.height)
          ) {
            win.setMaximumSize(looseMaxW, looseMaxH);
          }
          win.setMinimumSize(looseMinW, looseMinH);
          win.setBounds(nextBounds);
          if (finalMinW !== looseMinW || finalMinH !== looseMinH) {
            win.setMinimumSize(finalMinW, finalMinH);
          }
          if (typeof win.setMaximumSize === 'function') {
            win.setMaximumSize(finalMaxW, finalMaxH);
          }
          win.setResizable(false);
        } else {
          if (typeof win.setMaximumSize === 'function') {
            win.setMaximumSize(looseMaxW, looseMaxH);
          }
          if (looseMinW < current.width || looseMinH < current.height) {
            win.setMinimumSize(looseMinW, looseMinH);
          }
          win.setBounds(nextBounds);
          win.setMinimumSize(finalMinW, finalMinH);
          if (
            typeof win.setMaximumSize === 'function' &&
            (finalMaxW !== looseMaxW || finalMaxH !== looseMaxH)
          ) {
            win.setMaximumSize(finalMaxW, finalMaxH);
          }
        }
      } finally {
        this.isApplyingModeBounds = false;
      }

      if (nextBounds.x !== current.x || nextBounds.y !== current.y) {
        const pos: WindowPosition = { x: nextBounds.x, y: nextBounds.y };
        this.settings = { ...this.settings, hudPosition: pos };
        this.options.onHudPositionCommitted(pos);
      }
    }

    return normalized;
  }

  broadcast(channel: string, payload: unknown): void {
    for (const win of [this.hudWindow, this.detailWindow]) {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    }
  }

  /** 向指定视图窗口发送消息（用于窗口内缩放快捷键轻提示等） */
  sendToView(view: 'hud' | 'detail', channel: string, payload: unknown): void {
    const win = view === 'detail' ? this.detailWindow : this.hudWindow;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }

  /** 仅向详情浮层发送消息（用于独立复盘回放，避免高频驱动唤醒或干扰紧凑 HUD） */
  sendToDetail(channel: string, payload: unknown): void {
    const win = this.detailWindow;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }

  private scheduleMoveSave(): void {
    if (this.moveSaveTimer) {
      clearTimeout(this.moveSaveTimer);
    }
    this.moveSaveTimer = setTimeout(() => {
      this.moveSaveTimer = null;
      this.commitCurrentHudPosition();
    }, 200);
  }

  private flushPendingMoveSave(): void {
    if (this.moveSaveTimer) {
      clearTimeout(this.moveSaveTimer);
      this.moveSaveTimer = null;
      this.commitCurrentHudPosition();
    }
  }

  private scheduleResizeSave(): void {
    if (this.resizeSaveTimer) {
      clearTimeout(this.resizeSaveTimer);
    }
    this.resizeSaveTimer = setTimeout(() => {
      this.resizeSaveTimer = null;
      this.commitCurrentHudSizeAndPosition();
    }, 200);
  }

  private flushPendingResizeSave(): void {
    if (this.resizeSaveTimer) {
      clearTimeout(this.resizeSaveTimer);
      this.resizeSaveTimer = null;
      this.commitCurrentHudSizeAndPosition();
    }
  }

  private commitCurrentHudPosition(): void {
    if (!this.hudWindow || this.hudWindow.isDestroyed()) return;
    const [x, y] = this.hudWindow.getPosition();
    const pos: WindowPosition = { x, y };
    this.settings = { ...this.settings, hudPosition: pos };
    this.options.onHudPositionCommitted(pos);
  }

  private commitCurrentHudSizeAndPosition(): void {
    if (!this.hudWindow || this.hudWindow.isDestroyed()) return;
    if (this.settings.hudMode !== 'standard') return;
    const bounds = this.hudWindow.getBounds();
    const size = clampHudStandardSize(
      { width: bounds.width, height: bounds.height },
      undefined,
      this.settings.uiZoomFactor
    );
    this.settings = { ...this.settings, hudSize: size };
    this.options.onHudSizeCommitted?.(size);

    // 拖拽左边缘/上边缘缩放时窗口左上角坐标会同步变化，一并提交并取消冗余 move 防抖
    if (this.moveSaveTimer) {
      clearTimeout(this.moveSaveTimer);
      this.moveSaveTimer = null;
    }
    const prevPos = this.settings.hudPosition;
    if (!prevPos || prevPos.x !== bounds.x || prevPos.y !== bounds.y) {
      const pos: WindowPosition = { x: bounds.x, y: bounds.y };
      this.settings = { ...this.settings, hudPosition: pos };
      this.options.onHudPositionCommitted(pos);
    }
  }

  destroyAll(): void {
    this.prepareForQuit();
    if (this.detailWindow && !this.detailWindow.isDestroyed()) {
      this.detailWindow.destroy();
    }
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.destroy();
    }
    this.detailWindow = null;
    this.hudWindow = null;
    this.hudReady = false;
    this.detailReady = false;
  }
}

export function resolvePreloadPath(mainDirname: string): string {
  return path.join(mainDirname, '../preload/index.js');
}

export function resolveRendererHtmlPath(mainDirname: string): string {
  return path.join(mainDirname, '../renderer/index.html');
}
