import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AUTO_CHECK_UPDATE,
  GITHUB_LATEST_RELEASE_API_URL,
  SETTING_AUTO_CHECK_UPDATE,
  UPDATE_CACHE_DIRNAME,
  UPDATE_LAST_ERROR_FILENAME,
} from '../../shared/constants';
import type {
  ReleaseUpdateInfo,
  UpdateDownloadProgress,
  UpdatePhase,
  UpdatePlatformStrategy,
  UpdateState,
} from '../../shared/types';
import {
  isNewerVersion,
  isSafeExternalHttpsUrl,
  parseGitHubRelease,
  parseSha256Sums,
  resolvePlatformStrategy,
} from './releaseUtils';
import {
  ResumableDownloadTask,
  computeFileSha256,
  getDownloadPaths,
  inspectCachedDownload,
  type FetchLike,
} from './resumableDownloader';
import {
  buildWindowsSwapCommand,
  checkWindowsInstallEligibility,
  extractWindowsZipToStaging,
  validateWindowsStagingDir,
  type DetachedSpawnCommand,
} from './windowsUpdater';

export interface UpdateSettingsStoreLike {
  getSetting<T = unknown>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

export interface UpdateServiceOptions {
  database: UpdateSettingsStoreLike;
  currentVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  execPath: string;
  userDataDir: string;
  pid: number;
  apiUrl?: string;
  startupDelayMs?: number;
  fetchImpl?: FetchLike;
  allowInsecureHttpForTest?: boolean;
  skipInstallWriteProbeForTest?: boolean;
  extractZip?: (zipPath: string, stagingDir: string) => Promise<void>;
  spawnDetached?: (cmd: DetachedSpawnCommand) => void | Promise<void>;
  openPath?: (targetPath: string) => Promise<string>;
  showItemInFolder?: (targetPath: string) => void;
  beforeQuitForUpdate?: () => void | Promise<void>;
  requestQuit?: () => void;
  onStateChange?: (state: UpdateState) => void;
}

interface LastApplyErrorRecord {
  version?: string;
  message?: string;
  timestamp?: number;
}

const DEFAULT_STARTUP_DELAY_MS = 4000;
const API_REQUEST_TIMEOUT_MS = 12_000;
const MAC_DMG_GUIDANCE =
  '已打开安装包 (.dmg)，请将「A股能量看板」拖入「应用程序 (Applications)」文件夹完成覆盖替换，然后重新启动应用。';

function defaultSpawnDetached(cmd: DetachedSpawnCommand): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd.command, cmd.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    const onError = (err: Error) => {
      child.removeListener('spawn', onSpawn);
      reject(err);
    };
    const onSpawn = () => {
      child.removeListener('error', onError);
      // 绑定兜底 error 监听，防止后续异步错误冒泡为主进程未捕获异常
      child.on('error', () => {});
      child.unref();
      resolve();
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });
}

function isBusyPhase(phase: UpdatePhase): boolean {
  return (
    phase === 'checking' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'extracting' ||
    phase === 'installing'
  );
}

function sanitizeVersionDirName(version: string): string {
  return version.replace(/[^0-9A-Za-z._-]/g, '_');
}

/**
 * 主进程应用更新服务：
 * - 管理 GitHub Release 静默/手动检查与 ETag 缓存
 * - 管理 HTTP Range 断点续传下载、暂停/恢复/取消与 SHA-256 校验
 * - Windows 端执行预解压校验与脱离主进程的安全替换/回滚；macOS 端执行 M1 策略打开 .dmg
 */
export class UpdateService {
  private readonly opts: UpdateServiceOptions;
  private readonly strategy: UpdatePlatformStrategy;
  private readonly fetchImpl: FetchLike;
  private readonly apiUrl: string;
  private readonly updatesRootDir: string;
  private readonly lastErrorPath: string;

