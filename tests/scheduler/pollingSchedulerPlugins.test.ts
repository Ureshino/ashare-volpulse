import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shanghaiToTimestampMs } from '../../src/core';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import type { HithinkProvider, MarketDataProvider } from '../../src/main/providers';
import { PollingScheduler } from '../../src/main/scheduler/pollingScheduler';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
} from '../../src/shared/pluginTypes';
import type { AlertEventInput, QuoteSnapshot } from '../../src/shared/types';

const WORKER_ENTRY_PATH = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const tempDirs: string[] = [];
const hostsToDispose: PluginHost[] = [];
const dbsToClose: AppDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').slice(4),
  };
}

function makeFakeProvider(
  nowMs: () => number,
  tradeDate: string
): MarketDataProvider {
  return {
    id: 'tencent',
    fetchBatchSnapshots: vi.fn(async (symbols) => {
      const m = new Map<string, QuoteSnapshot>();
      for (const s of symbols) {
        m.set(s, {
          symbol: s,
          name: s === '600519.SH' ? '贵州茅台' : s,
          price: s === '600519.SH' ? 1520 : 3500,
          prevClose: s === '600519.SH' ? 1500 : 3480,
          open: s === '600519.SH' ? 1505 : 3490,
          high: s === '600519.SH' ? 1525 : 3510,
          low: s === '600519.SH' ? 1500 : 3485,
          changeAmt: 20,
          changePct: 1.33,
          volumeShares: 200_000,
          turnover: 300_000_000,
          tradeDate,
          timestampMs: nowMs(),
          source: 'tencent',
        });
      }
      return m;
    }),
    fetchIntradayMinutes: vi.fn(async () => []),
    searchTickers: vi.fn(async () => []),
    healthCheck: vi.fn(async () => ({ provider: 'tencent' as const, ok: true, latencyMs: 5, error: null })),
  };
}

function makeFakeHithink(tradeDate: string, prevDate: string): HithinkProvider {
  return {
    id: 'hithink',
    isConfigured: () => false,
    fetchTradingDays: vi.fn(async () => [
      { date: prevDate, isOpen: true },
      { date: tradeDate, isOpen: true },
    ]),
    fetchBatchSnapshots: vi.fn(async () => new Map()),
    fetchIntradayMinutes: vi.fn(async () => []),
    searchTickers: vi.fn(async () => []),
    healthCheck: vi.fn(async () => ({ provider: 'hithink' as const, ok: false, latencyMs: 0, error: 'none' })),
  } as unknown as HithinkProvider;
}

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

