import {
  PLUGIN_EVAL_BUDGET_MS,
  PLUGIN_EVAL_SOFT_WARN_MS,
  PLUGIN_LIVE_FRAME_WATCHDOG_MS,
  PLUGIN_MAX_CONSECUTIVE_FAULTS,
  PLUGIN_MAX_CRASH_RESTARTS,
  PLUGIN_MAX_LOGS_PER_PLUGIN,
  PLUGIN_REPLAY_BATCH_WATCHDOG_MS,
} from '../../shared/constants';
import {
  extractSecretFieldKeys,
  mergePluginBadges,
  mergePluginOverlays,
  parseAndSanitizeConfigJson,
  redactSecretValues,
  sanitizeConfigValues,
} from '../../shared/pluginSanitizers';
import type {
  InstalledPluginRecord,
  PluginAlertCallbackEvent,
  PluginCommitImportOptions,
  PluginCommitImportResult,
  PluginImportPreview,
  PluginItemView,
  PluginLogEntry,
  PluginManagerSnapshot,
  PluginManifestSummary,
  PluginMarketSummary,
  PluginRuntimeStatus,
  PluginWorkerHealthState,
  SanitizedPluginBadge,
  SanitizedPluginSignal,
  SanitizedPluginSymbolOverlay,
  SparseReplayPluginResult,
} from '../../shared/pluginTypes';
import type { AppDatabase } from '../storage/database';
import type { PluginSecretStore } from '../storage/pluginSecretStore';
import { PluginImportService } from './pluginImportService';
import { PluginSignalGate } from './pluginSignalGate';
import type {
  HostToWorkerMessage,
  WorkerEvaluateLiveFrameResponse,
  WorkerLiveFrameInput,
  WorkerLoadPluginsResponse,
  WorkerLoadPluginSpec,
  WorkerReplayDayRequest,
  WorkerSyncBarsPayload,
  WorkerToHostMessage,
} from './protocol';
import {
  createSanitizedWorkerEnv,
  type PluginWorkerTransport,
  type PluginWorkerTransportFactory,
} from './transport';

export interface PluginHostOptions {
  readonly userDataDir: string;
  readonly database: AppDatabase;
  readonly secretStore: PluginSecretStore;
  readonly workerEntryPath: string;
  readonly transportFactory: PluginWorkerTransportFactory;
  readonly liveWatchdogMs?: number;
  readonly lifecycleWatchdogMs?: number;
  readonly replayWatchdogMs?: number;
  readonly evalSoftWarnMs?: number;
  readonly evalBudgetMs?: number;
  readonly maxConsecutiveFaults?: number;
  readonly maxCrashRestarts?: number;
  readonly onStateChanged?: (snapshot: PluginManagerSnapshot) => void;
}

export interface HostLiveEvalResult {
  readonly timedOut: boolean;
  readonly stale: boolean;
  readonly signals: SanitizedPluginSignal[];
  readonly overlaysBySymbol: Record<string, SanitizedPluginSymbolOverlay>;
  readonly badgesBySymbol: Record<string, SanitizedPluginBadge[]>;
  readonly warnings: string[];
}

interface PluginRuntimeState {
  status: PluginRuntimeStatus;
  manifest: PluginManifestSummary | null;
  revision: number;
  diskSha256: string | null;
  lastLiveDayStartTradeDate: string | null;
  consecutiveFaults: number;
  lastError: string | null;
  lastEvalMs: number | null;
  evalSamples: number[];
  logs: PluginLogEntry[];
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  kind: 'generic' | 'live' | 'lifecycle';
  expectedSeq?: number;
}

interface EnteredPluginTrace {
  readonly pluginId: string;
  readonly seq: number;
  readonly kind: 'live' | 'replay' | 'lifecycle';
}

/**
 * 主进程插件宿主协调器（方案 a：单常驻子进程 + 懒启动 + 两级耗时熔断 + 看门狗）。
 */
export class PluginHost {
  readonly importService: PluginImportService;
  readonly signalGate: PluginSignalGate;

  private readonly database: AppDatabase;
  private readonly secretStore: PluginSecretStore;
  private readonly workerEntryPath: string;
  private readonly transportFactory: PluginWorkerTransportFactory;
  private readonly liveWatchdogMs: number;
  private readonly lifecycleWatchdogMs: number;
  private readonly replayWatchdogMs: number;
  private readonly evalSoftWarnMs: number;
  private readonly evalBudgetMs: number;
  private readonly maxConsecutiveFaults: number;
  private readonly maxCrashRestarts: number;
  private readonly onStateChanged?: (snapshot: PluginManagerSnapshot) => void;

  private readonly runtimeMap = new Map<string, PluginRuntimeState>();
  private worker: PluginWorkerTransport | null = null;
  private workerReady = false;
  private workerReadyPromise: Promise<void> | null = null;
  private syncInFlight: Promise<void> | null = null;
  private syncPending = false;
  private unsubWorkerMsg: (() => void) | null = null;
  private unsubWorkerExit: (() => void) | null = null;
  private unsubWorkerStderr: (() => void) | null = null;
  private recentWorkerStderr: string[] = [];

  private readonly activeReplayWorkers = new Set<PluginWorkerTransport>();
  private latestReplayGeneration = 0;

  private nextReqId = 1;
  private nextEvalSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private lastEntered: EnteredPluginTrace | null = null;
  private killingForWatchdog = false;
  private disposing = false;
  private intentionalRestart = false;

  private crashRestartCount = 0;
  private crashLimitReached = false;
  private lastCrashError: string | null = null;
  private crashRestartTimer: ReturnType<typeof setTimeout> | null = null;

  private lastSyncedBars: WorkerSyncBarsPayload | null = null;
  private lastMarketSummary: PluginMarketSummary | null = null;

