import { afterEach, describe, expect, it, vi } from 'vitest';

interface MockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MockBrowserWindowInstance {
  opts: Record<string, unknown>;
  bounds: MockBounds;
  minWidth: number;
  minHeight: number;
  maxWidth: number;
  maxHeight: number;
  resizable: boolean;
  resizeSequence: string[];
  visible: boolean;
  minimized: boolean;
  skipTaskbar: boolean;
  destroyed: boolean;
  opacity: number;
  zoomFactor: number;
  zoomCalls: number[];
  visualZoomLimits: [number, number] | null;
  alwaysOnTop: boolean;
  showCalls: number;
  hideCalls: number;
  focusCalls: number;
  restoreCalls: number;
  sentMessages: Array<{ channel: string; payload: unknown }>;
  emitWindowEvent: (event: string, ...args: unknown[]) => void;
  emitWebContentsEvent: (event: string, ...args: unknown[]) => void;
}

const { mockWindows, mockDisplays } = vi.hoisted(() => ({
  mockWindows: [] as MockBrowserWindowInstance[],
  mockDisplays: [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ],
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, quit: vi.fn() },
  screen: {
    getAllDisplays: vi.fn(() => mockDisplays),
    getPrimaryDisplay: vi.fn(() => mockDisplays[0]),
  },
  BrowserWindow: vi.fn(function (this: unknown, opts: Record<string, unknown>) {
    const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();

    const addListener = (
      map: Map<string, Array<(...args: unknown[]) => void>>,
      event: string,
      cb: (...args: unknown[]) => void
    ) => {
      const list = map.get(event) ?? [];
      list.push(cb);
      map.set(event, list);
    };

    const emit = (
      map: Map<string, Array<(...args: unknown[]) => void>>,
      event: string,
      args: unknown[]
    ) => {
      for (const cb of [...(map.get(event) ?? [])]) {
        cb(...args);
      }
    };

    const instance: MockBrowserWindowInstance = {
      opts,
      bounds: {
        x: Number(opts.x ?? 0),
        y: Number(opts.y ?? 0),
        width: Number(opts.width ?? 376),
        height: Number(opts.height ?? 388),
      },
      minWidth: Number(opts.minWidth ?? 0),
      minHeight: Number(opts.minHeight ?? 0),
      maxWidth: Number(opts.maxWidth ?? 0),
      maxHeight: Number(opts.maxHeight ?? 0),
      resizable: opts.resizable !== false,
      resizeSequence: [],
      visible: Boolean(opts.show),
      minimized: false,
      skipTaskbar: Boolean(opts.skipTaskbar),
      destroyed: false,
      opacity: 1,
      zoomFactor: 1,
      zoomCalls: [],
      visualZoomLimits: null,
      alwaysOnTop: Boolean(opts.alwaysOnTop),
      showCalls: 0,
      hideCalls: 0,
      focusCalls: 0,
      restoreCalls: 0,
      sentMessages: [],
      emitWindowEvent: (event, ...args) => emit(winListeners, event, args),
      emitWebContentsEvent: (event, ...args) => emit(wcListeners, event, args),
    };

    const proxy = {
      webContents: {
        on: (event: string, cb: (...args: unknown[]) => void) => addListener(wcListeners, event, cb),
        send: (channel: string, payload: unknown) => {
          instance.sentMessages.push({ channel, payload });
        },
        setZoomFactor: vi.fn((factor: number) => {
          instance.zoomFactor = factor;
          instance.zoomCalls.push(factor);
        }),
        setVisualZoomLevelLimits: vi.fn(async (min: number, max: number) => {
          instance.visualZoomLimits = [min, max];
        }),
        isDestroyed: () => instance.destroyed,
      },
      on: (event: string, cb: (...args: unknown[]) => void) => addListener(winListeners, event, cb),
      once: (event: string, cb: (...args: unknown[]) => void) => {
        const wrapper = (...args: unknown[]) => {
          const list = winListeners.get(event) ?? [];
          winListeners.set(
            event,
            list.filter((fn) => fn !== wrapper)
          );
          cb(...args);
        };
        addListener(winListeners, event, wrapper);
      },
      loadURL: vi.fn(async () => {}),
      loadFile: vi.fn(async () => {}),
      setOpacity: vi.fn((val: number) => {
        instance.opacity = val;
      }),
      setAlwaysOnTop: vi.fn((flag: boolean) => {
        instance.alwaysOnTop = flag;
      }),
      getBounds: () =>
        instance.minimized
          ? { x: -32000, y: -32000, width: 160, height: 28 }
          : { ...instance.bounds },
      setResizable: vi.fn((flag: boolean) => {
        instance.resizable = flag;
        instance.resizeSequence.push(`resizable:${flag}`);
      }),
      setMinimumSize: vi.fn((width: number, height: number) => {
        instance.minWidth = width;
        instance.minHeight = height;
        instance.resizeSequence.push(`minSize:${width}x${height}`);
      }),
      setMaximumSize: vi.fn((width: number, height: number) => {
        instance.maxWidth = width;
        instance.maxHeight = height;
        instance.resizeSequence.push(`maxSize:${width}x${height}`);
      }),
      setBounds: vi.fn((b: MockBounds) => {
        instance.bounds = { ...b };
        instance.resizeSequence.push(`bounds:${b.width}x${b.height}`);
      }),
      getPosition: () => [instance.bounds.x, instance.bounds.y] as [number, number],
      setPosition: vi.fn((x: number, y: number) => {
        instance.bounds.x = x;
        instance.bounds.y = y;
      }),
      show: vi.fn(() => {
        instance.visible = true;
        instance.showCalls += 1;
        instance.emitWindowEvent('show');
      }),
      hide: vi.fn(() => {
        instance.visible = false;
        instance.hideCalls += 1;
        instance.emitWindowEvent('hide');
      }),
      focus: vi.fn(() => {
        instance.focusCalls += 1;
      }),
      isMinimized: () => instance.minimized,
      restore: vi.fn(() => {
        instance.minimized = false;
        instance.restoreCalls += 1;
      }),
      setSkipTaskbar: vi.fn((skip: boolean) => {
        instance.skipTaskbar = skip;
      }),
      isVisible: () => instance.visible,
      isDestroyed: () => instance.destroyed,
      destroy: vi.fn(() => {
        instance.destroyed = true;
        instance.visible = false;
        instance.emitWindowEvent('closed');
      }),
    };

    mockWindows.push(instance);
    return proxy;
  }),
}));

