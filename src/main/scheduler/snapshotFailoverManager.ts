import {
  DEFAULT_POLLING_INTERVAL_SEC,
  FAILOVER_FAILURE_THRESHOLD,
  HITHINK_FALLBACK_MIN_INTERVAL_SEC,
  MAX_BACKOFF_INTERVAL_SEC,
  PRIMARY_RECOVERY_PROBE_INTERVAL_MS,
} from '../../shared/constants';
import type { ProviderId, QuoteSnapshot } from '../../shared/types';
import {
  ProviderRequestError,
  type HithinkProvider,
  type MarketDataProvider,
} from '../providers';
import { clampPollingInterval } from './schedulerHelpers';

export interface SnapshotFailoverManagerOptions {
  primarySnapshotProvider: MarketDataProvider;
  secondarySnapshotProvider: MarketDataProvider;
  hithinkProvider: Pick<HithinkProvider, 'id' | 'fetchBatchSnapshots' | 'healthCheck' | 'isConfigured'>;
  configuredIntervalSec?: number;
}

export interface SnapshotFailoverStatus {
  activeSnapshotProvider: ProviderId;
  configuredIntervalSec: number;
  effectiveIntervalSec: number;
  consecutiveFailures: number;
  lastUpdatedAt: number | null;
  lastLatencyMs: number | null;
}

/**
 * 快照源选择、自适应退避、主备/兜底故障转移与主源恢复探测管理器。
 * 不依赖数据库、告警引擎或完整调度器，可独立单测。
 */
export class SnapshotFailoverManager {
  private primarySnapshot: MarketDataProvider;
  private secondarySnapshot: MarketDataProvider;
  private readonly hithink: SnapshotFailoverManagerOptions['hithinkProvider'];

  private activeSnapshotProvider: ProviderId;
  private configuredIntervalSec: number;
  private effectiveIntervalSec: number;
  private consecutiveFailures = 0;
  private lastPrimaryProbeAt = 0;
  private lastUpdatedAt: number | null = null;
  private lastLatencyMs: number | null = null;

  constructor(options: SnapshotFailoverManagerOptions) {
    this.primarySnapshot = options.primarySnapshotProvider;
    this.secondarySnapshot = options.secondarySnapshotProvider;
    this.hithink = options.hithinkProvider;
    this.activeSnapshotProvider = options.primarySnapshotProvider.id;
    this.configuredIntervalSec = clampPollingInterval(
      options.configuredIntervalSec ?? DEFAULT_POLLING_INTERVAL_SEC
    );
    this.effectiveIntervalSec = this.configuredIntervalSec;
  }

  getStatus(): SnapshotFailoverStatus {
    return {
      activeSnapshotProvider: this.activeSnapshotProvider,
      configuredIntervalSec: this.configuredIntervalSec,
      effectiveIntervalSec: this.effectiveIntervalSec,
      consecutiveFailures: this.consecutiveFailures,
      lastUpdatedAt: this.lastUpdatedAt,
      lastLatencyMs: this.lastLatencyMs,
    };
  }

  getActiveProviderId(): ProviderId {
    return this.activeSnapshotProvider;
  }

  getEffectiveIntervalSec(): number {
    return this.effectiveIntervalSec;
  }

  markUpdatedAt(nowMs: number): void {
    this.lastUpdatedAt = nowMs;
  }

  updateConfiguredInterval(intervalSec: number): void {
    this.configuredIntervalSec = clampPollingInterval(intervalSec);
    if (this.activeSnapshotProvider !== 'hithink') {
      this.effectiveIntervalSec =
        this.consecutiveFailures > 0
          ? Math.max(this.configuredIntervalSec, this.effectiveIntervalSec)
          : this.configuredIntervalSec;
    }
  }

  /**
   * 动态切换主备快照源（如设置页热开启/热关闭自定义 HTTP 数据源），立即重置退避与恢复探测状态。
   */
  updateProviders(
    next: {
      primarySnapshotProvider: MarketDataProvider;
      secondarySnapshotProvider: MarketDataProvider;
    },
    nowMs: number
  ): void {
    this.primarySnapshot = next.primarySnapshotProvider;
    this.secondarySnapshot = next.secondarySnapshotProvider;
    this.activeSnapshotProvider = next.primarySnapshotProvider.id;
    this.consecutiveFailures = 0;
    this.effectiveIntervalSec = this.configuredIntervalSec;
    this.lastPrimaryProbeAt = nowMs;
  }

  /**
   * 运行时清除同花顺 Key 后，若当前滞留在同花顺兜底且已无其他可用凭据，立即切回主公开源。
   * 返回 true 表示已触发切回。
   */
  recoverFromClearedHithinkKey(nowMs: number): boolean {
    if (this.activeSnapshotProvider !== 'hithink' || this.hithink.isConfigured()) {
      return false;
    }
    this.activeSnapshotProvider = this.primarySnapshot.id;
    this.consecutiveFailures = 0;
    this.effectiveIntervalSec = this.configuredIntervalSec;
    this.lastPrimaryProbeAt = nowMs;
    return true;
  }

  getProviderById(
    id: ProviderId
  ): Pick<MarketDataProvider, 'id' | 'fetchBatchSnapshots' | 'healthCheck'> {
    if (id === this.primarySnapshot.id) return this.primarySnapshot;
    if (id === this.secondarySnapshot.id) return this.secondarySnapshot;
    return this.hithink;
  }