  constructor(options: PluginHostOptions) {
    this.database = options.database;
    this.secretStore = options.secretStore;
    this.workerEntryPath = options.workerEntryPath;
    this.transportFactory = options.transportFactory;
    this.liveWatchdogMs = options.liveWatchdogMs ?? PLUGIN_LIVE_FRAME_WATCHDOG_MS;
    this.lifecycleWatchdogMs = options.lifecycleWatchdogMs ?? 8000;
    this.replayWatchdogMs = options.replayWatchdogMs ?? PLUGIN_REPLAY_BATCH_WATCHDOG_MS;
    this.evalSoftWarnMs = options.evalSoftWarnMs ?? PLUGIN_EVAL_SOFT_WARN_MS;
    this.evalBudgetMs = options.evalBudgetMs ?? PLUGIN_EVAL_BUDGET_MS;
    this.maxConsecutiveFaults = options.maxConsecutiveFaults ?? PLUGIN_MAX_CONSECUTIVE_FAULTS;
    this.maxCrashRestarts = options.maxCrashRestarts ?? PLUGIN_MAX_CRASH_RESTARTS;
    this.onStateChanged = options.onStateChanged;

    this.importService = new PluginImportService({
      userDataDir: options.userDataDir,
      database: options.database,
      secretStore: options.secretStore,
      workerEntryPath: options.workerEntryPath,
      transportFactory: options.transportFactory,
    });
    this.signalGate = new PluginSignalGate({ enforceRateLimits: true });
  }

  private getOrCreateRuntime(id: string): PluginRuntimeState {
    let rt = this.runtimeMap.get(id);
    if (!rt) {
      rt = {
        status: 'DISABLED',
        manifest: null,
        revision: 1,
        diskSha256: null,
        lastLiveDayStartTradeDate: null,
        consecutiveFaults: 0,
        lastError: null,
        lastEvalMs: null,
        evalSamples: [],
        logs: [],
      };
      this.runtimeMap.set(id, rt);
    }
    return rt;
  }

  private collectAllInstalledSecretValues(): string[] {
    try {
      return this.secretStore.getAllPlainSecretValues();
    } catch {
      return [];
    }
  }

  private resetLiveDayStartMarkers(): void {
    for (const rt of this.runtimeMap.values()) {
      rt.lastLiveDayStartTradeDate = null;
    }
  }

  /** 从 SQLite 持久化的 manifest_json 水合元信息，确保重启后停用/仅复盘插件依然完整可用 */
  private hydrateManifestFromRecord(record: InstalledPluginRecord, rt: PluginRuntimeState): void {
    if (rt.manifest !== null || !record.manifestJson) return;
    try {
      const parsed = JSON.parse(record.manifestJson) as PluginManifestSummary;
      if (parsed && typeof parsed === 'object' && parsed.id === record.id && parsed.apiVersion === 1) {
        rt.manifest = parsed;
      }
    } catch {
      // 忽略损坏的 manifestJson，待下次加载时自动修复
    }
  }

  private appendHostLog(
    pluginId: string,
    level: PluginLogEntry['level'],
    message: string,
    mode: 'LIVE' | 'REPLAY' = 'LIVE'
  ): void {
    const rt = this.getOrCreateRuntime(pluginId);
    const safeMsg = redactSecretValues(message, this.secretStore.getAllPlainSecretValues(pluginId));
    rt.logs.push({
      timestampMs: Date.now(),
      level,
      message: safeMsg,
      mode,
    });
    if (rt.logs.length > PLUGIN_MAX_LOGS_PER_PLUGIN) {
      rt.logs.shift();
    }
  }

  private emitStateChanged(): void {
    // 退出阶段数据库可能已经开始关闭，禁止 worker 退出回调再读取插件表。
    if (this.disposing) return;
    this.onStateChanged?.(this.getSnapshot());
  }

  isWorkerRunning(): boolean {
    return this.worker !== null && this.workerReady;
  }

  getWorkerHealth(): PluginWorkerHealthState {
    return {
      running: this.worker !== null && this.workerReady,
      pid: this.worker?.pid ?? null,
      crashRestartCount: this.crashRestartCount,
      crashLimitReached: this.crashLimitReached,
      lastCrashError: this.lastCrashError,
    };
  }

  /**
   * 启动初始化：仅核验 installed_plugins 磁盘哈希，若存在已启用且哈希一致的插件则懒启动常驻子进程；
   * 若无已启用插件，严格不启动任何常驻插件子进程（零副作用）。
   */
  async initialize(currentTradeDate?: string | null): Promise<void> {
    if (currentTradeDate) {
      this.hydrateSignalGateForTradeDate(currentTradeDate);
    }
    const checks = this.importService.verifyInstalledHashes();
    let hasEnabledValid = false;

    for (const check of checks) {
      const rt = this.getOrCreateRuntime(check.record.id);
      this.hydrateManifestFromRecord(check.record, rt);
      rt.diskSha256 = check.diskSha256;
      if (!check.hashMatches) {
        rt.status = 'MODIFIED_PENDING_CONFIRM';
        rt.lastError = check.diskSha256
          ? '检测到本地插件文件已被修改（SHA-256 变更），已暂停加载，请确认后重新加载。'
          : '插件托管文件缺失，请重新导入或卸载该插件。';
      } else if (!check.record.enabled) {
        rt.status = 'DISABLED';
      } else {
        rt.status = 'ACTIVE';
        hasEnabledValid = true;
      }
    }

    if (hasEnabledValid) {
      await this.ensureWorkerAndSyncPlugins();
    }
    this.emitStateChanged();
  }

  hydrateSignalGateForTradeDate(tradeDate: string): void {
    if (this.signalGate.getTradeDate() === tradeDate) return;
    const ruleKeys = this.database.getTriggeredPluginRuleKeys(tradeDate);
    const dailyCounts = this.database.getPluginDailyAlertCounts(tradeDate);
    this.signalGate.resetForTradeDate(tradeDate, ruleKeys, dailyCounts);
  }

  getActiveLivePluginIds(): string[] {
    const records = this.database.getInstalledPlugins();
    return records
      .filter((r) => {
        const rt = this.runtimeMap.get(r.id);
        return r.enabled && rt?.status === 'ACTIVE';
      })
      .map((r) => r.id);
  }

  getManifest(pluginId: string): PluginManifestSummary | null {
    return this.runtimeMap.get(pluginId)?.manifest ?? null;
  }

  getPluginRevision(pluginId: string): number {
    return this.runtimeMap.get(pluginId)?.revision ?? 1;
  }