import { WindowManager, resolveZoomShortcutAction } from '../../src/main/windows/windowManager';
import {
  HUD_DEFAULT_HEIGHT,
  HUD_DEFAULT_WIDTH,
  HUD_MAX_HEIGHT,
  HUD_MAX_WIDTH,
  HUD_MINIMAL_HEIGHT,
  HUD_MINIMAL_WIDTH,
  HUD_MIN_HEIGHT,
  HUD_MIN_WIDTH,
} from '../../src/shared/constants';
import type { DesktopShellSettings } from '../../src/shared/types';

function makeSettings(overrides?: Partial<DesktopShellSettings>): DesktopShellSettings {
  return {
    hudPosition: null,
    hudSize: null,
    hudOpacity: 0.85,
    uiZoomFactor: 1,
    alwaysOnTop: true,
    muted: false,
    bossKey: 'Alt+Shift+A',
    autoLaunch: false,
    hudMode: 'standard',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  mockWindows.length = 0;
  mockDisplays.length = 0;
  mockDisplays.push(
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
  );
});

describe('WindowManager', () => {
  it('creates frameless transparent always-on-top HUD with backgroundThrottling disabled and intercepts close to hide', () => {
    const onPositionCommitted = vi.fn();
    const onStateChanged = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      onHudPositionCommitted: onPositionCommitted,
      onStateChanged,
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    expect(hud.opts.frame).toBe(false);
    expect(hud.opts.transparent).toBe(true);
    expect(hud.opts.skipTaskbar).toBe(true);
    expect(hud.opts.alwaysOnTop).toBe(true);
    expect(HUD_DEFAULT_HEIGHT).toBeGreaterThanOrEqual(380);
    const webPrefs = hud.opts.webPreferences as Record<string, unknown>;
    expect(webPrefs.contextIsolation).toBe(true);
    expect(webPrefs.nodeIntegration).toBe(false);
    expect(webPrefs.sandbox).toBe(true);
    expect(webPrefs.backgroundThrottling).toBe(false);

    // ready-to-show 触发显示
    hud.emitWindowEvent('ready-to-show');
    expect(wm.isHudVisible()).toBe(true);

    // 关闭按钮拦截为隐藏到托盘（非退出态）
    const closeEvent = { preventDefault: vi.fn() };
    hud.emitWindowEvent('close', closeEvent);
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(wm.isHudVisible()).toBe(false);

    // 显式退出时放行关闭
    wm.prepareForQuit();
    const quitCloseEvent = { preventDefault: vi.fn() };
    hud.emitWindowEvent('close', quitCloseEvent);
    expect(quitCloseEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('respects early hideHud before ready-to-show, debounces moved saves, and flushes on prepareForQuit', () => {
    vi.useFakeTimers();
    const onPositionCommitted = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      onHudPositionCommitted: onPositionCommitted,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    wm.hideHud();
    hud.emitWindowEvent('ready-to-show');
    // 启动完成前已要求隐藏，不得强行弹回
    expect(wm.isHudVisible()).toBe(false);

    wm.showHud();
    expect(wm.isHudVisible()).toBe(true);

    // 拖动防抖 200ms 持久化，退出前立即刷盘
    hud.bounds.x = 640;
    hud.bounds.y = 180;
    hud.emitWindowEvent('moved');
    expect(onPositionCommitted).not.toHaveBeenCalled();

    wm.prepareForQuit();
    expect(onPositionCommitted).toHaveBeenCalledWith({ x: 640, y: 180 });
  });

  it('waits for ready-to-show on first openDetail, hides on Escape without destroying, and recovers off-screen windows on boss key restore', () => {
    const onStateChanged = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({ hudPosition: { x: 2400, y: 120 } }),
      onHudPositionCommitted: vi.fn(),
      onStateChanged,
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    hud.emitWindowEvent('ready-to-show');

    // 首次打开详情浮层：等待 ready-to-show 防闪屏
    wm.openDetail({ symbol: '000001.SH', tab: 'alerts' });
    const detail = mockWindows[1];
    expect(wm.getActiveDetailSymbol()).toBe('000001.SH');
    expect(wm.getActiveDetailTab()).toBe('alerts');
    expect(wm.getDetailFocusSeq()).toBe(1);
    expect(wm.isDetailVisible()).toBe(false);

    detail.emitWindowEvent('ready-to-show');
    expect(wm.isDetailVisible()).toBe(true);

    // 按 Escape 隐藏但不销毁详情浮层
    const escEvent = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', escEvent, { type: 'keyDown', key: 'Escape' });
    expect(escEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(wm.isDetailVisible()).toBe(false);
    expect(detail.destroyed).toBe(false);

    // 已就绪后再次打开详情浮层立即显示
    wm.openDetail({ tab: 'settings' });
    expect(wm.isDetailVisible()).toBe(true);
    expect(wm.getDetailFocusSeq()).toBe(2);

    // 页内模态框打开期间抑制主进程 Escape 拦截，允许 Esc 仅关闭弹窗；恢复后 Esc 再次收起详情窗
    wm.setDetailEscapeSuppressed(true);
    const modalEscEvent = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', modalEscEvent, {
      type: 'keyDown',
      key: 'Escape',
    });
    expect(modalEscEvent.preventDefault).not.toHaveBeenCalled();
    expect(wm.isDetailVisible()).toBe(true);

    wm.setDetailEscapeSuppressed(false);
    const closeEscEvent = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', closeEscEvent, {
      type: 'keyDown',
      key: 'Escape',
    });
    expect(closeEscEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(wm.isDetailVisible()).toBe(false);

    wm.openDetail({ tab: 'settings' });
    expect(wm.isDetailVisible()).toBe(true);

    // 老板键隐藏双窗：合并为单次状态广播
    onStateChanged.mockClear();
    wm.toggleBossKeyVisibility();
    expect(wm.isHudVisible()).toBe(false);
    expect(wm.isDetailVisible()).toBe(false);
    expect(onStateChanged).toHaveBeenCalledTimes(1);

    // 模拟隐藏期间拔掉副屏，仅剩主屏 0..1920
    mockDisplays.splice(1, 1);

    // 再次按老板键恢复双窗：HUD 与 Detail 必须自动拉回主屏可见区域
    onStateChanged.mockClear();
    wm.toggleBossKeyVisibility();
    expect(wm.isHudVisible()).toBe(true);
    expect(wm.isDetailVisible()).toBe(true);
    expect(hud.bounds.x).toBeLessThan(1920);
    expect(hud.bounds.x).toBeGreaterThanOrEqual(0);
    expect(detail.bounds.x).toBeLessThan(1920);
    expect(detail.bounds.x).toBeGreaterThanOrEqual(0);
    expect(onStateChanged).toHaveBeenCalledTimes(1);
  });

  it('creates minimal HUD size when persisted and resizes dynamically with right-edge anchoring on applyHudMode', () => {
    const onPositionCommitted = vi.fn();
    const wmMinimal = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({ hudMode: 'minimal' }),
      onHudPositionCommitted: onPositionCommitted,
      onStateChanged: vi.fn(),
    });

    wmMinimal.createHudWindow();
    const initialMinimalHud = mockWindows[0];
    expect(initialMinimalHud.bounds.width).toBe(HUD_MINIMAL_WIDTH);
    expect(initialMinimalHud.bounds.height).toBe(HUD_MINIMAL_HEIGHT);
    expect(initialMinimalHud.minWidth).toBe(HUD_MINIMAL_WIDTH);
    expect(initialMinimalHud.minHeight).toBe(HUD_MINIMAL_HEIGHT);
    expect(initialMinimalHud.resizable).toBe(false);

    // 标准窗口在右上角动态切换极简与标准模式
    const onSizeCommitted = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({
        hudMode: 'standard',
        hudPosition: { x: 1500, y: 20 },
      }),
      onHudPositionCommitted: onPositionCommitted,
      onHudSizeCommitted: onSizeCommitted,
      onStateChanged: vi.fn(),
    });
    wm.createHudWindow();
    const hud = mockWindows[1];
    expect(hud.resizable).toBe(true);
    expect(hud.minWidth).toBe(HUD_MIN_WIDTH);
    expect(hud.minHeight).toBe(HUD_MIN_HEIGHT);
    expect(hud.maxWidth).toBe(HUD_MAX_WIDTH);
    expect(hud.maxHeight).toBe(HUD_MAX_HEIGHT);
    expect(hud.bounds).toEqual({
      x: 1500,
      y: 20,
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    });

    wm.applyHudMode('minimal');
    expect(hud.resizeSequence).toEqual([
      'resizable:true',
      `minSize:${HUD_MINIMAL_WIDTH}x${HUD_MINIMAL_HEIGHT}`,
      `bounds:${HUD_MINIMAL_WIDTH}x${HUD_MINIMAL_HEIGHT}`,
      `maxSize:${HUD_MINIMAL_WIDTH}x${HUD_MINIMAL_HEIGHT}`,
      'resizable:false',
    ]);
    expect(hud.resizable).toBe(false);
    expect(hud.minWidth).toBe(HUD_MINIMAL_WIDTH);
    expect(hud.minHeight).toBe(HUD_MINIMAL_HEIGHT);
    expect(hud.bounds).toEqual({
      x: 1500 + HUD_DEFAULT_WIDTH - HUD_MINIMAL_WIDTH,
      y: 20,
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });
    expect(onPositionCommitted).toHaveBeenCalledWith({
      x: 1500 + HUD_DEFAULT_WIDTH - HUD_MINIMAL_WIDTH,
      y: 20,
    });
    // 切换极简模式不得覆盖标准模式自定义尺寸
    expect(onSizeCommitted).not.toHaveBeenCalled();

    hud.resizeSequence.length = 0;
    wm.applyHudMode('standard');
    expect(hud.resizable).toBe(true);
    expect(hud.bounds).toEqual({
      x: 1500,
      y: 20,
      width: HUD_DEFAULT_WIDTH,
      height: HUD_DEFAULT_HEIGHT,
    });
    // 先放宽 maxSize → 一次性按右贴边锚点 setBounds → 再收紧 minSize，避免单帧跳动
    expect(hud.resizeSequence).toEqual([
      'resizable:true',
      `maxSize:${HUD_MAX_WIDTH}x${HUD_MAX_HEIGHT}`,
      `bounds:${HUD_DEFAULT_WIDTH}x${HUD_DEFAULT_HEIGHT}`,
      `minSize:${HUD_MIN_WIDTH}x${HUD_MIN_HEIGHT}`,
    ]);
  });

  it('persists debounced standard-mode resize (including left/top edge position shift) and restores custom size across minimal roundtrip and restart', () => {
    vi.useFakeTimers();
    const onPositionCommitted = vi.fn();
    const onSizeCommitted = vi.fn();

    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({
        hudMode: 'standard',
        hudPosition: { x: 1400, y: 40 },
      }),
      onHudPositionCommitted: onPositionCommitted,
      onHudSizeCommitted: onSizeCommitted,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    const hud = mockWindows[0];

    // 模拟用户拖左边缘与底边缘缩放：x 左移 80px，宽增至 480，高增至 620
    hud.bounds = { x: 1320, y: 40, width: 480, height: 620 };
    hud.emitWindowEvent('resized');
    expect(onSizeCommitted).not.toHaveBeenCalled();

    // 未满 200ms 即切换极简模式：必须先刷盘标准模式自定义尺寸，再缩小为极简锁定尺寸
    wm.applyHudMode('minimal');
    expect(onSizeCommitted).toHaveBeenCalledTimes(1);
    expect(onSizeCommitted).toHaveBeenLastCalledWith({ width: 480, height: 620 });
    expect(hud.resizable).toBe(false);
    expect(hud.bounds).toEqual({
      x: 1320 + 480 - HUD_MINIMAL_WIDTH,
      y: 40,
      width: HUD_MINIMAL_WIDTH,
      height: HUD_MINIMAL_HEIGHT,
    });

    // 极简模式下若收到意外 resized 事件，绝不污染标准模式尺寸
    onSizeCommitted.mockClear();
    hud.emitWindowEvent('resized');
    vi.advanceTimersByTime(500);
    expect(onSizeCommitted).not.toHaveBeenCalled();

    // 切回标准模式：恢复 480×620 自定义尺寸，右边缘对齐回 x=1320，且重新允许缩放
    wm.applyHudMode('standard');
    expect(hud.resizable).toBe(true);
    expect(hud.bounds).toEqual({
      x: 1320,
      y: 40,
      width: 480,
      height: 620,
    });

    // 模拟重启后从持久化的 hudSize 恢复
    const wmRestart = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({
        hudMode: 'standard',
        hudPosition: { x: 1320, y: 40 },
        hudSize: { width: 480, height: 620 },
      }),
      onHudPositionCommitted: vi.fn(),
      onHudSizeCommitted: vi.fn(),
      onStateChanged: vi.fn(),
    });
    wmRestart.createHudWindow();
    const restartedHud = mockWindows[1];
    expect(restartedHud.resizable).toBe(true);
    expect(restartedHud.bounds).toEqual({
      x: 1320,
      y: 40,
      width: 480,
      height: 620,
    });
  });

  it('sends targeted detail IPC only to detailWindow and notifies onDetailHidden when detail is hidden', () => {
    const onDetailHidden = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      onHudPositionCommitted: vi.fn(),
      onStateChanged: vi.fn(),
      onDetailHidden,
    });

    wm.createHudWindow();
    const hud = mockWindows[0];

    // 详情未创建时 sendToDetail 静默跳过，不发送给 HUD
    wm.sendToDetail('replay:state-updated', { stepIndex: 1 });
    expect(hud.sentMessages).toHaveLength(0);

    wm.openDetail({ tab: 'replay' });
    const detail = mockWindows[1];
    detail.emitWindowEvent('ready-to-show');

    wm.sendToDetail('replay:state-updated', { stepIndex: 240 });
    expect(detail.sentMessages).toContainEqual({
      channel: 'replay:state-updated',
      payload: { stepIndex: 240 },
    });
    expect(hud.sentMessages).toHaveLength(0);

    wm.hideDetail();
    expect(onDetailHidden).toHaveBeenCalledTimes(1);
  });

  it('shows detail window in Windows taskbar while visible, hides from taskbar on hide/boss-key, and restores minimized detail window', () => {
    const wmWin = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      platform: 'win32',
      detailWindowIcon: 'D:\\assets\\icons\\icon.ico',
      onHudPositionCommitted: vi.fn(),
      onStateChanged: vi.fn(),
    });

    wmWin.createHudWindow();
    const hud = mockWindows[0];
    expect(hud.opts.skipTaskbar).toBe(true);
    hud.emitWindowEvent('ready-to-show');

    wmWin.openDetail({ tab: 'settings' });
    const detail = mockWindows[1];
    expect(detail.opts.skipTaskbar).toBe(false);
    expect(detail.opts.minimizable).toBe(true);
    expect(detail.opts.icon).toBe('D:\\assets\\icons\\icon.ico');

    detail.emitWindowEvent('ready-to-show');
    expect(detail.visible).toBe(true);
    expect(detail.skipTaskbar).toBe(false);

    // 模拟用户通过任务栏最小化后，getBounds 变为 Windows 最小化哨兵值 (-32000,-32000,160x28)
    const normalBounds = { ...detail.bounds };
    detail.minimized = true;
    // 最小化态调用 toggleDetail 应还原并聚焦（而非隐藏）
    wmWin.toggleDetail();
    expect(detail.restoreCalls).toBe(1);
    expect(detail.minimized).toBe(false);
    expect(detail.bounds).toEqual(normalBounds);

    // 最小化后再按老板键隐藏并恢复：必须先 restore 再校 bounds，绝不可被 160x28 污染尺寸
    detail.minimized = true;
    wmWin.toggleBossKeyVisibility();
    expect(detail.visible).toBe(false);
    expect(detail.skipTaskbar).toBe(true);

    wmWin.toggleBossKeyVisibility();
    expect(detail.restoreCalls).toBe(2);
    expect(detail.minimized).toBe(false);
    expect(detail.visible).toBe(true);
    expect(detail.skipTaskbar).toBe(false);
    expect(detail.bounds).toEqual(normalBounds);

    // 托盘打开卸载清理确认并开启模态框后：若被托盘收起再展开，Esc 抑制仍保持有效，按 Esc 不误关详情窗
    wmWin.openDetail({ tab: 'settings', openCleanupConfirm: true });
    expect(wmWin.getActiveDetailTab()).toBe('settings');
    expect(wmWin.getCleanupPromptSeq()).toBe(1);
    wmWin.setDetailEscapeSuppressed(true);
    wmWin.hideDetail();
    expect(detail.visible).toBe(false);
    expect(detail.skipTaskbar).toBe(true);

    wmWin.openDetail();
    expect(detail.visible).toBe(true);
    const escWhileModalOpen = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', escWhileModalOpen, {
      type: 'keyDown',
      key: 'Escape',
    });
    expect(escWhileModalOpen.preventDefault).not.toHaveBeenCalled();
    expect(detail.visible).toBe(true);

    // 模态框关闭解除抑制后，Esc 正常收起详情窗并同步移除任务栏项
    wmWin.setDetailEscapeSuppressed(false);
    const escAfterModalClose = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', escAfterModalClose, {
      type: 'keyDown',
      key: 'Escape',
    });
    expect(escAfterModalClose.preventDefault).toHaveBeenCalledTimes(1);
    expect(detail.visible).toBe(false);
    expect(detail.skipTaskbar).toBe(true);

    // macOS 下详情窗保持 skipTaskbar: true
    const wmMac = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      platform: 'darwin',
      onHudPositionCommitted: vi.fn(),
      onStateChanged: vi.fn(),
    });
    wmMac.openDetail({ tab: 'settings' });
    const macDetail = mockWindows[2];
    expect(macDetail.opts.skipTaskbar).toBe(true);
    expect(macDetail.opts.minimizable).toBe(false);
  });

  it('skips pending position/size flush when prepareForQuit is called with skipFlush=true during uninstall cleanup', () => {
    vi.useFakeTimers();
    const onPositionCommitted = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      onHudPositionCommitted: onPositionCommitted,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    hud.bounds.x = 500;
    hud.bounds.y = 220;
    hud.emitWindowEvent('moved');

    wm.prepareForQuit({ skipFlush: true });
    vi.advanceTimersByTime(500);
    expect(onPositionCommitted).not.toHaveBeenCalled();
  });

  it('applies uiZoomFactor to HUD and detail windows, keeps detail bounds untouched, and enforces minimal HUD anti-clipping', () => {
    const onPositionCommitted = vi.fn();
    const onSizeCommitted = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({
        hudMode: 'standard',
        hudSize: { width: 380, height: 420 },
        uiZoomFactor: 1.15,
      }),
      onHudPositionCommitted: onPositionCommitted,
      onHudSizeCommitted: onSizeCommitted,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    // 115% 下最小尺寸为 391x414，因此 380x420 初始化时被钳制为 391x420 并立即应用 zoomFactor
    expect(hud.bounds.width).toBe(Math.round(HUD_MIN_WIDTH * 1.15));
    expect(hud.bounds.height).toBe(420);
    expect(hud.zoomFactor).toBe(1.15);
    expect(hud.visualZoomLimits).toEqual([1, 1]);

    hud.emitWebContentsEvent('did-finish-load');
    expect(hud.zoomCalls.at(-1)).toBe(1.15);

    // 打开详情浮层后同步应用相同缩放
    wm.openDetail({ tab: 'chart' });
    const detail = mockWindows[1];
    expect(detail.zoomFactor).toBe(1.15);
    const detailBoundsBeforeZoom = { ...detail.bounds };

    // 标准模式下将缩放提升至 125%（新 minSize = 425x450）：HUD 被动撑大至 425x450，详情浮层尺寸纹丝不动，且不污染用户自定义 hudSize
    expect(wm.applyUiZoomFactor(1.25)).toBe(1.25);
    expect(hud.zoomFactor).toBe(1.25);
    expect(detail.zoomFactor).toBe(1.25);
    expect(detail.bounds).toEqual(detailBoundsBeforeZoom);
    expect(hud.bounds.width).toBe(Math.round(HUD_MIN_WIDTH * 1.25));
    expect(hud.bounds.height).toBe(Math.round(HUD_MIN_HEIGHT * 1.25));
    expect(onSizeCommitted).not.toHaveBeenCalled();

    // 标准模式下将缩放降回 100%：当前 425x450 处于 100% 合法区间内，窗口不强行改大小，仅放开最小尺寸下限至 340x360
    const boundsBeforeZoomOut = { ...hud.bounds };
    expect(wm.applyUiZoomFactor(1.0)).toBe(1.0);
    expect(hud.bounds).toEqual(boundsBeforeZoomOut);
    expect(hud.minWidth).toBe(HUD_MIN_WIDTH);
    expect(hud.minHeight).toBe(HUD_MIN_HEIGHT);

    // 切入极简模式后调大缩放至 150%：窗体按 480x318 等比联动且保持不可缩放，不污染标准模式尺寸
    wm.applyHudMode('minimal');
    expect(hud.resizable).toBe(false);
    expect(hud.bounds.width).toBe(HUD_MINIMAL_WIDTH);
    expect(hud.bounds.height).toBe(HUD_MINIMAL_HEIGHT);

    wm.applyUiZoomFactor(1.5);
    expect(hud.resizable).toBe(false);
    expect(hud.bounds.width).toBe(Math.round(HUD_MINIMAL_WIDTH * 1.5));
    expect(hud.bounds.height).toBe(Math.round(HUD_MINIMAL_HEIGHT * 1.5));
    expect(onSizeCommitted).not.toHaveBeenCalled();
  });

  it('intercepts Ctrl/Cmd +/-/0 zoom shortcuts in both HUD and detail windows and routes to onZoomShortcut', () => {
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '=', control: true }, 'win32')).toBe('in');
    expect(resolveZoomShortcutAction({ type: 'keyDown', code: 'NumpadAdd', control: true }, 'win32')).toBe('in');
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '-', control: true }, 'win32')).toBe('out');
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '0', control: true }, 'win32')).toBe('reset');
    // NumLock 关闭时 Ctrl+Numpad0 等价 Ctrl+Insert（复制），不得误触发重置缩放
    expect(
      resolveZoomShortcutAction({ type: 'keyDown', key: 'Insert', code: 'Numpad0', control: true }, 'win32')
    ).toBeNull();
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '+', meta: true }, 'darwin')).toBe('in');
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '+', control: true }, 'darwin')).toBeNull();
    expect(resolveZoomShortcutAction({ type: 'keyDown', key: '+', control: true, alt: true }, 'win32')).toBeNull();

    const onZoomShortcut = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings(),
      platform: 'win32',
      onHudPositionCommitted: vi.fn(),
      onZoomShortcut,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    wm.openDetail({ tab: 'chart' });
    const hud = mockWindows[0];
    const detail = mockWindows[1];

    const hudEvt = { preventDefault: vi.fn() };
    hud.emitWebContentsEvent('before-input-event', hudEvt, {
      type: 'keyDown',
      key: '=',
      code: 'Equal',
      control: true,
    });
    expect(hudEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(onZoomShortcut).toHaveBeenLastCalledWith('in', 'hud');

    const detailEvt = { preventDefault: vi.fn() };
    detail.emitWebContentsEvent('before-input-event', detailEvt, {
      type: 'keyDown',
      key: '0',
      code: 'Digit0',
      control: true,
    });
    expect(detailEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(onZoomShortcut).toHaveBeenLastCalledWith('reset', 'detail');

    // sendToView 仅发送到目标窗口
    wm.sendToView('hud', 'shell:ui-zoom-toast', { zoomFactor: 1.05, action: 'in' });
    expect(hud.sentMessages.at(-1)).toEqual({
      channel: 'shell:ui-zoom-toast',
      payload: { zoomFactor: 1.05, action: 'in' },
    });
    expect(detail.sentMessages).toHaveLength(0);
  });

  it('flushes pending move position before zoom-triggered resize on left half of screen', () => {
    vi.useFakeTimers();
    const onPositionCommitted = vi.fn();
    const wm = new WindowManager({
      preloadPath: '/preload.js',
      rendererHtmlPath: '/index.html',
      initialSettings: makeSettings({
        hudMode: 'standard',
        hudPosition: { x: 40, y: 80 },
        hudSize: { width: 360, height: 400 },
        uiZoomFactor: 1.0,
      }),
      onHudPositionCommitted: onPositionCommitted,
      onStateChanged: vi.fn(),
    });

    wm.createHudWindow();
    const hud = mockWindows[0];
    // 用户刚把 HUD 拖到左半屏新位置，200ms 防抖尚未落盘前立刻触发放大
    hud.bounds.x = 120;
    hud.bounds.y = 140;
    hud.emitWindowEvent('moved');

    wm.applyUiZoomFactor(1.25);
    expect(onPositionCommitted).toHaveBeenCalledWith({ x: 120, y: 140 });
    expect(hud.bounds.x).toBe(120);
    expect(hud.bounds.width).toBe(Math.round(HUD_MIN_WIDTH * 1.25));
  });
});