afterEach(async () => {
  while (hostsToDispose.length > 0) {
    await hostsToDispose.pop()!.dispose();
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PollingScheduler non-blocking plugin integration', () => {
  it('delivers MarketDashboardState with 0ms wait even when plugin evaluation is slow, separates overlay/badge callbacks, and enforces symbol/index/auction guards', async () => {
    const root = makeTempDir('volpulse-sched-plugin-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    db.upsertTradingDays([
      { date: '2026-12-24', isOpen: true },
      { date: '2026-12-25', isOpen: true },
    ]);
    db.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });
    db.upsertWatchlistItem({
      symbol: '300750.SZ',
      name: '宁德时代',
      sortOrder: 1,
      alertEnabled: false, // 关停提醒：插件信号必须被拦截
      customThresholdsJson: null,
    });

    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    const pluginPath = path.join(root, 'live-test.js');
    fs.writeFileSync(
      pluginPath,
      `
export default {
  apiVersion: 1,
  id: 'test.live-sched',
  name: '实盘调度测试插件',
  version: '1.0.0',
  description: '同时输出信号、叠加线与胶囊',
  allowAuctionSignals: true,
  evaluate(ctx) {
    const data = new Array(241).fill(null);
    data[ctx.slotIndex] = 1518;
    return {
      signals: [
        { symbol: '600519.SH', signalKey: 'S_MAOTAI', tone: 'up', tag: '做T买', message: '茅台触发' },
        { symbol: '300750.SZ', signalKey: 'S_CATL', tone: 'up', tag: '应拦截', message: '宁德关停提醒应被拦截' },
        { symbol: '000001.SH', signalKey: 'S_SH', tone: 'down', tag: '指数拦截', message: '上证关停提醒应被拦截' },
        { symbol: 'MARKET_TOTAL', signalKey: 'S_TOTAL', tone: 'up', tag: '两市', message: '两市触发' }
      ],
      overlays: {
        '600519.SH': {
          lines: [{ id: 'l1', name: '测试线', axis: 'price', color: '#f59e0b', data }]
        }
      },
      badges: {
        '600519.SH': [{ text: '做T中', tone: 'up' }]
      }
    };
  }
};
`,
      'utf8'
    );

    const commit = await host.commitImport(host.previewImportFile(pluginPath).previewToken);
    expect(commit.ok).toBe(true);

    let nowMs = shanghaiToTimestampMs('2026-12-25', 10, 5, 10);
    const provider = makeFakeProvider(() => nowMs, '2026-12-25');
    const stateEvents: number[] = [];
    const alerts: AlertEventInput[] = [];
    const overlaysReceived: LivePluginOverlaysPayload[] = [];
    const badgesReceived: LivePluginBadgesPayload[] = [];

    // 注入延迟的 evaluateLiveFrame 模拟慢插件，验证 tickOnce 绝对不阻塞等待插件 RPC
    const origEval = host.evaluateLiveFrame.bind(host);
    vi.spyOn(host, 'evaluateLiveFrame').mockImplementation(async (frame) => {
      await new Promise((r) => setTimeout(r, 120));
      return origEval(frame);
    });

    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: provider,
      secondarySnapshotProvider: provider,
      hithinkProvider: makeFakeHithink('2026-12-25', '2026-12-24'),
      primaryIntradayProvider: provider,
      secondaryIntradayProvider: provider,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
      indexThresholds: {
        '000001.SH': { enabled: false }, // 显式关停上证指数提醒
      },
      onStateUpdate: () => stateEvents.push(Date.now()),
      onAlertTriggered: (ev) => alerts.push(ev),
      pluginHost: host,
      onPluginOverlaysUpdated: (p) => overlaysReceived.push(p),
      onPluginBadgesUpdated: (p) => badgesReceived.push(p),
    });

    const t0 = Date.now();
    await scheduler.tickOnce();
    const tickDuration = Date.now() - t0;

    // 关键断言：tickOnce 0ms 非阻塞，远快于 120ms 插件延迟，此时尚未等到插件返回就已经推送了看板状态
    expect(stateEvents).toHaveLength(1);
    expect(tickDuration).toBeLessThan(100);

    // 等待异步插件帧落地
    await waitFor(() => overlaysReceived.length >= 1 && badgesReceived.length >= 1);
    expect(overlaysReceived[0].bySymbol['600519.SH']?.lines).toHaveLength(1);
    expect(badgesReceived[0].bySymbol['600519.SH']?.[0]?.text).toBe('做T中');

    // 守卫验证：600519.SH 与 MARKET_TOTAL 放行；300750.SZ（自选关提醒）与 000001.SH（指数关提醒）均被拦截
    const pluginAlerts = alerts.filter((a) => a.eventType === 'PLUGIN_SIGNAL');
    expect(pluginAlerts.map((a) => a.symbol).sort()).toEqual(['600519.SH', 'MARKET_TOTAL']);

    // R-P1-1：同一 60 秒窗口连发超 5 条信号时，宿主必须将 rate_limit_window 拦截记录为中文警告日志
    vi.spyOn(host, 'evaluateLiveFrame').mockResolvedValueOnce({
      timedOut: false,
      stale: false,
      overlaysBySymbol: {},
      badgesBySymbol: {},
      warnings: [],
      signals: Array.from({ length: 6 }, (_, i) => ({
        pluginId: 'test.live-sched',
        pluginName: '实盘调度测试插件',
        symbol: '600519.SH',
        signalKey: `BURST_${i}`,
        tone: 'up' as const,
        tag: '高频测试',
        message: `爆发信号 ${i}`,
        cooldownMinutes: 0,
        oncePerDay: false,
        chartMarker: null,
      })),
    });
    const prevBadgeCount = badgesReceived.length;
    await scheduler.tickOnce();
    await waitFor(() => badgesReceived.length > prevBadgeCount);
    expect(
      host.getLogs('test.live-sched').some((l) => l.message.includes('触发 60 秒窗口限流上限'))
    ).toBe(true);

    scheduler.stop();
  });
});