  getLogs(pluginId: string): PluginLogEntry[] {
    return [...(this.runtimeMap.get(pluginId)?.logs ?? [])];
  }

  /** 记录宿主级策略警告到指定插件日志（如限流/冷却拦截） */
  recordHostWarning(pluginId: string, message: string, mode: 'LIVE' | 'REPLAY' = 'LIVE'): void {
    if (!this.runtimeMap.has(pluginId)) return;
    this.appendHostLog(pluginId, 'warn', message, mode);
  }

  /** 记录跨插件截断告警（12 条曲线 / 3 个胶囊全局上限）到当前活跃实盘插件日志 */
  recordCrossPluginWarnings(warnings: readonly string[]): void {
    if (warnings.length === 0) return;
    const activeIds = this.getActiveLivePluginIds();
    if (activeIds.length === 0) return;
    for (const warn of warnings) {
      for (const id of activeIds) {
        this.appendHostLog(id, 'warn', warn, 'LIVE');
      }
    }
  }

  getSnapshot(): PluginManagerSnapshot {
    const checks = this.importService.verifyInstalledHashes();
    const dailyCounts = this.signalGate.getAllDailyCounts();

    const plugins: PluginItemView[] = checks.map((check) => {
      const { record, filePath, diskSha256, hashMatches } = check;
      const rt = this.getOrCreateRuntime(record.id);
      this.hydrateManifestFromRecord(record, rt);
      rt.diskSha256 = diskSha256;

      if (!hashMatches && rt.status !== 'MODIFIED_PENDING_CONFIRM') {
        rt.status = 'MODIFIED_PENDING_CONFIRM';
        rt.lastError = diskSha256
          ? '检测到本地插件文件已被修改（SHA-256 变更），已暂停加载，请确认后重新加载。'
          : '插件托管文件缺失，请重新导入或卸载该插件。';
      }

      const configValues = parseAndSanitizeConfigJson(record.configJson, rt.manifest?.configSchema);

      const secretKeys = extractSecretFieldKeys(rt.manifest?.configSchema);
      const secretStatuses = this.secretStore.getPluginSecretStatuses(record.id, secretKeys);
      const avgEvalMs =
        rt.evalSamples.length > 0
          ? Number(
              (
                rt.evalSamples.reduce((acc, v) => acc + v, 0) / rt.evalSamples.length
              ).toFixed(2)
            )
          : null;

      return {
        id: record.id,
        fileName: record.fileName,
        filePath,
        moduleFormat: record.moduleFormat,
        enabled: record.enabled,
        replayEnabled: record.replayEnabled,
        sha256: record.sha256,
        diskSha256,
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        status: rt.status,
        manifest: rt.manifest,
        configValues,
        secretStatuses,
        avgEvalMs,
        lastEvalMs: rt.lastEvalMs !== null ? Number(rt.lastEvalMs.toFixed(2)) : null,
        consecutiveFaults: rt.consecutiveFaults,
        todaySignalCount: dailyCounts[record.id] ?? 0,
        lastError: rt.lastError,
      };
    });

    return {
      plugins,
      worker: this.getWorkerHealth(),
      pluginsDir: this.importService.getPluginsDir(),
      encryptionAvailable: this.secretStore.isEncryptionAvailable(),
    };
  }

  // ---------------------------------------------------------------------------
  // Worker 进程管理与 RPC
  // ---------------------------------------------------------------------------

