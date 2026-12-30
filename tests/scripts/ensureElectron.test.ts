import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CN_ELECTRON_MIRROR,
  ensureElectronBinary,
  isElectronBinaryReady,
  resolveElectronInstallMirrors,
} from '../../scripts/ensure-electron.mjs';

const tempDirs: string[] = [];

function createFakeRepo(): { rootDir: string; electronDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-ensure-electron-'));
  tempDirs.push(rootDir);
  const electronDir = path.join(rootDir, 'node_modules', 'electron');
  fs.mkdirSync(electronDir, { recursive: true });
  fs.writeFileSync(path.join(electronDir, 'package.json'), JSON.stringify({ version: '45.4.1' }));
  fs.writeFileSync(path.join(electronDir, 'install.js'), '// stub installer\n');
  return { rootDir, electronDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('scripts/ensure-electron.mjs', () => {
  it('detects missing path.txt, version mismatch, and ready Electron binary accurately', () => {
    const { electronDir } = createFakeRepo();

    // 缺少 path.txt 与 dist/version
    expect(isElectronBinaryReady(electronDir, {})).toMatchObject({
      ready: false,
      reason: 'MISSING_BINARY_METADATA',
    });

    // 仅写入 path.txt 但版本不匹配
    fs.mkdirSync(path.join(electronDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(electronDir, 'path.txt'), 'electron.exe');
    fs.writeFileSync(path.join(electronDir, 'dist', 'version'), 'v44.0.0');
    expect(isElectronBinaryReady(electronDir, {})).toMatchObject({
      ready: false,
      reason: 'VERSION_MISMATCH',
    });

    // 版本一致但可执行文件缺失
    fs.writeFileSync(path.join(electronDir, 'dist', 'version'), 'v45.4.1');
    expect(isElectronBinaryReady(electronDir, {})).toMatchObject({
      ready: false,
      reason: 'MISSING_BINARY_FILE',
    });

    // 二进制存在 → 就绪
    fs.writeFileSync(path.join(electronDir, 'dist', 'electron.exe'), 'fake-exe');
    expect(isElectronBinaryReady(electronDir, {})).toMatchObject({
      ready: true,
      version: '45.4.1',
    });
  });

  it('selects mirror strategy cleanly for custom mirror, CI, and local dev fallback', () => {
    // 1. 显式配置 ELECTRON_MIRROR 时严格尊重用户设置
    expect(
      resolveElectronInstallMirrors({ ELECTRON_MIRROR: 'https://custom.example/electron/' })
    ).toEqual([
      {
        label: '自定义镜像 (https://custom.example/electron/)',
        mirror: 'https://custom.example/electron/',
      },
    ]);

    // 2. CI 环境直接走官方 GitHub 源
    expect(resolveElectronInstallMirrors({ CI: 'true' })).toEqual([
      { label: 'GitHub 官方源 (CI)', mirror: null },
    ]);

    // 3. 本地开发环境优先国内镜像并自动保留官方源回退
    expect(resolveElectronInstallMirrors({})).toEqual([
      {
        label: `国内镜像 (${DEFAULT_CN_ELECTRON_MIRROR})`,
        mirror: DEFAULT_CN_ELECTRON_MIRROR,
      },
      { label: 'GitHub 官方源（回退）', mirror: null },
    ]);
  });

  it('skips installer when binary is already ready, and falls back to official source if mirror attempt fails', () => {
    const { rootDir, electronDir } = createFakeRepo();
    const seenMirrors: Array<string | undefined> = [];

    // 第 1 次（国内镜像）模拟失败，第 2 次（回退官方源）模拟安装成功并写出 path.txt + dist
    const runInstaller = vi.fn((attemptEnv: NodeJS.ProcessEnv) => {
      seenMirrors.push(attemptEnv.ELECTRON_MIRROR);
      if (seenMirrors.length === 1) {
        return { status: 1 };
      }
      fs.mkdirSync(path.join(electronDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(electronDir, 'path.txt'), 'electron.exe');
      fs.writeFileSync(path.join(electronDir, 'dist', 'version'), 'v45.4.1');
      fs.writeFileSync(path.join(electronDir, 'dist', 'electron.exe'), 'exe');
      return { status: 0 };
    });

    const repaired = ensureElectronBinary({ rootDir, env: {}, runInstaller });
    expect(repaired.ok).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(seenMirrors).toEqual([DEFAULT_CN_ELECTRON_MIRROR, undefined]);

    // 已就绪时再次执行直接跳过，不再调用 installer
    const secondRun = ensureElectronBinary({ rootDir, env: {}, runInstaller });
    expect(secondRun.ok).toBe(true);
    expect(secondRun.repaired).toBe(false);
    expect(runInstaller).toHaveBeenCalledTimes(2);
  });
});