  private state: UpdateState;
  private activeTask: ResumableDownloadTask | null = null;
  private preDownloadAbortController: AbortController | null = null;
  private preDownloadIntent: 'none' | 'pause' | 'cancel' = 'none';
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReleaseEtag: string | null = null;
  private hasCachedRelease = false;
  private lastCachedRelease: ReleaseUpdateInfo | null = null;
  /** 本次运行周期内已从远端 SHA256SUMS.txt 核验过的 `${version}:${assetName}`，跨重启初始为 null */
  private verifiedSha256SumsAssetKey: string | null = null;
  private disposed = false;

  constructor(options: UpdateServiceOptions) {
    this.opts = options;
    this.strategy = resolvePlatformStrategy(options.platform, options.arch);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.apiUrl = options.apiUrl ?? GITHUB_LATEST_RELEASE_API_URL;
    this.updatesRootDir = path.join(options.userDataDir, UPDATE_CACHE_DIRNAME);
    this.lastErrorPath = path.join(this.updatesRootDir, UPDATE_LAST_ERROR_FILENAME);

    const storedAutoCheck = options.database.getSetting<unknown>(SETTING_AUTO_CHECK_UPDATE);
    const autoCheckOnStartup =
      typeof storedAutoCheck === 'boolean' ? storedAutoCheck : DEFAULT_AUTO_CHECK_UPDATE;

    const installCheck = this.evaluateInstallCapability();

    this.state = {
      currentVersion: options.currentVersion,
      platform: options.platform,
      arch: options.arch,
      isDev: !options.isPackaged,
      strategy: this.strategy,
      autoCheckOnStartup,
      phase: 'idle',
      hasUpdate: false,
      release: null,
      progress: null,
      downloadedFilePath: null,
      lastCheckedAt: null,
      error: null,
      canInstall: installCheck.canInstall,
      installBlockedReason: installCheck.reason,
      macInstallGuidance: null,
      lastApplyFailureMessage: this.readLastApplyFailureMessage(),
    };
  }

  getState(): UpdateState {
    return {
      ...this.state,
      release: this.state.release
        ? {
            ...this.state.release,
            asset: this.state.release.asset ? { ...this.state.release.asset } : null,
          }
        : null,
      progress: this.state.progress ? { ...this.state.progress } : null,
    };
  }

