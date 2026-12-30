import { describe, expect, it, vi } from 'vitest';
import {
  FAILOVER_FAILURE_THRESHOLD,
  HITHINK_FALLBACK_MIN_INTERVAL_SEC,
  MAX_BACKOFF_INTERVAL_SEC,
  PRIMARY_RECOVERY_PROBE_INTERVAL_MS,
} from '../../src/shared/constants';
import type { ProviderId, QuoteSnapshot } from '../../src/shared/types';
import { ProviderRequestError, type MarketDataProvider } from '../../src/main/providers';
import { SnapshotFailoverManager } from '../../src/main/scheduler/snapshotFailoverManager';

function makeSnap(symbol: string, source: ProviderId): QuoteSnapshot {
  return {
    symbol,
    name: symbol,
    price: 3500,
    prevClose: 3490,
    open: 3495,
    high: 3510,
    low: 3490,
    changeAmt: 10,
    changePct: 0.29,
    volumeShares: 1_000_000,
    turnover: 1e10,
    tradeDate: '2026-11-27',
    timestampMs: Date.UTC(2026, 10, 27, 2, 0, 0),
    source,
  };
}

function createStubProvider(
  id: ProviderId,
  overrides: Partial<MarketDataProvider> = {}
): MarketDataProvider {
  return {
    id,
    fetchBatchSnapshots: vi.fn(async () => new Map([['000001.SH', makeSnap('000001.SH', id)]])),
    fetchIntradayMinutes: vi.fn(async () => []),
    searchTickers: vi.fn(async () => []),
    healthCheck: vi.fn(async () => ({ provider: id, ok: true, latencyMs: 10, error: null })),
    ...overrides,
  };
}