  /** 若当前已降级至备源或末端兜底源，到达冷却期后按优先级探测主源（及第一备源）恢复情况 */
  async maybeProbePrimaryRecovery(nowMs: number): Promise<void> {
    if (this.activeSnapshotProvider === this.primarySnapshot.id) return;
    if (nowMs - this.lastPrimaryProbeAt < PRIMARY_RECOVERY_PROBE_INTERVAL_MS) return;

    this.lastPrimaryProbeAt = nowMs;

    try {
      const primaryHealth = await this.primarySnapshot.healthCheck();
      if (primaryHealth.ok) {
        this.activeSnapshotProvider = this.primarySnapshot.id;
        this.consecutiveFailures = 0;
        return;
      }
    } catch {
      // 探测异常视作未恢复
    }

    // 若当前滞留在同花顺紧急低频兜底，且主源仍不可用，顺带探测第一备源（新浪）是否已恢复
    if (this.activeSnapshotProvider === 'hithink') {
      try {
        const secondaryHealth = await this.secondarySnapshot.healthCheck();
        if (secondaryHealth.ok) {
          this.activeSnapshotProvider = this.secondarySnapshot.id;
          this.consecutiveFailures = 0;
        }
      } catch {
        // 维持当前兜底源
      }
    }
  }

  /**
   * 拉取批量实时快照，内置主源恢复探测与触发切源后的即时备源补拉。
   * 返回成功拉取到的快照 Map；若全部尝试均失败或调度已停止则返回 null。
   */
  async pollSnapshots(params: {
    symbols: readonly string[];
    nameLookup: ReadonlyMap<string, string>;
    nowMs: number;
    isStopped?: () => boolean;
  }): Promise<Map<string, QuoteSnapshot> | null> {
    const { symbols, nameLookup, nowMs, isStopped } = params;

    // 若当前滞留在同花顺兜底但运行期已无可用 Key，立即切回主公开源，避免继续请求空凭据并死等 5 分钟探测冷却
    this.recoverFromClearedHithinkKey(nowMs);

    await this.maybeProbePrimaryRecovery(nowMs);
    if (isStopped?.()) return null;

    const attemptPoll = async (providerId: ProviderId): Promise<Map<string, QuoteSnapshot>> => {
      const provider = this.getProviderById(providerId);
      const started = performance.now();
      const snapshots = await provider.fetchBatchSnapshots(symbols, nameLookup);
      this.lastLatencyMs = Math.round((performance.now() - started) * 10) / 10;
      this.lastUpdatedAt = nowMs;
      return snapshots;
    };

    try {
      const snapshots = await attemptPoll(this.activeSnapshotProvider);
      if (isStopped?.()) return null;
      this.recordSuccess();
      return snapshots;
    } catch (err) {
      if (isStopped?.()) return null;
      const switched = this.recordFailure(err, nowMs);
      if (switched) {
        // 刚刚触发主备切换时立即用新备源补拉一次，避免多等一个周期
        try {
          const fallbackSnapshots = await attemptPoll(this.activeSnapshotProvider);
          if (isStopped?.()) return null;
          this.recordSuccess();
          return fallbackSnapshots;
        } catch (fallbackErr) {
          if (isStopped?.()) return null;
          this.recordFailure(fallbackErr, nowMs);
        }
      }
      return null;
    }
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;

    if (this.activeSnapshotProvider === 'hithink') {
      this.effectiveIntervalSec = Math.max(
        HITHINK_FALLBACK_MIN_INTERVAL_SEC,
        this.configuredIntervalSec
      );
    } else if (this.effectiveIntervalSec > this.configuredIntervalSec) {
      this.effectiveIntervalSec = Math.max(
        this.configuredIntervalSec,
        Math.floor(this.effectiveIntervalSec / 2)
      );
    }
  }

  /** 记录一次拉取失败；返回是否触发了主备源切换 */
  recordFailure(err: unknown, nowMs: number): boolean {
    this.consecutiveFailures += 1;
    const isRateLimited = err instanceof ProviderRequestError && err.rateLimited;
    const isCustomNonRetryable =
      err instanceof ProviderRequestError &&
      err.provider === 'custom' &&
      !err.retryable;

    // 自定义源不可重试错误（如 401/403/404）直接即刻切回健康备源，避免无故退避翻倍降频
    if (!isCustomNonRetryable) {
      this.effectiveIntervalSec = Math.min(
        MAX_BACKOFF_INTERVAL_SEC,
        Math.max(this.configuredIntervalSec, this.effectiveIntervalSec) * 2
      );
    }

    const isHithinkUnconfigured =
      this.activeSnapshotProvider === 'hithink' && !this.hithink.isConfigured();
    const shouldFailover =
      isHithinkUnconfigured ||
      isCustomNonRetryable ||
      isRateLimited ||
      this.consecutiveFailures >= FAILOVER_FAILURE_THRESHOLD;
    if (!shouldFailover) {
      return false;
    }

    const nextProvider = this.selectNextFallbackProvider(this.activeSnapshotProvider);
    if (!nextProvider || nextProvider === this.activeSnapshotProvider) {
      return false;
    }

    this.activeSnapshotProvider = nextProvider;
    this.consecutiveFailures = 0;
    this.lastPrimaryProbeAt = nowMs;

    if (nextProvider === 'hithink') {
      this.effectiveIntervalSec = Math.max(
        this.effectiveIntervalSec,
        HITHINK_FALLBACK_MIN_INTERVAL_SEC
      );
    }

    return true;
  }

  selectNextFallbackProvider(current: ProviderId): ProviderId | null {
    if (current === this.primarySnapshot.id) {
      return this.secondarySnapshot.id;
    }
    if (current === this.secondarySnapshot.id) {
      return this.hithink.isConfigured() ? 'hithink' : this.primarySnapshot.id;
    }
    if (current === 'hithink') {
      return this.primarySnapshot.id;
    }
    return this.primarySnapshot.id;
  }
}