  /** 启动时按配置延迟静默检查更新（不主动弹窗或发系统通知） */
  scheduleStartupCheck(): void {
    if (this.disposed || !this.state.autoCheckOnStartup) return;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    const delayMs = this.opts.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed || !this.state.autoCheckOnStartup) return;
      void this.checkForUpdates({ silent: true }).catch(() => {});
    }, Math.max(0, delayMs));
  }

  setAutoCheckOnStartup(enabled: boolean): UpdateState {
    const normalized = Boolean(enabled);
    this.opts.database.setSetting(SETTING_AUTO_CHECK_UPDATE, normalized);
    if (!normalized && this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.patchState({ autoCheckOnStartup: normalized });
    return this.getState();
  }

  dismissLastError(): UpdateState {
    try {
      if (fs.existsSync(this.lastErrorPath)) {
        fs.unlinkSync(this.lastErrorPath);
      }
    } catch {
      // 忽略清理异常
    }
    this.patchState({ lastApplyFailureMessage: null });
    return this.getState();
  }

  /** 查询最新正式 GitHub Release 并同步本地缓存续传状态 */
  async checkForUpdates(options?: { silent?: boolean }): Promise<UpdateState> {
    if (this.disposed || isBusyPhase(this.state.phase)) {
      return this.getState();
    }

    const prevState = this.state;
    this.patchState({
      phase: 'checking',
      error: null,
      macInstallGuidance: null,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ashare-volpulse/${this.opts.currentVersion}`,
      };
      if (this.lastReleaseEtag && this.hasCachedRelease) {
        headers['If-None-Match'] = this.lastReleaseEtag;
      }

      const response = await this.fetchImpl(this.apiUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      let parsedRelease: ReleaseUpdateInfo | null = null;
      if (response.status === 304 && this.hasCachedRelease) {
        parsedRelease = this.lastCachedRelease;
      } else if (response.status === 404) {
        this.patchState({
          phase: 'up-to-date',
          hasUpdate: false,
          release: null,
          progress: null,
          downloadedFilePath: null,
          lastCheckedAt: Date.now(),
          error: null,
        });
        return this.getState();
      } else if (response.status === 403 || response.status === 429) {
        throw new Error('GitHub API 请求频率受限，请稍后再试。');
      } else if (!response.ok) {
        throw new Error(`检查更新失败（GitHub API HTTP ${response.status}）`);
      } else {
        const json: unknown = await response.json();
        parsedRelease = parseGitHubRelease(json, this.opts.platform, this.opts.arch);
        const respEtag = response.headers.get('etag');
        if (respEtag?.trim()) {
          this.lastReleaseEtag = respEtag.trim();
          this.hasCachedRelease = true;
          this.lastCachedRelease = parsedRelease;
        }
      }

      const checkedAt = Date.now();
      if (!parsedRelease || !isNewerVersion(parsedRelease.version, this.opts.currentVersion)) {
        this.cleanupStaleVersionDirs(null);
        this.patchState({
          phase: 'up-to-date',
          hasUpdate: false,
          release: null,
          progress: null,
          downloadedFilePath: null,
          lastCheckedAt: checkedAt,
          error: null,
        });
        return this.getState();
      }

      this.cleanupStaleVersionDirs(parsedRelease.version);

      const versionDir = this.getVersionCacheDir(parsedRelease.version);
      const installCheck = this.evaluateInstallCapability();

      if (parsedRelease.asset) {
        const cached = inspectCachedDownload({
          targetDir: versionDir,
          version: parsedRelease.version,
          assetName: parsedRelease.asset.name,
          expectedSize: parsedRelease.asset.size,
        });

        if (cached.status === 'ready') {
          this.patchState({
            phase: 'ready',
            hasUpdate: true,
            release: {
              ...parsedRelease,
              asset: {
                ...parsedRelease.asset,
                sha256: cached.meta.expectedSha256 ?? parsedRelease.asset.sha256,
              },
            },
            progress: {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent: 100,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            },
            downloadedFilePath: cached.filePath,
            lastCheckedAt: checkedAt,
            error: null,
            canInstall: installCheck.canInstall,
            installBlockedReason: installCheck.reason,
          });
          return this.getState();
        }

        if (cached.status === 'paused') {
          const percent =
            cached.totalBytes && cached.totalBytes > 0
              ? Math.min(100, Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10)
              : null;
          this.patchState({
            phase: 'paused',
            hasUpdate: true,
            release: {
              ...parsedRelease,
              asset: {
                ...parsedRelease.asset,
                sha256: cached.meta?.expectedSha256 ?? parsedRelease.asset.sha256,
              },
            },
            progress: {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            },
            downloadedFilePath: null,
            lastCheckedAt: checkedAt,
            error: null,
            canInstall: installCheck.canInstall,
            installBlockedReason: installCheck.reason,
          });
          return this.getState();
        }
      }

      this.patchState({
        phase: 'available',
        hasUpdate: true,
        release: parsedRelease,
        progress: null,
        downloadedFilePath: null,
        lastCheckedAt: checkedAt,
        error: null,
        canInstall: installCheck.canInstall,
        installBlockedReason: installCheck.reason,
      });
      return this.getState();
    } catch (err: unknown) {
      const errMsg = this.formatNetworkError(err);
      if (prevState.hasUpdate && prevState.release) {
        // 已有新版本状态（如 ready / paused / available）时检查失败不覆盖已有阶段与操作按钮
        this.patchState({
          phase: prevState.phase,
          error: options?.silent ? prevState.error : errMsg,
        });
      } else if (options?.silent) {
        this.patchState({
          phase: 'idle',
          lastCheckedAt: prevState.lastCheckedAt,
          error: errMsg,
        });
      } else {
        this.patchState({
          phase: 'error',
          lastCheckedAt: Date.now(),
          error: errMsg,
        });
      }
      return this.getState();
    } finally {
      clearTimeout(timer);
    }
  }

  /** 开始或恢复断点续传下载，下载完成后自动拉取 SHA256SUMS.txt 校验 */
  async startDownload(): Promise<UpdateState> {
    if (this.disposed || isBusyPhase(this.state.phase)) {
      return this.getState();
    }
    const release = this.state.release;
    if (!this.state.hasUpdate || !release) {
      this.patchState({ phase: 'error', error: '当前没有可下载的新版本，请先检查更新。' });
      return this.getState();
    }
    if (!release.asset) {
      this.patchState({
        phase: 'available',
        error: `新版本 v${release.version} 暂未提供当前平台（${this.opts.platform}/${this.opts.arch}）的安装包，请前往 GitHub Release 页面查看。`,
      });
      return this.getState();
    }

    const asset = release.asset;
    const versionDir = this.getVersionCacheDir(release.version);

    const initialProgress: UpdateDownloadProgress = this.state.progress ?? {
      receivedBytes: 0,
      totalBytes: asset.size > 0 ? asset.size : null,
      percent: 0,
      bytesPerSecond: 0,
      resumedFromBytes: 0,
    };

    this.preDownloadIntent = 'none';
    this.patchState({
      phase: 'downloading',
      error: null,
      macInstallGuidance: null,
      progress: initialProgress,
    });

    try {
      let expectedSha256 = asset.sha256;
      const assetKey = `${release.version}:${asset.name}`;
      if (!expectedSha256 || this.verifiedSha256SumsAssetKey !== assetKey) {
        const preController = new AbortController();
        this.preDownloadAbortController = preController;
        try {
          expectedSha256 = await this.resolveExpectedSha256(asset, preController.signal);
          this.verifiedSha256SumsAssetKey = assetKey;
        } finally {
          if (this.preDownloadAbortController === preController) {
            this.preDownloadAbortController = null;
          }
        }
      }

      // 在拉取 SHA256SUMS.txt 期间若用户触发了暂停/取消或应用正在销毁，立即收敛且不再启动下载任务
      if (this.disposed || this.preDownloadIntent !== 'none') {
        return this.settlePreDownloadInterruption(versionDir, release.version, asset.name, asset.size);
      }

      if (this.state.release?.asset && this.state.release.version === release.version) {
        this.patchState({
          release: {
            ...this.state.release,
            asset: { ...this.state.release.asset, sha256: expectedSha256 },
          },
        });
      }

      const task = new ResumableDownloadTask({
        targetDir: versionDir,
        version: release.version,
        assetName: asset.name,
        downloadUrl: asset.downloadUrl,
        expectedSize: asset.size,
        expectedSha256,
        userAgent: `ashare-volpulse/${this.opts.currentVersion}`,
        fetchImpl: this.fetchImpl,
        allowInsecureHttpForTest: this.opts.allowInsecureHttpForTest,
        onProgress: (progress) => {
          if (this.activeTask !== task) return;
          this.patchState({
            phase: 'downloading',
            progress,
          });
        },
        onVerifying: () => {
          if (this.activeTask !== task) return;
          this.patchState({ phase: 'verifying' });
        },
      });
      this.activeTask = task;

      const result = await task.start();
      if (this.activeTask === task) {
        this.activeTask = null;
      }

      if (result.status === 'paused') {
        const percent =
          result.totalBytes && result.totalBytes > 0
            ? Math.min(100, Math.round((result.receivedBytes / result.totalBytes) * 1000) / 10)
            : null;
        this.patchState({
          phase: 'paused',
          progress: {
            receivedBytes: result.receivedBytes,
            totalBytes: result.totalBytes,
            percent,
            bytesPerSecond: 0,
            resumedFromBytes: result.receivedBytes,
          },
          error: null,
        });
      } else if (result.status === 'cancelled') {
        this.patchState({
          phase: 'available',
          progress: null,
          downloadedFilePath: null,
          error: null,
        });
      } else if (result.status === 'completed' && result.filePath) {
        const installCheck = this.evaluateInstallCapability();
        this.patchState({
          phase: 'ready',
          progress: {
            receivedBytes: result.receivedBytes,
            totalBytes: result.totalBytes ?? result.receivedBytes,
            percent: 100,
            bytesPerSecond: 0,
            resumedFromBytes: initialProgress.resumedFromBytes,
          },
          downloadedFilePath: result.filePath,
          error: null,
          canInstall: installCheck.canInstall,
          installBlockedReason: installCheck.reason,
        });
      }
      return this.getState();
    } catch (err: unknown) {
      this.activeTask = null;
      this.preDownloadAbortController = null;

      if (this.disposed || this.preDownloadIntent !== 'none') {
        return this.settlePreDownloadInterruption(versionDir, release.version, asset.name, asset.size);
      }

      const errMsg = this.formatNetworkError(err);
      const cached = inspectCachedDownload({
        targetDir: versionDir,
        version: release.version,
        assetName: asset.name,
        expectedSize: asset.size,
      });
      const progress: UpdateDownloadProgress | null =
        cached.status === 'paused'
          ? {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent:
                cached.totalBytes && cached.totalBytes > 0
                  ? Math.min(
                      100,
                      Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10
                    )
                  : null,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            }
          : null;

      this.patchState({
        phase: 'error',
        progress,
        downloadedFilePath: null,
        error: errMsg,
      });
      return this.getState();
    }
  }

  async pauseDownload(): Promise<UpdateState> {
    if (this.preDownloadAbortController) {
      this.preDownloadIntent = 'pause';
      this.preDownloadAbortController.abort();
    }
    if (this.activeTask) {
      await this.activeTask.pause();
    }
    return this.getState();
  }

  async cancelDownload(): Promise<UpdateState> {
    if (this.preDownloadAbortController) {
      this.preDownloadIntent = 'cancel';
      this.preDownloadAbortController.abort();
    }
    if (this.activeTask) {
      await this.activeTask.cancel();
      this.activeTask = null;
    } else if (this.state.release?.asset) {
      this.cleanupPartialFiles(this.state.release.version, this.state.release.asset.name);
    }

    if (this.state.hasUpdate && this.state.release) {
      this.patchState({
        phase: 'available',
        progress: null,
        downloadedFilePath: null,
        error: null,
        macInstallGuidance: null,
      });
    }
    return this.getState();
  }

  /**
   * 应用已校验安装包：
   * - Windows：预解压并校验关键文件 -> 校验安装目录可写与非开发态 -> 先成功拉起脱离脚本（其首步等待主进程退出）-> 再关库并退出
   * - macOS（M1）：打开已校验 .dmg 并展示拖入 /Applications 指引
   */
  async applyInstall(): Promise<UpdateState> {
    if (this.state.phase !== 'ready' || !this.state.downloadedFilePath || !this.state.release) {
      this.patchState({
        error: '安装包尚未下载校验完成，无法执行安装。',
      });
      return this.getState();
    }

    const release = this.state.release;
    const asset = release.asset;
    const filePath = this.state.downloadedFilePath;
    if (!asset) {
      this.patchState({
        phase: 'error',
        downloadedFilePath: null,
        progress: null,
        error: '缺少安装包校验元数据，请重新检查更新并下载。',
      });
      return this.getState();
    }

    // 安装前强制执行二次完整性复验（防跨重启 TOCTOU / 磁盘损坏 / 外部篡改 / 远端同版本资产重传）
    this.patchState({
      phase: 'verifying',
      error: null,
      macInstallGuidance: null,
    });

    const preInstallVerify = await this.verifyCachedPackageBeforeInstall(release, filePath);
    if (!preInstallVerify.ok) {
      if (preInstallVerify.purgeCache) {
        this.cleanupCachedAssetFiles(release.version, asset.name);
        this.verifiedSha256SumsAssetKey = null;
        this.patchState({
          phase: 'error',
          downloadedFilePath: null,
          progress: null,
          error: preInstallVerify.error,
        });
      } else {
        this.patchState({
          phase: 'error',
          error: preInstallVerify.error,
        });
      }
      return this.getState();
    }

    if (this.strategy === 'mac-dmg-open') {
      const openPathFn = this.opts.openPath;
      if (!openPathFn) {
        this.patchState({ phase: 'ready', error: '当前环境未挂载系统文件打开能力。' });
        return this.getState();
      }
      const openErr = await openPathFn(filePath);
      if (openErr) {
        this.patchState({
          phase: 'ready',
          error: `打开安装包失败：${openErr}`,
        });
      } else {
        this.patchState({
          phase: 'ready',
          error: null,
          macInstallGuidance: MAC_DMG_GUIDANCE,
        });
      }
      return this.getState();
    }

    if (this.strategy !== 'win-auto-replace') {
      this.patchState({
        phase: 'ready',
        error: '当前运行平台暂不支持应用内自动替换，请手动安装下载包。',
      });
      return this.getState();
    }

    const eligibility = checkWindowsInstallEligibility({
      platform: this.opts.platform,
      isPackaged: this.opts.isPackaged,
      execPath: this.opts.execPath,
      userDataDir: this.opts.userDataDir,
      skipWriteProbe: this.opts.skipInstallWriteProbeForTest,
    });

    if (!eligibility.eligible || !eligibility.installDir) {
      this.patchState({
        phase: 'ready',
        canInstall: false,
        installBlockedReason: eligibility.reason,
        error: eligibility.reason,
      });
      return this.getState();
    }

    const versionDir = this.getVersionCacheDir(this.state.release.version);
    const stagingDir = path.join(versionDir, 'staging');
    const backupDir = path.join(
      this.updatesRootDir,
      `backup-${sanitizeVersionDirName(this.opts.currentVersion)}-${this.opts.pid}`
    );

    this.patchState({
      phase: 'extracting',
      error: null,
    });

    let swapCmd: DetachedSpawnCommand;
    try {
      const extractFn = this.opts.extractZip ?? extractWindowsZipToStaging;
      await extractFn(filePath, stagingDir);

      const validation = validateWindowsStagingDir(stagingDir, eligibility.exeName);
      if (!validation.valid || !validation.payloadDir) {
        this.patchState({
          phase: 'error',
          error: validation.reason ?? '解压后的更新包校验失败。',
        });
        return this.getState();
      }

      swapCmd = buildWindowsSwapCommand({
        pid: this.opts.pid,
        installDir: eligibility.installDir,
        stagingPayloadDir: validation.payloadDir,
        exeName: eligibility.exeName,
        backupDir,
        cleanupDir: versionDir,
        errorReportPath: this.lastErrorPath,
        targetVersion: this.state.release.version,
      });

      // 关键：先确认脱离替换子进程已成功 spawn（脚本首步会等待当前 PID 退出，不会提前动文件），
      // 若 spawn 失败（例如找不到 PowerShell），主进程数据库与托盘仍完好无损，可安全退回 ready 态。
      const spawnFn = this.opts.spawnDetached ?? defaultSpawnDetached;
      await spawnFn(swapCmd);
    } catch (err: unknown) {
      this.patchState({
        phase: 'ready',
        error: `解压或启动更新脚本失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return this.getState();
    }

    // 进入不可逆退出阶段：关闭数据库/托盘/调度器并请求退出，释放全部文件锁供外部脚本替换
    this.patchState({
      phase: 'installing',
      error: null,
    });

    try {
      await this.opts.beforeQuitForUpdate?.();
    } finally {
      setTimeout(() => {
        this.opts.requestQuit?.();
      }, 150);
    }

    return this.getState();
  }

  /** 在资源管理器/Finder 中定位已下载的安装包或更新缓存目录 */
  async openDownloadFolder(): Promise<boolean> {
    if (this.state.downloadedFilePath && fs.existsSync(this.state.downloadedFilePath)) {
      if (this.opts.showItemInFolder) {
        this.opts.showItemInFolder(this.state.downloadedFilePath);
        return true;
      }
    }
    if (this.state.release) {
      const versionDir = this.getVersionCacheDir(this.state.release.version);
      if (fs.existsSync(versionDir) && this.opts.openPath) {
        const err = await this.opts.openPath(versionDir);
        return !err;
      }
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.preDownloadAbortController) {
      this.preDownloadIntent = 'pause';
      this.preDownloadAbortController.abort();
      this.preDownloadAbortController = null;
    }
    if (this.activeTask) {
      void this.activeTask.pause().catch(() => {});
      this.activeTask = null;
    }
  }

  private settlePreDownloadInterruption(
    versionDir: string,
    version: string,
    assetName: string,
    expectedSize: number
  ): UpdateState {
    const intent = this.preDownloadIntent;
    this.preDownloadIntent = 'none';

    if (intent === 'cancel') {
      this.cleanupPartialFiles(version, assetName);
      this.patchState({
        phase: 'available',
        progress: null,
        downloadedFilePath: null,
        error: null,
      });
      return this.getState();
    }

    const cached = inspectCachedDownload({
      targetDir: versionDir,
      version,
      assetName,
      expectedSize,
    });
    if (cached.status === 'paused') {
      const percent =
        cached.totalBytes && cached.totalBytes > 0
          ? Math.min(100, Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10)
          : null;
      this.patchState({
        phase: 'paused',
        progress: {
          receivedBytes: cached.receivedBytes,
          totalBytes: cached.totalBytes,
          percent,
          bytesPerSecond: 0,
          resumedFromBytes: cached.receivedBytes,
        },
        error: null,
      });
    } else {
      this.patchState({
        phase: 'available',
        progress: null,
        error: null,
      });
    }
    return this.getState();
  }

  private cleanupPartialFiles(version: string, assetName: string): void {
    const versionDir = this.getVersionCacheDir(version);
    const { partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // 忽略清理异常
    }
  }

  private cleanupCachedAssetFiles(version: string, assetName: string): void {
    const versionDir = this.getVersionCacheDir(version);
    const { finalPath, partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    try {
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // 忽略清理异常
    }
  }

  private async verifyCachedPackageBeforeInstall(
    release: ReleaseUpdateInfo,
    filePath: string
  ): Promise<{ ok: true } | { ok: false; error: string; purgeCache: boolean }> {
    const asset = release.asset;
    if (!asset) {
      return {
        ok: false,
        error: '缺少目标平台安装包元数据，请重新检查更新。',
        purgeCache: true,
      };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return {
        ok: false,
        error: '本地已下载安装包不存在，请重新下载。',
        purgeCache: true,
      };
    }

    if (!stat.isFile() || stat.size <= 0) {
      return {
        ok: false,
        error: '本地安装包文件异常，已清理损坏缓存，请重新下载。',
        purgeCache: true,
      };
    }

    if (asset.size > 0 && stat.size !== asset.size) {
      return {
        ok: false,
        error: `安装包大小不符（本地 ${stat.size} 字节，预期 ${asset.size} 字节），已清理损坏缓存，请重新下载。`,
        purgeCache: true,
      };
    }

    const assetKey = `${release.version}:${asset.name}`;
    let expectedSha256 = asset.sha256?.trim().toLowerCase() ?? null;
    if (
      this.verifiedSha256SumsAssetKey !== assetKey ||
      !expectedSha256 ||
      !/^[0-9a-f]{64}$/.test(expectedSha256)
    ) {
      try {
        expectedSha256 = (await this.resolveExpectedSha256(asset)).trim().toLowerCase();
        this.verifiedSha256SumsAssetKey = assetKey;
        if (this.state.release?.asset && this.state.release.version === release.version) {
          this.patchState({
            release: {
              ...this.state.release,
              asset: { ...this.state.release.asset, sha256: expectedSha256 },
            },
          });
        }
      } catch (err: unknown) {
        return {
          ok: false,
          error: `安装前核对 SHA256SUMS.txt 失败：${this.formatNetworkError(err)}`,
          purgeCache: false,
        };
      }
    }

    let actualSha256: string;
    try {
      actualSha256 = await computeFileSha256(filePath);
    } catch (err: unknown) {
      return {
        ok: false,
        error: `读取本地安装包失败：${err instanceof Error ? err.message : String(err)}`,
        purgeCache: true,
      };
    }

    if (actualSha256 !== expectedSha256) {
      return {
        ok: false,
        error: '安装包安装前 SHA-256 校验失败（文件已损坏或被修改），已清理损坏缓存，请重新下载。',
        purgeCache: true,
      };
    }

    return { ok: true };
  }

  private getVersionCacheDir(version: string): string {
    return path.join(this.updatesRootDir, sanitizeVersionDirName(version));
  }

  private evaluateInstallCapability(): { canInstall: boolean; reason: string | null } {
    if (this.strategy === 'mac-dmg-open') {
      return { canInstall: true, reason: null };
    }
    if (this.strategy === 'win-auto-replace') {
      const check = checkWindowsInstallEligibility({
        platform: this.opts.platform,
        isPackaged: this.opts.isPackaged,
        execPath: this.opts.execPath,
        userDataDir: this.opts.userDataDir,
        skipWriteProbe: this.opts.skipInstallWriteProbeForTest,
      });
      return { canInstall: check.eligible, reason: check.reason };
    }
    return {
      canInstall: false,
      reason: `当前平台（${this.opts.platform}/${this.opts.arch}）暂不支持应用内安装。`,
    };
  }

  private readLastApplyFailureMessage(): string | null {
    try {
      if (!fs.existsSync(this.lastErrorPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.lastErrorPath, 'utf8')) as LastApplyErrorRecord;
      if (parsed && typeof parsed.message === 'string' && parsed.message.trim()) {
        const verPrefix = parsed.version ? `升级至 v${parsed.version} 失败：` : '上次更新失败：';
        return `${verPrefix}${parsed.message.trim()}`;
      }
    } catch {
      // 忽略损坏的错误文件
    }
    return null;
  }

  private cleanupStaleVersionDirs(keepVersion: string | null): void {
    try {
      if (!fs.existsSync(this.updatesRootDir)) return;
      const keepName = keepVersion ? sanitizeVersionDirName(keepVersion) : null;
      const currentPidSuffix = `-${this.opts.pid}`;
      for (const entry of fs.readdirSync(this.updatesRootDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (keepName && entry.name === keepName) continue;
        // 保留当前进程自己的备份目录（若有），但清理历史进程遗留的旧版本与残留备份目录
        if (entry.name.startsWith('backup-') && entry.name.endsWith(currentPidSuffix)) {
          continue;
        }
        fs.rmSync(path.join(this.updatesRootDir, entry.name), { recursive: true, force: true });
      }
    } catch {
      // 缓存清理失败不阻断更新检查
    }
  }

  private async resolveExpectedSha256(
    asset: { name: string; sha256SumsUrl: string | null },
    externalSignal?: AbortSignal
  ): Promise<string> {
    if (!asset.sha256SumsUrl) {
      throw new Error('该 Release 缺少 SHA256SUMS.txt 校验清单，出于安全原因拒绝安装。');
    }
    if (!this.opts.allowInsecureHttpForTest && !isSafeExternalHttpsUrl(asset.sha256SumsUrl)) {
      throw new Error('SHA256SUMS.txt 链接协议不安全，已中止下载。');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const response = await this.fetchImpl(asset.sha256SumsUrl, {
        method: 'GET',
        headers: {
          'User-Agent': `ashare-volpulse/${this.opts.currentVersion}`,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`拉取 SHA256SUMS.txt 失败（HTTP ${response.status}）`);
      }
      const text = await response.text();
      const map = parseSha256Sums(text);
      const expected = map.get(asset.name);
      if (!expected) {
        throw new Error(`SHA256SUMS.txt 中未找到 ${asset.name} 的校验值，已中止下载。`);
      }
      return expected;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private formatNetworkError(err: unknown): string {
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        return '网络请求超时，请检查网络连接后重试。';
      }
      return err.message;
    }
    return String(err);
  }

  private patchState(patch: Partial<UpdateState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.opts.onStateChange?.(this.getState());
  }
}