describe('SnapshotFailoverManager (standalone)', () => {
  it('fails over primary -> secondary -> hithink -> primary and clamps backoff/interval properly', async () => {
    const primaryFail = new Error('primary timeout');
    const secondaryRateLimit = new ProviderRequestError({
      provider: 'sina',
      message: 'HTTP 429',
      rateLimited: true,
    });
    const hithinkRateLimit = new ProviderRequestError({
      provider: 'hithink',
      message: 'code 4001',
      rateLimited: true,
    });

    const primary = createStubProvider('tencent', {
      fetchBatchSnapshots: vi.fn(async () => {
        throw primaryFail;
      }),
      healthCheck: vi.fn(async () => ({ provider: 'tencent' as const, ok: false, latencyMs: 5, error: 'down' })),
    });
    const secondary = createStubProvider('sina');
    const hithink = {
      id: 'hithink' as const,
      isConfigured: vi.fn(() => true),
      fetchBatchSnapshots: vi.fn(
        async () => new Map([['000001.SH', makeSnap('000001.SH', 'hithink')]])
      ),
      healthCheck: vi.fn(async () => ({ provider: 'hithink' as const, ok: true, latencyMs: 15, error: null })),
    };

    const manager = new SnapshotFailoverManager({
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      configuredIntervalSec: 3,
    });

    const names = new Map([['000001.SH', '上证指数']]);
    let now = 1_000_000;

    // 1. 主源连续失败未达阈值时退避翻倍且保持主源
    for (let i = 1; i < FAILOVER_FAILURE_THRESHOLD; i++) {
      const res = await manager.pollSnapshots({ symbols: ['000001.SH'], nameLookup: names, nowMs: now });
      expect(res).toBeNull();
      expect(manager.getActiveProviderId()).toBe('tencent');
      expect(manager.getStatus().consecutiveFailures).toBe(i);
      now += 3_000;
    }
    expect(manager.getEffectiveIntervalSec()).toBe(12);

    // 2. 第 3 次主源失败：立即切到备源（sina）并在当次 poll 补拉成功
    const resFromSecondary = await manager.pollSnapshots({
      symbols: ['000001.SH'],
      nameLookup: names,
      nowMs: now,
    });
    expect(resFromSecondary?.get('000001.SH')?.source).toBe('sina');
    expect(manager.getActiveProviderId()).toBe('sina');
    expect(manager.getStatus().consecutiveFailures).toBe(0);
    // 成功后退避平滑回落一半（24 -> 12）
    expect(manager.getEffectiveIntervalSec()).toBe(12);

    // 3. 备源触发限流（429）：立刻切到末端兜底源（hithink），并强制低频 >= 15s
    vi.mocked(secondary.fetchBatchSnapshots).mockRejectedValueOnce(secondaryRateLimit);
    now += 12_000;
    const resFromHithink = await manager.pollSnapshots({
      symbols: ['000001.SH'],
      nameLookup: names,
      nowMs: now,
    });
    expect(resFromHithink?.get('000001.SH')?.source).toBe('hithink');
    expect(manager.getActiveProviderId()).toBe('hithink');
    expect(manager.getEffectiveIntervalSec()).toBeGreaterThanOrEqual(HITHINK_FALLBACK_MIN_INTERVAL_SEC);

    // 4. 末端兜底源触发限流且主源恢复：自动回切主源并成功拿到主源快照
    vi.mocked(hithink.fetchBatchSnapshots).mockRejectedValueOnce(hithinkRateLimit);
    vi.mocked(primary.fetchBatchSnapshots).mockResolvedValueOnce(
      new Map([['000001.SH', makeSnap('000001.SH', 'tencent')]])
    );
    now += 15_000;
    const resBackToPrimary = await manager.pollSnapshots({
      symbols: ['000001.SH'],
      nameLookup: names,
      nowMs: now,
    });
    expect(resBackToPrimary?.get('000001.SH')?.source).toBe('tencent');
    expect(manager.getActiveProviderId()).toBe('tencent');
    expect(manager.getEffectiveIntervalSec()).toBeLessThanOrEqual(MAX_BACKOFF_INTERVAL_SEC);
  });

  it('probes primary recovery after cooldown and recovers secondary when stuck on hithink', async () => {
    const primary = createStubProvider('tencent', {
      healthCheck: vi.fn(async () => ({ provider: 'tencent' as const, ok: false, latencyMs: 5, error: 'down' })),
    });
    const secondary = createStubProvider('sina', {
      healthCheck: vi.fn(async () => ({ provider: 'sina' as const, ok: true, latencyMs: 8, error: null })),
    });
    const hithink = {
      id: 'hithink' as const,
      isConfigured: vi.fn(() => true),
      fetchBatchSnapshots: vi.fn(async () => new Map([['000001.SH', makeSnap('000001.SH', 'hithink')]])),
      healthCheck: vi.fn(async () => ({ provider: 'hithink' as const, ok: true, latencyMs: 12, error: null })),
    };

    const manager = new SnapshotFailoverManager({
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      configuredIntervalSec: 3,
    });

    const t0 = 5_000_000;
    // 两次限流直接推入 hithink 兜底
    expect(
      manager.recordFailure(
        new ProviderRequestError({ provider: 'tencent', message: '429', rateLimited: true }),
        t0
      )
    ).toBe(true);
    expect(manager.getActiveProviderId()).toBe('sina');
    expect(
      manager.recordFailure(
        new ProviderRequestError({ provider: 'sina', message: '429', rateLimited: true }),
        t0 + 1_000
      )
    ).toBe(true);
    expect(manager.getActiveProviderId()).toBe('hithink');

    // 冷却期内不探测
    await manager.maybeProbePrimaryRecovery(t0 + 10_000);
    expect(primary.healthCheck).not.toHaveBeenCalled();

    // 冷却期满后探测：主源仍异常但第一备源已恢复 → 优先退出同花顺切回 sina
    await manager.maybeProbePrimaryRecovery(t0 + 1_000 + PRIMARY_RECOVERY_PROBE_INTERVAL_MS);
    expect(primary.healthCheck).toHaveBeenCalledTimes(1);
    expect(secondary.healthCheck).toHaveBeenCalledTimes(1);
    expect(manager.getActiveProviderId()).toBe('sina');

    // 再次冷却期满且主源恢复 → 回切主源 tencent
    vi.mocked(primary.healthCheck).mockResolvedValueOnce({
      provider: 'tencent',
      ok: true,
      latencyMs: 6,
      error: null,
    });
    await manager.maybeProbePrimaryRecovery(t0 + 1_000 + PRIMARY_RECOVERY_PROBE_INTERVAL_MS * 2);
    expect(manager.getActiveProviderId()).toBe('tencent');
  });

  it('skips unconfigured hithink and immediately recovers to primary when hithink key is cleared', () => {
    let configured = false;
    const primary = createStubProvider('tencent');
    const secondary = createStubProvider('sina');
    const hithink = {
      id: 'hithink' as const,
      isConfigured: () => configured,
      fetchBatchSnapshots: vi.fn(async () => new Map()),
      healthCheck: vi.fn(async () => ({ provider: 'hithink' as const, ok: false, latencyMs: 0, error: null })),
    };

    const manager = new SnapshotFailoverManager({
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      configuredIntervalSec: 5,
    });

    // 未配置同花顺时，备源失败直接绕过 hithink 回到主源
    expect(manager.selectNextFallbackProvider('sina')).toBe('tencent');

    // 已配置时进入 hithink，随后运行期清空 Key → 立即切回主源并恢复默认间隔
    configured = true;
    manager.recordFailure(
      new ProviderRequestError({ provider: 'tencent', message: '429', rateLimited: true }),
      1000
    );
    manager.recordFailure(
      new ProviderRequestError({ provider: 'sina', message: '429', rateLimited: true }),
      2000
    );
    expect(manager.getActiveProviderId()).toBe('hithink');

    configured = false;
    expect(manager.recoverFromClearedHithinkKey(3000)).toBe(true);
    expect(manager.getActiveProviderId()).toBe('tencent');
    expect(manager.getEffectiveIntervalSec()).toBe(5);
  });
});