  private spawnWorker(): Promise<void> {
    if (this.worker && this.workerReadyPromise) {
      return this.workerReadyPromise;
    }

    const transport = this.transportFactory({
      modulePath: this.workerEntryPath,
      args: [],
      env: createSanitizedWorkerEnv(),
      serviceName: 'ashare-volpulse-plugin-worker',
    });
    this.worker = transport;
    this.workerReady = false;
    this.lastEntered = null;
    this.recentWorkerStderr = [];

    this.workerReadyPromise = new Promise<void>((resolve, reject) => {
      let readySettled = false;
      const readyTimer = setTimeout(() => {
        if (!readySettled) {
          readySettled = true;
          this.intentionalRestart = true;
          transport.kill();
          this.cleanupWorkerRefs(transport);
          reject(new Error('插件子进程启动超时'));
        }
      }, 5000);

      this.unsubWorkerStderr =
        transport.onStderr?.((chunk) => {
          const text = redactSecretValues(chunk, this.collectAllInstalledSecretValues()).trim();
          if (!text) return;
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            this.recentWorkerStderr.push(trimmed.slice(0, 400));
            if (this.recentWorkerStderr.length > 8) {
              this.recentWorkerStderr.shift();
            }
          }
          if (this.lastEntered && this.runtimeMap.has(this.lastEntered.pluginId)) {
            this.appendHostLog(this.lastEntered.pluginId, 'error', `stderr: ${text.slice(0, 500)}`);
          }
        }) ?? null;

      this.unsubWorkerMsg = transport.onMessage((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as WorkerToHostMessage;
        if (msg.type === 'ready') {
          if (!readySettled) {
            readySettled = true;
            this.workerReady = true;
            clearTimeout(readyTimer);
            resolve();
          }
          return;
        }
        if (msg.type === 'eval-enter') {
          if (msg.kind === 'live' || msg.kind === 'lifecycle') {
            this.lastEntered = { pluginId: msg.pluginId, seq: msg.seq, kind: msg.kind };
          }
          return;
        }
        if (msg.type === 'eval-leave') {
          if (
            this.lastEntered &&
            this.lastEntered.pluginId === msg.pluginId &&
            this.lastEntered.seq === msg.seq
          ) {
            this.lastEntered = null;
          }
          return;
        }
        if (msg.type === 'log') {
          if (msg.pluginId === '__worker__') {
            const safeMsg = redactSecretValues(
              msg.entry.message,
              this.collectAllInstalledSecretValues()
            );
            this.recentWorkerStderr.push(safeMsg.slice(0, 400));
            if (this.recentWorkerStderr.length > 8) {
              this.recentWorkerStderr.shift();
            }
            return;
          }
          const rt = this.getOrCreateRuntime(msg.pluginId);
          const safeEntry: PluginLogEntry = {
            ...msg.entry,
            message: redactSecretValues(
              msg.entry.message,
              this.secretStore.getAllPlainSecretValues(msg.pluginId)
            ),
          };
          rt.logs.push(safeEntry);
          if (rt.logs.length > PLUGIN_MAX_LOGS_PER_PLUGIN) {
            rt.logs.shift();
          }
          return;
        }
        if (msg.type === 'response') {
          const pending = this.pendingRpcs.get(msg.reqId);
          if (!pending) return;
          this.pendingRpcs.delete(msg.reqId);
          if (pending.timer !== null) clearTimeout(pending.timer);
          if (msg.ok) {
            pending.resolve(msg.data);
          } else {
            pending.reject(new Error(msg.error || 'Worker RPC failed'));
          }
        }
      });

      this.unsubWorkerExit = transport.onExit((code) => {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          const stderrDetail =
            this.recentWorkerStderr.length > 0
              ? ` | stderr: ${this.recentWorkerStderr.slice(-3).join(' ; ')}`
              : '';
          reject(new Error(`插件子进程在就绪前退出（code=${String(code)}${stderrDetail}）`));
        }
        this.handleWorkerExit(transport, code);
      });
    });

    return this.workerReadyPromise;
  }

  private handleWorkerExit(exitedTransport: PluginWorkerTransport, code: number | null): void {
    if (this.worker !== exitedTransport) return;

    this.unsubWorkerMsg?.();
    this.unsubWorkerExit?.();
    this.unsubWorkerStderr?.();
    this.unsubWorkerMsg = null;
    this.unsubWorkerExit = null;
    this.unsubWorkerStderr = null;
    this.worker = null;
    this.workerReady = false;
    this.workerReadyPromise = null;
    this.lastEntered = null;
    this.resetLiveDayStartMarkers();

    // 拒绝所有挂起中的 RPC
    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(reqId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new Error(`插件子进程已退出（code=${String(code)}）`));
    }

    const wasWatchdog = this.killingForWatchdog;
    const wasIntentional = this.intentionalRestart || this.disposing;
    this.killingForWatchdog = false;
    this.intentionalRestart = false;

    if (wasIntentional) {
      this.emitStateChanged();
      return;
    }

    if (wasWatchdog) {
      // 看门狗重启不计入异常崩溃配额，立即自动重启并跳过已标记 FAULTED 的插件
      if (this.getActiveLivePluginIds().length > 0 && !this.disposing) {
        void this.ensureWorkerAndSyncPlugins().catch(() => {
          // 启动失败会在下一次同步/评估中继续体现
        });
      }
      this.emitStateChanged();
      return;
    }

    // 非看门狗导致的意外崩溃：有界退避自动重启最多 3 次
    this.crashRestartCount += 1;
    const stderrHint =
      this.recentWorkerStderr.length > 0
        ? ` | ${this.recentWorkerStderr.slice(-2).join(' ; ')}`
        : '';
    this.lastCrashError = `插件子进程意外退出（code=${String(code)}${stderrHint}）`;
    if (this.crashRestartCount > this.maxCrashRestarts) {
      this.crashLimitReached = true;
      this.emitStateChanged();
      return;
    }

    if (this.getActiveLivePluginIds().length > 0 && !this.disposing) {
      const backoffMs = Math.min(4000, 300 * 2 ** (this.crashRestartCount - 1));
      if (this.crashRestartTimer !== null) clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = setTimeout(() => {
        this.crashRestartTimer = null;
        if (!this.disposing && this.getActiveLivePluginIds().length > 0) {
          void this.ensureWorkerAndSyncPlugins().catch(() => {});
        }
      }, backoffMs);
    }
    this.emitStateChanged();
  }

  private sendRpc<T>(
    messageFactory: (reqId: number) => HostToWorkerMessage,
    timeoutMs: number,
    kind: PendingRpc['kind'],
    expectedSeq?: number
  ): Promise<T> {
    if (!this.worker) {
      return Promise.reject(new Error('插件子进程未启动'));
    }
    const reqId = this.nextReqId++;
    const message = messageFactory(reqId);
    const traceSeq = expectedSeq ?? (kind === 'lifecycle' ? reqId : undefined);

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpcs.delete(reqId);
              if (kind === 'live' || kind === 'lifecycle') {
                this.triggerWatchdogKill(kind, timeoutMs, traceSeq);
              }
              reject(new Error(`插件子进程 ${kind} 看门狗超时（> ${timeoutMs}ms）`));
            }, timeoutMs)
          : null;

      this.pendingRpcs.set(reqId, {
        resolve: (data) => resolve(data as T),
        reject,
        timer,
        kind,
        expectedSeq: traceSeq,
      });

      this.worker?.postMessage(message);
    });
  }

  private triggerWatchdogKill(
    kind: 'live' | 'lifecycle',
    timeoutMs: number,
    expectedSeq?: number
  ): void {
    const trace = this.lastEntered;
    const culpritId =
      trace &&
      trace.kind === kind &&
      (expectedSeq === undefined || trace.seq === expectedSeq || trace.seq === 0)
        ? trace.pluginId
        : null;

    if (culpritId) {
      const rt = this.getOrCreateRuntime(culpritId);
      rt.status = 'FAULTED';
      rt.consecutiveFaults = this.maxConsecutiveFaults;
      const label = kind === 'live' ? '实盘评估' : '生命周期钩子';
      rt.lastError = `插件${label}超时触发看门狗熔断（> ${timeoutMs}ms），已跳过加载`;
      this.appendHostLog(culpritId, 'error', rt.lastError, 'LIVE');
    }

    this.killingForWatchdog = true;
    this.workerReady = false;
    const target = this.worker;
    if (target) {
      target.kill();
    }
    this.emitStateChanged();
  }

  private async unloadPluginFromLiveWorker(pluginId: string): Promise<void> {
    if (!this.worker || !this.workerReady) return;
    await this.sendRpc(
      (reqId) => ({ type: 'unload-plugin', reqId, pluginId }),
      Math.min(this.lifecycleWatchdogMs, 3000),
      'lifecycle'
    ).catch(() => {});
  }

  private buildLoadSpecsForRecords(records: readonly InstalledPluginRecord[]): WorkerLoadPluginSpec[] {
    const specs: WorkerLoadPluginSpec[] = [];
    for (const record of records) {
      const rt = this.getOrCreateRuntime(record.id);
      this.hydrateManifestFromRecord(record, rt);
      if (!record.enabled || rt.status === 'FAULTED' || rt.status === 'MODIFIED_PENDING_CONFIRM') {
        continue;
      }
      const config = parseAndSanitizeConfigJson(record.configJson, rt.manifest?.configSchema);

      // 当 manifest 已知时严格按 schema 声明的 secret 字段过滤下发（无声明则下发空对象 {}，防止旧废弃密钥泄露）
      const secrets = rt.manifest
        ? this.secretStore.getPluginSecrets(record.id, extractSecretFieldKeys(rt.manifest.configSchema))
        : {};

      specs.push({
        id: record.id,
        filePath: this.importService.getManagedFilePath(record.fileName),
        format: record.moduleFormat,
        revision: rt.revision,
        config,
        secrets,
        dataDir: this.importService.getPluginDataDir(record.id),
        enabled: record.enabled,
        replayEnabled: record.replayEnabled,
      });
    }
    return specs;
  }

  /**
   * 同步已启用且未熔断的插件到常驻实盘子进程（单飞串行队列 + 懒启动；若无已启用插件则不启动子进程）。
   */
  async ensureWorkerAndSyncPlugins(): Promise<void> {
    if (this.syncInFlight) {
      this.syncPending = true;
      await this.syncInFlight;
      return;
    }

    const runOnce = async (): Promise<void> => {
      const checks = this.importService.verifyInstalledHashes();
      const validEnabledRecords: InstalledPluginRecord[] = [];

      for (const check of checks) {
        const rt = this.getOrCreateRuntime(check.record.id);
        rt.diskSha256 = check.diskSha256;
        if (!check.hashMatches) {
          rt.status = 'MODIFIED_PENDING_CONFIRM';
          continue;
        }
        if (!check.record.enabled) {
          if (rt.status !== 'FAULTED') rt.status = 'DISABLED';
          continue;
        }
        if (rt.status !== 'FAULTED') {
          rt.status = 'ACTIVE';
          validEnabledRecords.push(check.record);
        }
      }

      if (validEnabledRecords.length === 0) {
        if (this.worker && this.workerReady) {
          await this.sendRpc(
            (reqId) => ({ type: 'load-plugins', reqId, plugins: [] }),
            Math.min(this.lifecycleWatchdogMs, 5000),
            'lifecycle'
          ).catch(() => {});
        }
        this.emitStateChanged();
        return;
      }

      if (this.crashLimitReached) {
        return;
      }

      await this.spawnWorker();
      const specs = this.buildLoadSpecsForRecords(validEnabledRecords);
      const res = await this.sendRpc<WorkerLoadPluginsResponse>(
        (reqId) => ({ type: 'load-plugins', reqId, plugins: specs }),
        this.lifecycleWatchdogMs,
        'lifecycle'
      );

      for (const item of res.loaded) {
        const rt = this.getOrCreateRuntime(item.id);
        if (item.ok && item.manifest) {
          const hadNoManifestBefore = rt.manifest === null;
          rt.manifest = item.manifest;
          rt.status = 'ACTIVE';
          rt.lastError = null;
          // 持久化最新 manifest_json（兼容旧库自愈）
          const rec = this.database.getInstalledPlugin(item.id);
          const nextManifestJson = JSON.stringify(item.manifest);
          if (rec && rec.manifestJson !== nextManifestJson) {
            this.database.updateInstalledPlugin(item.id, { manifestJson: nextManifestJson });
          }
          // 旧库升级首次自愈回填 manifest 后，若该插件声明并保存了密钥，再触发一次同步下发密钥
          if (
            hadNoManifestBefore &&
            extractSecretFieldKeys(item.manifest.configSchema).length > 0 &&
            this.secretStore.getSecretCount(item.id) > 0
          ) {
            this.syncPending = true;
          }
        } else {
          rt.status = 'FAULTED';
          const safeErr = redactSecretValues(
            item.error ?? '插件加载失败',
            this.secretStore.getAllPlainSecretValues(item.id)
          );
          rt.lastError = safeErr;
          this.appendHostLog(item.id, 'error', `加载失败: ${safeErr}`);
        }
      }

      if (this.lastSyncedBars && this.worker) {
        this.worker.postMessage({ type: 'sync-bars', payload: this.lastSyncedBars });
      }
      if (this.lastMarketSummary && this.worker) {
        this.worker.postMessage({ type: 'update-market-summary', summary: this.lastMarketSummary });
      }

      this.emitStateChanged();
    };

    const runner = (async () => {
      do {
        this.syncPending = false;
        await runOnce();
      } while (this.syncPending && !this.disposing);
    })();

    this.syncInFlight = runner;
    try {
      await runner;
    } finally {
      if (this.syncInFlight === runner) {
        this.syncInFlight = null;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 实盘数据同步、帧评估与告警转发
  // ---------------------------------------------------------------------------

  syncBars(payload: WorkerSyncBarsPayload): void {
    this.lastSyncedBars = payload;
    if (this.worker) {
      this.worker.postMessage({ type: 'sync-bars', payload });
    }
  }

  updateMarketSummary(summary: PluginMarketSummary): void {
    this.lastMarketSummary = summary;
    if (this.worker) {
      this.worker.postMessage({ type: 'update-market-summary', summary });
    }
  }

  notifyLiveAlert(event: PluginAlertCallbackEvent): void {
    if (!this.worker) return;
    this.worker.postMessage({ type: 'dispatch-live-alert', event });
  }

  async evaluateLiveFrame(frame: WorkerLiveFrameInput): Promise<HostLiveEvalResult> {
    const activeIds = this.getActiveLivePluginIds();
    if (activeIds.length === 0) {
      return {
        timedOut: false,
        stale: false,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [],
      };
    }

    if (this.crashLimitReached) {
      return {
        timedOut: false,
        stale: true,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: ['插件子进程已达异常崩溃重启上限，请手动重启插件进程。'],
      };
    }

    if (frame.tradeDate) {
      this.hydrateSignalGateForTradeDate(frame.tradeDate);
    }

    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => {});
    }
    if (!this.worker || !this.workerReady) {
      await this.ensureWorkerAndSyncPlugins();
    }

    let activeNow = this.getActiveLivePluginIds();
    if (activeNow.length === 0 || !this.worker) {
      return {
        timedOut: false,
        stale: false,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [],
      };
    }

    // 独立生命周期 RPC 执行异步 onDayStart，绝不放入 500ms 同步帧看门狗内 await
    if (frame.tradeDate) {
      const needsDayStart = activeNow.filter((id) => {
        const rt = this.runtimeMap.get(id);
        if (!rt) return false;
        if (rt.lastLiveDayStartTradeDate === frame.tradeDate) return false;
        return rt.manifest === null || rt.manifest.hooks.onDayStart;
      });
      if (needsDayStart.length > 0 && this.worker && this.workerReady) {
        try {
          await this.sendRpc(
            (reqId) => ({
              type: 'run-day-start',
              reqId,
              tradeDate: frame.tradeDate!,
              prevTradeDate: frame.prevTradeDate,
              activePluginIds: needsDayStart,
            }),
            this.lifecycleWatchdogMs,
            'lifecycle'
          );
          for (const id of needsDayStart) {
            const rt = this.runtimeMap.get(id);
            if (rt) rt.lastLiveDayStartTradeDate = frame.tradeDate;
          }
        } catch (err: unknown) {
          const msg = redactSecretValues(
            err instanceof Error ? err.message : String(err),
            this.collectAllInstalledSecretValues()
          );
          return {
            timedOut: msg.includes('看门狗超时'),
            stale: true,
            signals: [],
            overlaysBySymbol: {},
            badgesBySymbol: {},
            warnings: [msg],
          };
        }
        activeNow = this.getActiveLivePluginIds();
        if (activeNow.length === 0 || !this.worker || !this.workerReady) {
          return {
            timedOut: false,
            stale: false,
            signals: [],
            overlaysBySymbol: {},
            badgesBySymbol: {},
            warnings: [],
          };
        }
      }
      // 对于无 onDayStart 钩子的活跃插件，也记录当前交易日标记（worker 会在帧内同步清 state）
      for (const id of activeNow) {
        const rt = this.runtimeMap.get(id);
        if (rt && rt.lastLiveDayStartTradeDate !== frame.tradeDate) {
          rt.lastLiveDayStartTradeDate = frame.tradeDate;
        }
      }
    }

    const seq = this.nextEvalSeq++;
    try {
      const response = await this.sendRpc<WorkerEvaluateLiveFrameResponse>(
        (reqId) => ({
          type: 'evaluate-live-frame',
          reqId,
          seq,
          frame,
          activePluginIds: activeNow,
        }),
        this.liveWatchdogMs,
        'live',
        seq
      );

      const allSignals: SanitizedPluginSignal[] = [];
      const orderedOverlays: Array<Record<string, SanitizedPluginSymbolOverlay>> = [];
      const orderedBadges: Array<Record<string, SanitizedPluginBadge[]>> = [];
      const warnings: string[] = [];
      const newlyFaultedIds: string[] = [];
      let statusMutated = false;

      for (const outcome of response.outcomes) {
        const rt = this.getOrCreateRuntime(outcome.pluginId);
        rt.lastEvalMs = outcome.durationMs;
        rt.evalSamples.push(outcome.durationMs);
        if (rt.evalSamples.length > 30) rt.evalSamples.shift();

        const overBudget = outcome.durationMs > this.evalBudgetMs;
        if (outcome.error || overBudget) {
          rt.consecutiveFaults += 1;
          const safeOutcomeErr = outcome.error
            ? redactSecretValues(
                outcome.error,
                this.secretStore.getAllPlainSecretValues(outcome.pluginId)
              )
            : null;
          rt.lastError =
            safeOutcomeErr ??
            `单帧 evaluate 耗时 ${outcome.durationMs.toFixed(1)}ms 超过预算 ${this.evalBudgetMs}ms`;
          if (overBudget && !outcome.error) {
            this.appendHostLog(outcome.pluginId, 'warn', rt.lastError, 'LIVE');
          }
          if (rt.consecutiveFaults >= this.maxConsecutiveFaults) {
            rt.status = 'FAULTED';
            rt.lastError = `连续 ${rt.consecutiveFaults} 次故障（${rt.lastError}），已熔断暂停评估`;
            this.appendHostLog(outcome.pluginId, 'error', rt.lastError, 'LIVE');
            newlyFaultedIds.push(outcome.pluginId);
            statusMutated = true;
          }
          continue;
        }

        // 只要单插件在预算内成功完成 1 次即清零连续故障计数
        if (rt.consecutiveFaults > 0) {
          rt.consecutiveFaults = 0;
          rt.lastError = null;
        }
        if (outcome.durationMs > this.evalSoftWarnMs) {
          this.appendHostLog(
            outcome.pluginId,
            'warn',
            `单帧 evaluate 慢执行告警：${outcome.durationMs.toFixed(1)}ms（> ${this.evalSoftWarnMs}ms）`,
            'LIVE'
          );
        }

        if (outcome.result) {
          allSignals.push(...outcome.result.signals);
          orderedOverlays.push(outcome.result.overlays);
          orderedBadges.push(outcome.result.badges);
          warnings.push(...outcome.result.warnings);
        }
      }

      // 熔断后立即从实盘 Worker 卸载该插件，停用其 onSchedule 定时器与 onAlert 订阅
      if (newlyFaultedIds.length > 0) {
        await Promise.all(newlyFaultedIds.map((id) => this.unloadPluginFromLiveWorker(id)));
      }

      if (statusMutated) {
        this.emitStateChanged();
      }

      const mergedOv = mergePluginOverlays(orderedOverlays);
      const mergedBg = mergePluginBadges(orderedBadges);
      warnings.push(...mergedOv.warnings, ...mergedBg.warnings);

      return {
        timedOut: false,
        stale: false,
        signals: allSignals,
        overlaysBySymbol: mergedOv.bySymbol,
        badgesBySymbol: mergedBg.bySymbol,
        warnings,
      };
    } catch (err: unknown) {
      const msg = redactSecretValues(
        err instanceof Error ? err.message : String(err),
        this.collectAllInstalledSecretValues()
      );
      return {
        timedOut: msg.includes('看门狗超时'),
        stale: true,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [msg],
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 独立复盘回放按需子进程（与常驻实盘 Worker 物理隔离事件循环、看门狗与模块缓存）
  // ---------------------------------------------------------------------------

  async runReplayDay(request: WorkerReplayDayRequest): Promise<SparseReplayPluginResult> {
    if (request.plugins.length === 0) {
      return {
        generation: request.generation,
        tradeDate: request.tradeDate,
        bySymbol: {},
        signals: [],
        stats: [],
        error: null,
      };
    }

    // 拒绝已过期世代请求，并取消仍在运行的旧世代回放子进程
    if (request.generation < this.latestReplayGeneration) {
      return {
        generation: request.generation,
        tradeDate: request.tradeDate,
        bySymbol: {},
        signals: [],
        stats: [],
        error: null,
      };
    }
    if (request.generation > this.latestReplayGeneration) {
      this.latestReplayGeneration = request.generation;
      for (const staleWorker of [...this.activeReplayWorkers]) {
        staleWorker.kill();
      }
    }

    const replayTransport = this.transportFactory({
      modulePath: this.workerEntryPath,
      args: ['--replay-worker'],
      env: createSanitizedWorkerEnv(),
      serviceName: 'ashare-volpulse-plugin-replay-worker',
    });
    this.activeReplayWorkers.add(replayTransport);

    let replayEnteredPluginId: string | null = null;
    const replayStderrLines: string[] = [];
    const unsubs: Array<() => void> = [];

    try {
      return await new Promise<SparseReplayPluginResult>((resolve) => {
        let settled = false;
        let readyTimer: ReturnType<typeof setTimeout> | null = null;
        let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
        const reqId = 1;

        const finish = (result: SparseReplayPluginResult): void => {
          if (settled) return;
          settled = true;
          if (readyTimer !== null) clearTimeout(readyTimer);
          if (watchdogTimer !== null) clearTimeout(watchdogTimer);
          resolve(result);
        };

        const unsubStderr = replayTransport.onStderr?.((chunk) => {
          const safe = redactSecretValues(chunk, this.collectAllInstalledSecretValues()).trim();
          if (safe) {
            replayStderrLines.push(safe.slice(0, 300));
            if (replayStderrLines.length > 5) replayStderrLines.shift();
          }
        });
        if (unsubStderr) unsubs.push(unsubStderr);

        readyTimer = setTimeout(() => {
          replayTransport.kill();
          finish({
            generation: request.generation,
            tradeDate: request.tradeDate,
            bySymbol: {},
            signals: [],
            stats: [],
            error: '复盘回放子进程启动超时',
          });
        }, 5000);

        unsubs.push(
          replayTransport.onMessage((raw) => {
            if (!raw || typeof raw !== 'object') return;
            const msg = raw as WorkerToHostMessage;
            if (msg.type === 'ready') {
              if (readyTimer !== null) {
                clearTimeout(readyTimer);
                readyTimer = null;
              }
              watchdogTimer = setTimeout(() => {
                const culpritHint = replayEnteredPluginId ? `（涉嫌插件：${replayEnteredPluginId}）` : '';
                replayTransport.kill();
                finish({
                  generation: request.generation,
                  tradeDate: request.tradeDate,
                  bySymbol: {},
                  signals: [],
                  stats: [],
                  error: `复盘插件执行超时触发看门狗（> ${this.replayWatchdogMs}ms）${culpritHint}`,
                });
              }, this.replayWatchdogMs);

              replayTransport.postMessage({
                type: 'run-replay-day',
                reqId,
                payload: request,
              } satisfies HostToWorkerMessage);
              return;
            }
            if (msg.type === 'eval-enter' && msg.kind === 'replay') {
              replayEnteredPluginId = msg.pluginId;
              return;
            }
            if (msg.type === 'eval-leave' && replayEnteredPluginId === msg.pluginId) {
              replayEnteredPluginId = null;
              return;
            }
            if (msg.type === 'log' && msg.pluginId !== '__worker__') {
              if (this.runtimeMap.has(msg.pluginId)) {
                this.appendHostLog(msg.pluginId, msg.entry.level, msg.entry.message, 'REPLAY');
              }
              return;
            }
            if (msg.type === 'response' && msg.reqId === reqId) {
              if (msg.ok) {
                finish(msg.data as SparseReplayPluginResult);
              } else {
                finish({
                  generation: request.generation,
                  tradeDate: request.tradeDate,
                  bySymbol: {},
                  signals: [],
                  stats: [],
                  error: msg.error || '复盘回放子进程执行失败',
                });
              }
            }
          })
        );

        unsubs.push(
          replayTransport.onExit((code) => {
            const stderrHint =
              replayStderrLines.length > 0 ? ` | ${replayStderrLines.slice(-2).join(' ; ')}` : '';
            finish({
              generation: request.generation,
              tradeDate: request.tradeDate,
              bySymbol: {},
              signals: [],
              stats: [],
              error: `复盘回放子进程提前退出（code=${String(code)}${stderrHint}）`,
            });
          })
        );
      });
    } finally {
      for (const fn of unsubs) fn();
      await this.terminateTransportAndWait(replayTransport, false);
      this.activeReplayWorkers.delete(replayTransport);
    }
  }

  // ---------------------------------------------------------------------------
  // 插件管理操作（供 IPC / 设置页调用）
  // ---------------------------------------------------------------------------

  previewImportFile(filePath: string): PluginImportPreview {
    return this.importService.previewImportFile(filePath);
  }

  async commitImport(
    previewToken: string,
    options?: PluginCommitImportOptions
  ): Promise<PluginCommitImportResult> {
    const res = await this.importService.commitImport(previewToken, options);
    if (!res.ok || !res.record || !res.manifest) {
      return {
        ok: false,
        mismatch: res.mismatch,
        error: res.error,
      };
    }

    const rt = this.getOrCreateRuntime(res.record.id);
    rt.manifest = res.manifest;
    rt.revision += 1;
    rt.lastLiveDayStartTradeDate = null;
    rt.consecutiveFaults = 0;
    rt.lastError = null;
    rt.diskSha256 = res.record.sha256;
    rt.status = res.record.enabled ? 'ACTIVE' : 'DISABLED';

    try {
      await this.ensureWorkerAndSyncPlugins();
    } catch (err: unknown) {
      const safeErr = redactSecretValues(
        err instanceof Error ? err.message : String(err),
        this.secretStore.getAllPlainSecretValues(res.record.id)
      );
      if ((rt.status as PluginRuntimeStatus) !== 'FAULTED') {
        rt.status = 'FAULTED';
        rt.lastError = safeErr;
      }
      this.appendHostLog(res.record.id, 'error', `首次加载失败: ${safeErr}`);
      this.emitStateChanged();
    }
    const item = this.getSnapshot().plugins.find((p) => p.id === res.record!.id);
    return {
      ok: true,
      plugin: item,
    };
  }

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    this.database.updateInstalledPlugin(pluginId, { enabled });

    const rt = this.getOrCreateRuntime(pluginId);
    if (!enabled) {
      rt.status = 'DISABLED';
      await this.unloadPluginFromLiveWorker(pluginId);
    } else {
      rt.consecutiveFaults = 0;
      rt.lastError = null;
      rt.lastLiveDayStartTradeDate = null;
      rt.status = 'ACTIVE';
      await this.ensureWorkerAndSyncPlugins().catch(() => {});
    }

    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  setPluginReplayEnabled(pluginId: string, replayEnabled: boolean): PluginManagerSnapshot {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    this.database.updateInstalledPlugin(pluginId, { replayEnabled });
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async savePluginConfig(
    pluginId: string,
    rawConfig: unknown
  ): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    const rt = this.getOrCreateRuntime(pluginId);
    this.hydrateManifestFromRecord(existing, rt);
    const sanitized = rt.manifest
      ? sanitizeConfigValues(rt.manifest.configSchema, rawConfig)
      : parseAndSanitizeConfigJson(
          typeof rawConfig === 'string' ? rawConfig : JSON.stringify(rawConfig ?? {}),
          null
        );
    this.database.updateInstalledPlugin(pluginId, {
      configJson: JSON.stringify(sanitized),
    });

    // 保存修改后的配置可解除 FAULTED 熔断
    if (rt.status === 'FAULTED' && existing.enabled) {
      rt.status = 'ACTIVE';
      rt.consecutiveFaults = 0;
      rt.lastError = null;
    }

    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async savePluginSecret(
    pluginId: string,
    fieldKey: string,
    plainValue: string
  ): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    await this.secretStore.setSecretAsync(pluginId, fieldKey, plainValue);
    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async clearPluginSecret(pluginId: string, fieldKey: string): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    await this.secretStore.clearSecretAsync(pluginId, fieldKey);
    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async reloadPlugin(pluginId: string): Promise<PluginManagerSnapshot> {
    const { record, manifest } = await this.importService.confirmReloadModified(pluginId);
    const rt = this.getOrCreateRuntime(pluginId);
    rt.manifest = manifest;
    rt.revision += 1;
    rt.lastLiveDayStartTradeDate = null;
    rt.consecutiveFaults = 0;
    rt.lastError = null;
    rt.diskSha256 = record.sha256;
    rt.status = record.enabled ? 'ACTIVE' : 'DISABLED';

    await this.ensureWorkerAndSyncPlugins().catch(() => {});
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  private async terminateTransportAndWait(
    transport: PluginWorkerTransport,
    useShutdownRpc: boolean
  ): Promise<void> {
    let exited = false;
    let resolveExit: (() => void) | null = null;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const unsubExit = transport.onExit(() => {
      exited = true;
      resolveExit?.();
    });

    try {
      if (useShutdownRpc && transport === this.worker && this.workerReady) {
        await this.sendRpc((reqId) => ({ type: 'shutdown', reqId }), 1500, 'generic').catch(() => {});
        if (!exited) {
          await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      }
      if (!exited) {
        transport.kill();
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
    } finally {
      unsubExit();
    }
  }

  /** 手动重启插件子进程（彻底释放 V8 ESM 模块缓存并清零崩溃重启配额） */
  async restartWorker(): Promise<PluginManagerSnapshot> {
    this.crashRestartCount = 0;
    this.crashLimitReached = false;
    this.lastCrashError = null;
    if (this.crashRestartTimer !== null) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }

    if (this.worker) {
      const currentWorker = this.worker;
      this.intentionalRestart = true;
      await this.terminateTransportAndWait(currentWorker, true);
      this.cleanupWorkerRefs(currentWorker);
    }

    await this.ensureWorkerAndSyncPlugins().catch(() => {});
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async uninstallPlugin(pluginId: string, removeDataDir = false): Promise<PluginManagerSnapshot> {
    await this.unloadPluginFromLiveWorker(pluginId);
    await this.importService.uninstallPlugin(pluginId, removeDataDir);
    this.runtimeMap.delete(pluginId);
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  private cleanupWorkerRefs(expectedTransport?: PluginWorkerTransport): void {
    if (expectedTransport && this.worker !== expectedTransport) {
      return;
    }
    this.unsubWorkerMsg?.();
    this.unsubWorkerExit?.();
    this.unsubWorkerStderr?.();
    this.unsubWorkerMsg = null;
    this.unsubWorkerExit = null;
    this.unsubWorkerStderr = null;
    this.worker = null;
    this.workerReady = false;
    this.workerReadyPromise = null;
    this.lastEntered = null;
    this.intentionalRestart = false;
    this.killingForWatchdog = false;
    this.resetLiveDayStartMarkers();
    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(reqId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new Error('插件子进程已关闭'));
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    if (this.crashRestartTimer !== null) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }
    const replayStops = [...this.activeReplayWorkers].map((rw) =>
      this.terminateTransportAndWait(rw, false)
    );
    this.activeReplayWorkers.clear();

    if (this.worker) {
      const currentWorker = this.worker;
      this.intentionalRestart = true;
      await this.terminateTransportAndWait(currentWorker, true);
      this.cleanupWorkerRefs(currentWorker);
    }
    await Promise.all(replayStops);
  }
}
