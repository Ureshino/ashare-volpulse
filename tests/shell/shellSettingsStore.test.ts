import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/main/storage/database';
import { ShellSettingsStore } from '../../src/main/windows/shellSettingsStore';

const openDbs: AppDatabase[] = [];

function createMemoryDb(): AppDatabase {
  const db = new AppDatabase(':memory:');
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('ShellSettingsStore', () => {
  it('loads sensible defaults when app_settings is empty', () => {
    const db = createMemoryDb();
    const store = new ShellSettingsStore(db);

    expect(store.load()).toEqual({
      hudPosition: null,
      hudSize: null,
      hudOpacity: 0.9,
      uiZoomFactor: 1,
      alwaysOnTop: true,
      muted: false,
      bossKey: 'Alt+Shift+A',
      autoLaunch: false,
      hudMode: 'standard',
    });
  });

  it('persists HUD position, clamped standard size, opacity, uiZoomFactor, alwaysOnTop, muted, bossKey, autoLaunch, and hudMode', () => {
    const db = createMemoryDb();
    const store = new ShellSettingsStore(db);

    expect(store.setHudPosition({ x: 1200.4, y: 48.6 })).toEqual({ x: 1200, y: 49 });
    expect(store.setHudSize({ width: 512.4, height: 619.6 })).toEqual({ width: 512, height: 620 });
    expect(store.setHudOpacity(0.15)).toBe(0.3);
    expect(store.setUiZoomFactor(1.24)).toBe(1.25);
    expect(store.setAlwaysOnTop(false)).toBe(false);
    expect(store.setMuted(true)).toBe(true);
    expect(store.setBossKey('  Ctrl+Shift+M  ')).toBe('Ctrl+Shift+M');
    expect(store.setAutoLaunch(true)).toBe(true);
    expect(store.setHudMode('minimal')).toBe('minimal');

    // 模拟重启后从同一 SQLite 重新读取
    const reloaded = new ShellSettingsStore(db).load();
    expect(reloaded).toEqual({
      hudPosition: { x: 1200, y: 49 },
      hudSize: { width: 512, height: 620 },
      hudOpacity: 0.3,
      uiZoomFactor: 1.25,
      alwaysOnTop: false,
      muted: true,
      bossKey: 'Ctrl+Shift+M',
      autoLaunch: true,
      hudMode: 'minimal',
    });

    // 恢复 100% 缩放后，超界尺寸写入自动钳制到 [MIN, MAX]
    expect(store.setUiZoomFactor(Number.NaN)).toBe(1);
    expect(store.setHudSize({ width: 120, height: 1800 })).toEqual({ width: 340, height: 960 });
    expect(new ShellSettingsStore(db).load().hudSize).toEqual({ width: 340, height: 960 });

    // 100% 下保存较小自定义尺寸 360x400，随后切到极简模式并升至 150% 重启，不应污染原保存的 360x400
    expect(store.setUiZoomFactor(1.0)).toBe(1);
    expect(store.setHudSize({ width: 360, height: 400 }, 1.0)).toEqual({ width: 360, height: 400 });
    expect(store.setHudMode('minimal')).toBe('minimal');
    expect(store.setUiZoomFactor(1.5)).toBe(1.5);
    const reloadedMinimalHighZoom = new ShellSettingsStore(db).load();
    expect(reloadedMinimalHighZoom.uiZoomFactor).toBe(1.5);
    expect(reloadedMinimalHighZoom.hudSize).toEqual({ width: 360, height: 400 });

    // 缩放倍率上下界钳制与高倍率大尺寸持久化（150% 下允许超过 100% 上限 720x960）
    expect(store.setUiZoomFactor(0.5)).toBe(0.85);
    expect(store.setUiZoomFactor(2.4)).toBe(1.5);
    expect(store.setHudSize({ width: 920, height: 1100 }, 1.5)).toEqual({ width: 920, height: 1100 });
    const reloadedHighZoom = new ShellSettingsStore(db).load();
    expect(reloadedHighZoom.uiZoomFactor).toBe(1.5);
    expect(reloadedHighZoom.hudSize).toEqual({ width: 920, height: 1100 });

    // 非法值和切回标准模式均正常落盘并回退默认值
    expect(store.setHudMode('unknown' as unknown as 'standard')).toBe('standard');
    expect(new ShellSettingsStore(db).load().hudMode).toBe('standard');
  });
});
