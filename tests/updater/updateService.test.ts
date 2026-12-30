import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME } from '../../src/shared/constants';
import { AppDatabase } from '../../src/main/storage/database';
import { UpdateService } from '../../src/main/updater/updateService';
import {
  getDownloadPaths,
  writeDownloadMeta,
  type FetchLike,
} from '../../src/main/updater/resumableDownloader';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createReleaseJson(version: string, winSize: number, macSize: number) {
  return {
    tag_name: `v${version}`,
    name: `v${version}`,
    body: `## [${version}]\n- 新增自动更新能力\n- 支持断点续传`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T12:00:00Z',
    html_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v${version}`,
    assets: [
      {
        name: `ashare-volpulse-${version}-win-x64.zip`,
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/ashare-volpulse-${version}-win-x64.zip`,
        size: winSize,
      },
      {
        name: `ashare-volpulse-${version}-mac-arm64.dmg`,
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/ashare-volpulse-${version}-mac-arm64.dmg`,
        size: macSize,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/SHA256SUMS.txt`,
        size: 256,
      },
    ],
  };
}

describe('UpdateService end-to-end state machine & persistence', () => {
  const MOCK_WIN_EXEC_PATH = 'D:\\Apps\\ashare-volpulse\\A股能量看板.exe';
  const tempDirs: string[] = [];
  const dbs: AppDatabase[] = [];

  function createEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-update-svc-'));
    tempDirs.push(root);
    const userDataDir = path.join(root, 'userData');
    fs.mkdirSync(userDataDir, { recursive: true });
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbs.push(db);
    return { root, userDataDir, db };
  }

  afterEach(() => {
    vi.useRealTimers();
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('persists autoCheckOnStartup setting in SQLite and respects disabled startup check', async () => {
    const { userDataDir, db } = createEnv();
    const fetchSpy = vi.fn<FetchLike>(async () => new Response('{}', { status: 404 }));

    const svc1 = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 1234,
      startupDelayMs: 10,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });
    expect(svc1.getState().autoCheckOnStartup).toBe(true);
    svc1.setAutoCheckOnStartup(false);
    expect(svc1.getState().autoCheckOnStartup).toBe(false);

    // 重新实例化验证 SQLite 持久化且禁用后不再触发启动检查
    const svc2 = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 1234,
      startupDelayMs: 5,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });
    expect(svc2.getState().autoCheckOnStartup).toBe(false);
    svc2.scheduleStartupCheck();
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchSpy).not.toHaveBeenCalled();

    svc1.dispose();
    svc2.dispose();
  });

  it('completes Windows check -> manual download -> SHA-256 verify -> extract & detached swap -> quit', async () => {
    const { userDataDir, db } = createEnv();
    const zipBytes = Buffer.from('FAKE_ZIP_CONTENT_FOR_V019'.repeat(100));
    const zipSha = sha256Hex(zipBytes);
    const releaseJson = createReleaseJson('0.1.9', zipBytes.length, 5000);
    const shaSumsText = `${zipSha}  ashare-volpulse-0.1.9-win-x64.zip\n`;

    let apiCalls = 0;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes('/releases/latest')) {
        apiCalls += 1;
        if (headers.get('if-none-match') === '"rel-etag-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"rel-etag-1"' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(shaSumsText, { status: 200 });
      }
      if (url.endsWith('.zip')) {
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length), etag: '"zip-etag"' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const beforeQuit = vi.fn();
    const spawnDetached = vi.fn();
    const requestQuit = vi.fn();

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 9876,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
      extractZip: async (_zipPath, stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'A股能量看板.exe'), 'new-exe');
        fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'new-asar');
      },
      beforeQuitForUpdate: beforeQuit,
      spawnDetached,
      requestQuit,
    });

    // 1. 首次检查仅停留在 available，绝不自动下载
    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.phase).toBe('available');
    expect(checked.hasUpdate).toBe(true);
    expect(checked.release?.version).toBe('0.1.9');
    expect(checked.downloadedFilePath).toBeNull();

    // 2. 再次检查命中 ETag 304
    const checkedAgain = await svc.checkForUpdates({ silent: false });
    expect(apiCalls).toBe(2);
    expect(checkedAgain.phase).toBe('available');

    // 3. 用户点击下载并自动完成 SHA-256 校验
    const downloaded = await svc.startDownload();
    expect(downloaded.phase).toBe('ready');
    expect(downloaded.downloadedFilePath).toBeTruthy();
    expect(fs.existsSync(downloaded.downloadedFilePath!)).toBe(true);

    // 4. 点击立即重启更新：预解压校验 -> 先 spawn 脱离脚本 -> 再关服务 -> 请求退出
    const callOrder: string[] = [];
    beforeQuit.mockImplementation(() => callOrder.push('beforeQuit'));
    spawnDetached.mockImplementation(() => callOrder.push('spawnDetached'));

    const applied = await svc.applyInstall();
    expect(applied.phase).toBe('installing');
    expect(callOrder).toEqual(['spawnDetached', 'beforeQuit']);
    expect(spawnDetached.mock.calls[0][0].command.toLowerCase()).toContain('powershell.exe');

    await vi.waitFor(
      () => {
        expect(requestQuit).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000, interval: 20 }
    );
    svc.dispose();
  });

  it('aborts cleanly if cancelled/paused while fetching SHA256SUMS.txt without starting download', async () => {
    const { userDataDir, db } = createEnv();
    const releaseJson = createReleaseJson('0.1.9', 2048, 2048);
    let zipRequested = false;
    let notifyShaSumsRequested!: () => void;
    const shaSumsRequested = new Promise<void>((resolve) => {
      notifyShaSumsRequested = resolve;
    });

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        notifyShaSumsRequested();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url.endsWith('.zip')) {
        zipRequested = true;
      }
      return new Response(null, { status: 404 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 4444,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
    });

    await svc.checkForUpdates({ silent: false });
    const dlPromise = svc.startDownload();
    await shaSumsRequested;
    await svc.cancelDownload();
    const finalState = await dlPromise;

    expect(finalState.phase).toBe('available');
    expect(finalState.error).toBeNull();
    expect(zipRequested).toBe(false);
    svc.dispose();
  });

  it('keeps database/app intact when detached spawn fails and handles ETag 304 for prerelease/null cache', async () => {
    const { userDataDir, db } = createEnv();
    const zipBytes = Buffer.from('READY_ZIP_BYTES'.repeat(50));
    const zipSha = sha256Hex(zipBytes);
    const releaseJson = createReleaseJson('0.1.9', zipBytes.length, 5000);

    // A) 验证 prerelease/null 解析结果命中 304 时不会误报 HTTP 304 错误
    const prereleaseSvc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 5555,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        if (headers.get('if-none-match') === '"pre-etag"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify({ ...releaseJson, prerelease: true }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"pre-etag"' },
        });
      },
    });
    const firstPre = await prereleaseSvc.checkForUpdates({ silent: false });
    expect(firstPre.phase).toBe('up-to-date');
    const secondPre = await prereleaseSvc.checkForUpdates({ silent: false });
    expect(secondPre.phase).toBe('up-to-date');
    expect(secondPre.error).toBeNull();
    prereleaseSvc.dispose();

    // B) 验证 spawnDetached 失败时绝不调用 beforeQuitForUpdate / requestQuit，且保留 ready 态
    const beforeQuit = vi.fn();
    const requestQuit = vi.fn();
    let failCheckNow = false;
    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 6666,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/releases/latest')) {
          if (failCheckNow) throw new Error('network down');
          return new Response(JSON.stringify(releaseJson), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${zipSha}  ashare-volpulse-0.1.9-win-x64.zip\n`, { status: 200 });
        }
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length) },
        });
      },
      extractZip: async (_zipPath, stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'A股能量看板.exe'), 'new-exe');
        fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'new-asar');
      },
      spawnDetached: async () => {
        throw new Error('spawn ENOENT');
      },
      beforeQuitForUpdate: beforeQuit,
      requestQuit,
    });

    await svc.checkForUpdates({ silent: false });
    await svc.startDownload();
    expect(svc.getState().phase).toBe('ready');

    // 已有 ready 包时手动重检断网，应保留 ready 态与文件路径
    failCheckNow = true;
    const recheckErr = await svc.checkForUpdates({ silent: false });
    expect(recheckErr.phase).toBe('ready');
    expect(recheckErr.downloadedFilePath).toBeTruthy();
    expect(recheckErr.error).toContain('network down');

    // spawn 失败时不关库、不退出、回退 ready 并展示错误
    const applyRes = await svc.applyInstall();
    expect(applyRes.phase).toBe('ready');
    expect(applyRes.error).toContain('spawn ENOENT');
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(requestQuit).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('restores paused partial download state across restarts and handles macOS M1 DMG open flow', async () => {
    const { userDataDir, db } = createEnv();
    const dmgBytes = Buffer.from('MACOS_DMG_BYTES_0123456789'.repeat(80));
    const dmgSha = sha256Hex(dmgBytes);
    const releaseJson = createReleaseJson('0.1.9', 5000, dmgBytes.length);
    const shaSumsText = `${dmgSha}  ashare-volpulse-0.1.9-mac-arm64.dmg\n`;

    // 模拟上次退出前留下了一半 .part 文件
    const versionDir = path.join(userDataDir, UPDATE_CACHE_DIRNAME, '0.1.9');
    fs.mkdirSync(versionDir, { recursive: true });
    const assetName = 'ashare-volpulse-0.1.9-mac-arm64.dmg';
    const { partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    const half = Math.floor(dmgBytes.length / 2);
    fs.writeFileSync(partPath, dmgBytes.subarray(0, half));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: releaseJson.assets[1].browser_download_url,
      etag: '"dmg-etag"',
      lastModified: null,
      totalBytes: dmgBytes.length,
      expectedSha256: dmgSha,
      verified: false,
      updatedAt: Date.now(),
    });

    const openPath = vi.fn(async () => '');
    const requestQuit = vi.fn();

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(shaSumsText, { status: 200 });
      }
      if (url.endsWith('.dmg')) {
        expect(headers.get('range')).toBe(`bytes=${half}-`);
        return new Response(dmgBytes.subarray(half), {
          status: 206,
          headers: {
            'content-range': `bytes ${half}-${dmgBytes.length - 1}/${dmgBytes.length}`,
            'content-length': String(dmgBytes.length - half),
          },
        });
      }
      return new Response(null, { status: 404 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      pid: 2222,
      fetchImpl: fetchMock,
      openPath,
      requestQuit,
    });

    // 重启检查后应自动识别到可续传进度
    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.strategy).toBe('mac-dmg-open');
    expect(checked.phase).toBe('paused');
    expect(checked.progress?.receivedBytes).toBe(half);

    // 继续下载并校验完成
    const ready = await svc.startDownload();
    expect(ready.phase).toBe('ready');

    // macOS M1：点击安装仅打开 .dmg 并返回拖放指引，不退出不替换 .app
    const opened = await svc.applyInstall();
    expect(openPath).toHaveBeenCalledWith(ready.downloadedFilePath);
    expect(opened.macInstallGuidance).toContain('Applications');
    expect(requestQuit).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('loads and dismisses previous Windows apply rollback error report', () => {
    const { userDataDir, db } = createEnv();
    const errPath = path.join(userDataDir, UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME);
    fs.mkdirSync(path.dirname(errPath), { recursive: true });
    fs.writeFileSync(
      errPath,
      JSON.stringify({ version: '0.1.9', message: '文件被占用，已回滚旧版本' }),
      'utf8'
    );

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 3333,
      skipInstallWriteProbeForTest: true,
    });

    expect(svc.getState().lastApplyFailureMessage).toContain('0.1.9');
    expect(svc.getState().lastApplyFailureMessage).toContain('已回滚旧版本');

    const cleared = svc.dismissLastError();
    expect(cleared.lastApplyFailureMessage).toBeNull();
    expect(fs.existsSync(errPath)).toBe(false);
    svc.dispose();
  });

  it('re-verifies SHA-256 before applyInstall after restart and blocks tampered Windows/macOS packages while purging corrupted cache', async () => {
    const { userDataDir, db } = createEnv();
    const originalZip = Buffer.from('AUTHENTIC_WINDOWS_ZIP_PAYLOAD_022'.repeat(60));
    const originalZipSha = sha256Hex(originalZip);
    const tamperedZip = Buffer.from('TAMPERED__WINDOWS_ZIP_PAYLOAD_022'.repeat(60)); // 同等字节长度！
    expect(tamperedZip.length).toBe(originalZip.length);

    const releaseJson = createReleaseJson('0.2.2', originalZip.length, originalZip.length);
    const shaSumsText = [
      `${originalZipSha}  ashare-volpulse-0.2.2-win-x64.zip`,
      `${originalZipSha}  ashare-volpulse-0.2.2-mac-arm64.dmg`,
    ].join('\n');

    // 预置跨重启缓存：download-state.json 标记 verified=true 且文件大小完全一致，但字节已被外部篡改
    const versionDir = path.join(userDataDir, UPDATE_CACHE_DIRNAME, '0.2.2');
    fs.mkdirSync(versionDir, { recursive: true });
    const winAssetName = 'ashare-volpulse-0.2.2-win-x64.zip';
    const { finalPath: winFinalPath, metaPath } = getDownloadPaths(versionDir, winAssetName);
    fs.writeFileSync(winFinalPath, tamperedZip);
    writeDownloadMeta(metaPath, {
      version: '0.2.2',
      assetName: winAssetName,
      downloadUrl: releaseJson.assets[0].browser_download_url,
      etag: '"win-etag"',
      lastModified: null,
      totalBytes: originalZip.length,
      expectedSha256: originalZipSha,
      verified: true,
      updatedAt: Date.now(),
    });

    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(shaSumsText, { status: 200 });
      }
      return new Response(null, { status: 404 });
    };

    const extractZip = vi.fn();
    const spawnDetached = vi.fn();
    const beforeQuit = vi.fn();
    const requestQuit = vi.fn();

    const winSvc = new UpdateService({
      database: db,
      currentVersion: '0.2.1',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      pid: 7777,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
      extractZip,
      spawnDetached,
      beforeQuitForUpdate: beforeQuit,
      requestQuit,
    });

    // 重启检查后恢复为 ready 态
    const checkedWin = await winSvc.checkForUpdates({ silent: false });
    expect(checkedWin.phase).toBe('ready');

    // 点击安装时二次 SHA-256 复验必须拦截篡改包、清理缓存并进入 error 态
    const appliedWin = await winSvc.applyInstall();
    expect(appliedWin.phase).toBe('error');
    expect(appliedWin.downloadedFilePath).toBeNull();
    expect(appliedWin.error).toContain('SHA-256');
    expect(fs.existsSync(winFinalPath)).toBe(false);
    expect(fs.existsSync(metaPath)).toBe(false);
    expect(extractZip).not.toHaveBeenCalled();
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(requestQuit).not.toHaveBeenCalled();
    winSvc.dispose();

    // 同样验证 macOS 跨重启恢复的 .dmg 若被篡改，applyInstall 严禁调用 openPath
    const macAssetName = 'ashare-volpulse-0.2.2-mac-arm64.dmg';
    const { finalPath: macFinalPath, metaPath: macMetaPath } = getDownloadPaths(
      versionDir,
      macAssetName
    );
    fs.writeFileSync(macFinalPath, tamperedZip);
    writeDownloadMeta(macMetaPath, {
      version: '0.2.2',
      assetName: macAssetName,
      downloadUrl: releaseJson.assets[1].browser_download_url,
      etag: '"mac-etag"',
      lastModified: null,
      totalBytes: originalZip.length,
      expectedSha256: originalZipSha,
      verified: true,
      updatedAt: Date.now(),
    });

    const openPath = vi.fn(async () => '');
    const macSvc = new UpdateService({
      database: db,
      currentVersion: '0.2.1',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      pid: 7778,
      fetchImpl: fetchMock,
      openPath,
    });
    const checkedMac = await macSvc.checkForUpdates({ silent: false });
    expect(checkedMac.phase).toBe('ready');
    const appliedMac = await macSvc.applyInstall();
    expect(appliedMac.phase).toBe('error');
    expect(appliedMac.downloadedFilePath).toBeNull();
    expect(fs.existsSync(macFinalPath)).toBe(false);
    expect(openPath).not.toHaveBeenCalled();
    macSvc.dispose();
  });
});
