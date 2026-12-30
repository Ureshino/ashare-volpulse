import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import { InteractiveReplayController } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import { MONITORED_INDEX_SYMBOLS, REPLAY_ALERT_PREFIX } from '../../src/shared/constants';
import type { IntradayBarRow, MonitorConfig } from '../../src/shared/types';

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

function seedReplayDay(db: AppDatabase, tradeDate: string, spikeAtMinute120 = false): void {
  const allSymbols = [...MONITORED_INDEX_SYMBOLS, '600519.SH'];
  const bars: IntradayBarRow[] = [];

  for (const symbol of allSymbols) {
    const isStock = symbol === '600519.SH';
    const basePrice = isStock ? 100 : 3300;
    const auctionTurnover = isStock ? 10_000_000 : 1.2e10;
    db.upsertAuctionSnapshot({
      symbol,
      tradeDate,
      openPrice: basePrice,
      auctionTurnover,
      capturedAt: shanghaiToTimestampMs(tradeDate, 9, 25, 0),
    });

    let cum = auctionTurnover;
    let cumVol = isStock ? 100_000 : 1_000_000;
    for (let m = 0; m < 240; m++) {
      // 在第 120 分钟制造极端冲高 200 元、第 180 分钟制造极端暴跌 50 元，供防前视探针严格检测
      let price = basePrice + m * 0.01;
      if (spikeAtMinute120 && isStock && m === 120) price = 200;
      if (spikeAtMinute120 && isStock && m === 180) price = 50;
      const barTurnover = isStock ? 1_000_000 : 2.5e9;
      cum += barTurnover;
      cumVol += Math.round(barTurnover / price);
      bars.push({
        symbol,
        tradeDate,
        minuteIndex: m,
        minuteStr: minuteIndexToLabel(m),
        price,
        cumVolume: cumVol,
        cumTurnover: cum,
        barTurnover,
        source: 'tencent',
      });
    }
  }

  db.upsertIntradayBars(bars);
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

describe('InteractiveReplayController plugin integration (anti-look-ahead, sparse Seek & race guard)', () => {
  it('enforces strict anti-look-ahead across all 241 frames, runs REPLAY lifecycle with empty secrets and zero onAlert/onSchedule/DB writes, and slices sparse overlays deterministically', async () => {
    const root = makeTempDir('volpulse-replay-probe-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);

    db.upsertTradingDays([
      { date: '2026-11-24', isOpen: true },
      { date: '2026-11-25', isOpen: true },
    ]);
    db.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });
    seedReplayDay(db, '2026-11-24', false);
    seedReplayDay(db, '2026-11-25', true);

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

    const probeReportPath = path.join(root, 'probe-report.json');
    const probePluginPath = path.join(root, 'anti-lookahead-probe.js');
    fs.writeFileSync(
      probePluginPath,
      `
import fs from 'node:fs';
export default {
  apiVersion: 1,
  id: 'test.replay-probe',
  name: '防前视回放探针',
  version: '1.0.0',
  description: '断言 241 帧绝无前视泄露、无密钥、无 onAlert/onSchedule 调用',
  supportsReplay: true,
  subscribeAlerts: 'all',
  scheduleIntervalSec: 5,
  configSchema: {
    global: [
      { key: 'secretTok', label: '密钥', type: 'secret' },
      { key: 'triggerStep', label: '触发槽位', type: 'number', default: 10, min: 1, max: 200 }
    ]
  },
  onInit(ctx) {
    if (ctx.mode !== 'REPLAY') return;
    ctx.store.events = ['onInit:' + Object.keys(ctx.secrets).length];
    ctx.store.lookaheadViolations = [];
    ctx.store.evalFrames = 0;
  },
  onDayStart(ctx) {
    if (ctx.mode !== 'REPLAY') return;
    ctx.store.events.push('onDayStart:' + ctx.tradeDate + ':' + Object.keys(ctx.secrets).length);
  },
  onSchedule() {
    throw new Error('onSchedule must NEVER run in REPLAY');
  },
  onAlert() {
    throw new Error('onAlert must NEVER run in REPLAY');
  },
  evaluate(ctx) {
    if (!ctx.isReplay) return {};
    ctx.store.evalFrames += 1;
    const stock = ctx.watchlist.find((w) => w.symbol === '600519.SH');
    if (stock) {
      const maxAllowedMinute = ctx.slotIndex - 1;
      for (const bar of stock.todaySeries) {
        if (bar.minuteIndex > maxAllowedMinute) {
          ctx.store.lookaheadViolations.push('bar:' + ctx.slotIndex + ':' + bar.minuteIndex);
        }
      }
      // 第 120 分钟才涨到 200，第 180 分钟才跌到 50：在此之前 high/low 绝对不可看到
      if (ctx.slotIndex <= 120 && stock.quote && stock.quote.high >= 199) {
        ctx.store.lookaheadViolations.push('high:' + ctx.slotIndex + ':' + stock.quote.high);
      }
      if (ctx.slotIndex <= 180 && stock.quote && stock.quote.low <= 51) {
        ctx.store.lookaheadViolations.push('low:' + ctx.slotIndex + ':' + stock.quote.low);
      }
      const vwap = ctx.helpers.calcVwapSeries(stock);
      for (let s = ctx.slotIndex + 1; s < vwap.length; s++) {
        if (vwap[s] !== null) {
          ctx.store.lookaheadViolations.push('vwap:' + ctx.slotIndex + ':' + s);
          break;
        }
      }

      if (ctx.slotIndex === 240) {
        fs.writeFileSync(${JSON.stringify(probeReportPath)}, JSON.stringify({
          events: ctx.store.events,
          evalFrames: ctx.store.evalFrames,
          lookaheadViolations: ctx.store.lookaheadViolations,
        }));
      }

      const signals = [];
      if (ctx.slotIndex === Number(ctx.config.global.triggerStep)) {
        signals.push({
          symbol: '600519.SH',
          signalKey: 'PROBE_SIG',
          tone: 'up',
          tag: '探针买点',
          message: '回放探针在槽位 ' + ctx.slotIndex + ' 触发',
          chartMarker: { label: 'P买', shape: 'triangleUp', color: '#f85149' },
        });
      }

      return {
        signals,
        overlays: {
          '600519.SH': {
            lines: [{ id: 'vwap', name: '探针VWAP', axis: 'price', color: '#f59e0b', data: vwap }],
          },
        },
        badges: {
          '600519.SH': [{ text: 'S' + ctx.slotIndex, tone: 'accent' }],
        },
      };
    }
    return {};
  }
};
`,
      'utf8'
    );

    // 导入并配置密钥，停用实盘但保持回放启用（验证懒启动与 REPLAY 零密钥注入）
    const commit = await host.commitImport(host.previewImportFile(probePluginPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });
    expect(commit.ok).toBe(true);
    await host.savePluginSecret('test.replay-probe', 'secretTok', 'LIVE_ONLY_SECRET_DO_NOT_LEAK');

    const liveConfig: MonitorConfig = { ...DEFAULT_MONITOR_CONFIG };
    const controller = new InteractiveReplayController({
      database: db,
      getLiveMonitorConfig: () => liveConfig,
      pluginHost: host,
    });

    const loaded = await controller.loadDate('2026-11-25');
    expect(loaded.tradeDate).toBe('2026-11-25');
    expect(loaded.replayPlugins?.error).toBeNull();
    expect(loaded.replayPlugins?.stats[0]?.triggerCount).toBe(1);

    // 验证探针报告：0 前视违规、严格 241 帧、onInit/onDayStart 顺序且 secrets 为空 {}
    const report = JSON.parse(fs.readFileSync(probeReportPath, 'utf8')) as {
      events: string[];
      evalFrames: number;
      lookaheadViolations: string[];
    };
    expect(report.events).toEqual(['onInit:0', 'onDayStart:2026-11-25:0']);
    expect(report.evalFrames).toBe(241);
    expect(report.lookaheadViolations).toEqual([]);

    // 回放绝不写实盘数据库
    expect(db.getAlertEvents(undefined, 100)).toHaveLength(0);
    const pluginAlerts = loaded.alerts.filter((a) => a.eventType === 'PLUGIN_SIGNAL');
    expect(pluginAlerts).toHaveLength(1);
    expect(pluginAlerts[0].message.startsWith(REPLAY_ALERT_PREFIX)).toBe(true);

    // 稀疏曲线截断与任意 Seek 确定性验证：Seek 到 step 5 时，槽位 6..240 必须严格为 null，胶囊为 S5
    const s5 = await controller.seek(5);
    const vwapLineAt5 = s5.replayPlugins?.overlaysBySymbol['600519.SH']?.lines[0];
    expect(vwapLineAt5?.data[5]).not.toBeNull();
    expect(vwapLineAt5?.data.slice(6).every((v) => v === null)).toBe(true);
    expect(s5.replayPlugins?.badgesBySymbol['600519.SH']?.[0]?.text).toBe('S5');

    // 临时调参 triggerStep=25 即时重算
    const tuned = await controller.updateReplayPlugins({
      configOverrides: {
        'test.replay-probe': { global: { triggerStep: 25 }, perSymbol: {} },
      },
    });
    expect(tuned.replayPlugins?.isCustomConfig).toBe(true);
    const tunedAt240 = await controller.seek(240);
    expect(
      tunedAt240.alerts.find((a) => a.eventType === 'PLUGIN_SIGNAL')?.message
    ).toContain('槽位 25');

    controller.dispose();
  });

  it('discards stale computeGeneration RPC responses under concurrent calls and falls back cleanly when plugin worker fails', async () => {
    const root = makeTempDir('volpulse-replay-race-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);

    db.upsertTradingDays([
      { date: '2026-11-24', isOpen: true },
      { date: '2026-11-25', isOpen: true },
    ]);
    db.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });
    seedReplayDay(db, '2026-11-24', false);
    seedReplayDay(db, '2026-11-25', false);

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

    const dummyPath = path.join(root, 'dummy.js');
    fs.writeFileSync(
      dummyPath,
      `
export default {
  apiVersion: 1,
  id: 'test.race-dummy',
  name: '竞态测试插件',
  version: '1.0.0',
  description: '测试竞态与降级',
  evaluate() { return {}; }
};
`,
      'utf8'
    );
    await host.commitImport(host.previewImportFile(dummyPath).previewToken);

    let resolveFirstRpc!: () => void;
    let callCount = 0;
    const spy = vi.spyOn(host, 'runReplayDay').mockImplementation(async (req) => {
      callCount += 1;
      if (callCount === 1) {
        // 第 1 次 RPC（2026-11-24）故意晚于第 2 次返回
        await new Promise<void>((r) => {
          resolveFirstRpc = r;
        });
        return {
          generation: req.generation,
          tradeDate: req.tradeDate,
          bySymbol: {},
          signals: [],
          stats: [{ pluginId: 'test.race-dummy', pluginName: 'OLD', triggerCount: 99, totalEvalMs: 1, avgEvalMs: 1, error: null }],
          error: null,
        };
      }
      if (callCount === 2) {
        return {
          generation: req.generation,
          tradeDate: req.tradeDate,
          bySymbol: {},
          signals: [],
          stats: [{ pluginId: 'test.race-dummy', pluginName: 'NEW', triggerCount: 1, totalEvalMs: 1, avgEvalMs: 1, error: null }],
          error: null,
        };
      }
      throw new Error('simulated worker crash');
    });

    const controller = new InteractiveReplayController({
      database: db,
      getLiveMonitorConfig: () => ({ ...DEFAULT_MONITOR_CONFIG }),
      pluginHost: host,
    });

    const p1 = controller.loadDate('2026-11-24');
    const p2 = controller.loadDate('2026-11-25');
    const res2 = await p2;
    expect(res2.tradeDate).toBe('2026-11-25');
    expect(res2.replayPlugins?.stats[0]?.pluginName).toBe('NEW');

    // 放行迟到的旧世代 RPC，绝不可覆盖新世代状态
    resolveFirstRpc();
    await p1;
    const cur = controller.getState();
    expect(cur.tradeDate).toBe('2026-11-25');
    expect(cur.replayPlugins?.stats[0]?.pluginName).toBe('NEW');

    // 第 3 次 RPC 抛错：基础 241 帧回放降级照常可用，仅 replayPlugins.error 暴露报错
    const degraded = await controller.updateParams({ slopeWindow: 3 });
    expect(degraded.totalSteps).toBe(241);
    expect(degraded.error).toBeNull();
    expect(degraded.replayPlugins?.error).toContain('simulated worker crash');

    spy.mockRestore();
    controller.dispose();
  });

  it('prevents duplicate error entries on replay onInit throw, clears disappeared repaintable lines on Seek, and prevents ghost play timer on concurrent pause (P0-5, P1-11)', async () => {
    const root = makeTempDir('volpulse-replay-p05-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);

    db.upsertTradingDays([
      { date: '2026-11-24', isOpen: true },
      { date: '2026-11-25', isOpen: true },
    ]);
    db.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });
    seedReplayDay(db, '2026-11-24', false);
    seedReplayDay(db, '2026-11-25', true);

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

    // 1. 回放 onInit 抛错：必须仅产出 1 条报错 stats 且 0 次 evaluate
    const failInitPath = path.join(root, 'fail-init.js');
    fs.writeFileSync(
      failInitPath,
      `export default {
        apiVersion: 1,
        id: 'test.fail-init',
        name: '初始化异常插件',
        version: '1.0.0',
        description: 'fail in replay onInit',
        supportsReplay: true,
        onInit(ctx) {
          if (ctx.isReplay) throw new Error('boom-in-replay-init');
        },
        evaluate() {
          throw new Error('SHOULD_NEVER_RUN_241_FRAMES');
        }
      };`,
      'utf8'
    );
    await host.commitImport(host.previewImportFile(failInitPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });

    // 2. repaintable 曲线在前 10 槽存在，之后停止输出 -> Seek 到槽位 20 时必须清空残留旧线
    const repaintPath = path.join(root, 'repaint-disappear.js');
    fs.writeFileSync(
      repaintPath,
      `export default {
        apiVersion: 1,
        id: 'test.repaint-vanish',
        name: '动态消失重绘线',
        version: '1.0.0',
        description: 'repaint vanish',
        supportsReplay: true,
        evaluate(ctx) {
          if (ctx.slotIndex <= 10) {
            const arr = new Array(241).fill(null);
            for (let i = 1; i <= ctx.slotIndex; i++) arr[i] = 1500 + i;
            return {
              overlays: {
                '600519.SH': {
                  lines: [{ id: 'dyn', name: '动态线', axis: 'price', color: '#f59e0b', repaintable: true, data: arr }]
                }
              }
            };
          }
          return { overlays: {} };
        }
      };`,
      'utf8'
    );
    await host.commitImport(host.previewImportFile(repaintPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });

    const controller = new InteractiveReplayController({
      database: db,
      getLiveMonitorConfig: () => ({ ...DEFAULT_MONITOR_CONFIG }),
      pluginHost: host,
    });

    const loaded = await controller.loadDate('2026-11-25');
    const failStats = loaded.replayPlugins?.stats.filter((s) => s.pluginId === 'test.fail-init') ?? [];
    expect(failStats).toHaveLength(1);
    expect(failStats[0].error).toContain('boom-in-replay-init');
    expect(failStats[0].triggerCount).toBe(0);

    const at5 = await controller.seek(5);
    expect(at5.replayPlugins?.overlaysBySymbol['600519.SH']?.lines.some((l) => l.id === 'dyn')).toBe(true);
    const at20 = await controller.seek(20);
    expect(at20.replayPlugins?.overlaysBySymbol['600519.SH']?.lines ?? []).toHaveLength(0);

    // 3. 并发 play() 尚未完成首次加载时立刻 pause() 或 updateParams() -> 均不得幽灵启动播放定时器
    const freshController = new InteractiveReplayController({
      database: db,
      getLiveMonitorConfig: () => ({ ...DEFAULT_MONITOR_CONFIG }),
      pluginHost: host,
    });
    const playPromise = freshController.play();
    const pausePromise = freshController.pause();
    await Promise.all([playPromise, pausePromise]);
    expect(freshController.getState().playing).toBe(false);

    const freshController2 = new InteractiveReplayController({
      database: db,
      getLiveMonitorConfig: () => ({ ...DEFAULT_MONITOR_CONFIG }),
      pluginHost: host,
    });
    const play2 = freshController2.play();
    const paramEdit = freshController2.updateParams({ slopeWindow: 3 });
    await Promise.all([play2, paramEdit]);
    expect(freshController2.getState().playing).toBe(false);

    controller.dispose();
    freshController.dispose();
    freshController2.dispose();
  });
});
