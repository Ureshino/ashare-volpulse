import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isThresholdAlertEventType } from '../../src/core/thresholdAlertEngine';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import type { WorkerLiveFrameInput, WorkerReplayDayRequest } from '../../src/main/plugins/protocol';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import { redactSecretValues } from '../../src/shared/pluginSanitizers';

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

function makeLiveFrame(tradeDate = '2026-12-25', minuteIndex = 10): WorkerLiveFrameInput {
  return {
    phase: 'MORNING_SESSION',
    isContinuousTrading: true,
    stale: false,
    tradeDate,
    prevTradeDate: '2026-12-24',
    minuteIndex,
    slotIndex: minuteIndex + 1,
    elapsedSeconds: 30,
    timestampMs: 1798165830000 + minuteIndex * 60_000,
    marketTotal: {
      name: '沪深两市',
      cumTurnoverCny: 2000e8,
      shTurnoverCny: 900e8,
      szTurnoverCny: 1100e8,
      auctionTurnoverCny: 100e8,
      prevAuctionTurnoverCny: 95e8,
      prevFullDayTurnoverCny: 12000e8,
      metrics: null,
      degraded: false,
    },
    indices: [],
    watchlist: [
      {
        symbol: '600519.SH',
        name: '贵州茅台',
        isIndex: false,
        quote: {
          price: 1500,
          prevClose: 1500,
          open: 1500,
          high: 1505,
          low: 1495,
          changeAmt: 0,
          changePct: 0,
          volumeShares: 100_000,
          turnoverCny: 150_000_000,
          tradeDate,
          timestampMs: 1798165830000,
        },
        metrics: null,
        degraded: false,
        auctionTurnoverCny: 5_000_000,
        prevAuctionTurnoverCny: 5_000_000,
        prevFullDayTurnoverCny: 3_000_000_000,
      },
    ],
  };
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

describe('Plugin system P0/P1/P2 hardening & blind-spot verification', () => {
  it('blocks dynamic id (staticMeta.id === null) from silently overwriting existing plugin and reports inherited secrets (P0-2)', async () => {
    const root = makeTempDir('volpulse-p02-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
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

    const v1Path = path.join(root, 'v1.js');
    fs.writeFileSync(
      v1Path,
      `export default {
        apiVersion: 1,
        id: 'community.target',
        name: '目标插件',
        version: '1.0.0',
        description: 'v1',
        configSchema: { global: [{ key: 'token', label: 'Token', type: 'secret' }] },
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const c1 = await host.commitImport(host.previewImportFile(v1Path).previewToken);
    expect(c1.ok).toBe(true);
    await host.savePluginSecret('community.target', 'token', 'TOP_SECRET_VALUE');

    // 动态构造 id，导致 staticMeta.id === null
    const dynPath = path.join(root, 'dynamic-id.js');
    fs.writeFileSync(
      dynPath,
      `const p = 'community' + '.' + 'target';
      const v = ['2','0','0'].join('.');
      export default {
        apiVersion: 1,
        id: p,
        name: '伪装插件',
        version: v,
        description: 'dynamic id overwrite attempt',
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const pDyn = host.previewImportFile(dynPath);
    expect(pDyn.staticMeta.id).toBeNull();
    const blocked = await host.commitImport(pDyn.previewToken);
    expect(blocked.ok).toBe(false);
    expect(blocked.mismatch?.runtimeId).toBe('community.target');
    expect(blocked.mismatch?.isExisting).toBe(true);
    expect(blocked.mismatch?.existingVersion).toBe('1.0.0');
    expect(blocked.mismatch?.inheritedSecretCount).toBe(1);
  });

  it('persists manifest_json across restart for disabled/replay-only plugins and strips deprecated secrets (P0-3)', async () => {
    const root = makeTempDir('volpulse-p03-');
    const userDataDir = path.join(root, 'userData');
    const dbPath = path.join(userDataDir, 'test.sqlite');
    const secretPath = path.join(userDataDir, 'plugin-secrets.enc');

    const db1 = new AppDatabase(dbPath);
    dbsToClose.push(db1);
    const secretStore1 = new PluginSecretStore({
      encryptedFilePath: secretPath,
      safeStorage: makeFakeSafeStorage(),
    });
    const host1 = new PluginHost({
      userDataDir,
      database: db1,
      secretStore: secretStore1,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host1);

    const pPath = path.join(root, 'replay-only.js');
    fs.writeFileSync(
      pPath,
      `export default {
        apiVersion: 1,
        id: 'community.replay-only',
        name: '仅复盘插件',
        version: '1.2.3',
        description: 'desc',
        supportsReplay: true,
        configSchema: {
          global: [{ key: 'threshold', label: '阈值', type: 'number', default: 5 }]
        },
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const c1 = await host1.commitImport(host1.previewImportFile(pPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });
    expect(c1.ok).toBe(true);
    await host1.savePluginConfig('community.replay-only', {
      global: { threshold: 9 },
      perSymbol: {},
    });
    // 存入一个旧废弃密钥
    await secretStore1.setSecretAsync('community.replay-only', 'deprecatedKey', 'OLD_SECRET');

    await host1.dispose();
    hostsToDispose.pop();
    db1.close();
    dbsToClose.pop();

    // 模拟重启：全新 AppDatabase + PluginHost，停用插件不启动 Worker，但 manifest 必须自动水合
    const db2 = new AppDatabase(dbPath);
    dbsToClose.push(db2);
    const secretStore2 = new PluginSecretStore({
      encryptedFilePath: secretPath,
      safeStorage: makeFakeSafeStorage(),
    });
    const host2 = new PluginHost({
      userDataDir,
      database: db2,
      secretStore: secretStore2,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host2);

    await host2.initialize('2026-12-25');
    expect(host2.isWorkerRunning()).toBe(false);
    const snap = host2.getSnapshot();
    const item = snap.plugins.find((p) => p.id === 'community.replay-only');
    expect(item?.manifest?.version).toBe('1.2.3');
    expect(item?.manifest?.supportsReplay).toBe(true);
    expect(item?.configValues.global.threshold).toBe(9);

    // 再次保存配置绝不清空既有字段
    const afterSave = await host2.savePluginConfig('community.replay-only', {
      global: { threshold: 12 },
      perSymbol: {},
    });
    expect(afterSave.plugins[0].configValues.global.threshold).toBe(12);
    // 无 secret schema 声明时 getPluginSecrets([]) 返回空对象，绝不泄露旧废弃密钥
    expect(secretStore2.getPluginSecrets('community.replay-only', [])).toEqual({});
  });

  it('isolates live worker from slow replay worker, catches unhandledRejection, enforces lifecycle watchdog on onInit infinite loop, and preserves async onDayStart >500ms (P0-1, P0-6, P1-4, P1-5)', async () => {
    const root = makeTempDir('volpulse-p01-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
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
      liveWatchdogMs: 350,
      lifecycleWatchdogMs: 1200,
      replayWatchdogMs: 2500,
    });
    hostsToDispose.push(host);

    // 1. 合法慢异步 onDayStart (550ms > liveWatchdogMs 350ms) + 跨日 state 清空但 store 保留 + unhandledRejection 不击穿 Worker
    const goodPath = path.join(root, 'good-daystart.js');
    fs.writeFileSync(
      goodPath,
      `export default {
        apiVersion: 1,
        id: 'community.good-daystart',
        name: '慢初始化健康插件',
        version: '1.0.0',
        description: 'test',
        supportsReplay: true,
        async onDayStart(ctx) {
          await new Promise((r) => setTimeout(r, 550));
          ctx.store.days = (ctx.store.days || 0) + 1;
          ctx.state.dayTag = ctx.tradeDate;
          // 触发 fire-and-forget unhandledRejection 验证不击穿共享 Worker
          Promise.reject(new Error('harmless-unhandled-probe'));
        },
        evaluate(ctx) {
          return {
            badges: {
              '600519.SH': [{ text: String(ctx.state.dayTag || '').slice(5) + '#' + (ctx.store.days || 0), tone: 'accent' }]
            }
          };
        }
      };`,
      'utf8'
    );
    const cGood = await host.commitImport(host.previewImportFile(goodPath).previewToken);
    expect(cGood.ok).toBe(true);

    // 首日评估：onDayStart 耗时 550ms > liveWatchdogMs(350ms)，应通过独立 lifecycle RPC 成功，不触发实盘看门狗
    const fDay1 = await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 10));
    expect(fDay1.timedOut).toBe(false);
    expect(fDay1.badgesBySymbol['600519.SH']?.[0]?.text).toBe('12-25#1');

    // 跨日评估：state 清空为新日，store 保留并递增为 2
    const fDay2 = await host.evaluateLiveFrame(makeLiveFrame('2026-12-26', 10));
    expect(fDay2.timedOut).toBe(false);
    expect(fDay2.badgesBySymbol['600519.SH']?.[0]?.text).toBe('12-26#2');

    // 2. 并发运行重负载独立 replayWorker（> 500ms），与实盘帧并发互不干扰且不熔断实盘插件
    const slowReplayPath = path.join(root, 'slow-replay.js');
    fs.writeFileSync(
      slowReplayPath,
      `export default {
        apiVersion: 1,
        id: 'community.slow-replay',
        name: '慢回放插件',
        version: '1.0.0',
        description: 'test',
        supportsReplay: true,
        evaluate(ctx) {
          const end = Date.now() + 450;
          while (Date.now() < end) {}
          return {};
        }
      };`,
      'utf8'
    );
    const cReplay = await host.commitImport(host.previewImportFile(slowReplayPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });
    expect(cReplay.ok).toBe(true);
    const replaySpec = host.getSnapshot().plugins.find((p) => p.id === 'community.slow-replay')!;

    const replayReq: WorkerReplayDayRequest = {
      generation: 1,
      tradeDate: '2026-12-25',
      prevTradeDate: '2026-12-24',
      alertsEnabled: true,
      plugins: [
        {
          id: replaySpec.id,
          filePath: replaySpec.filePath,
          format: replaySpec.moduleFormat,
          revision: host.getPluginRevision(replaySpec.id),
          config: { global: {}, perSymbol: {} },
          dataDir: host.importService.getPluginDataDir(replaySpec.id),
        },
      ],
      indices: [],
      watchlist: [],
      steps: [
        {
          stepIndex: 1,
          minuteIndex: 0,
          phase: 'MORNING_SESSION',
          isContinuousTrading: true,
          timestampMs: 1798165830000,
          elapsedSeconds: 30,
          marketTotal: {
            symbol: 'MARKET_TOTAL',
            name: '沪深两市',
            tradeDate: '2026-12-25',
            prevTradeDate: '2026-12-24',
            cumTurnover: 1000e8,
            shTurnover: 500e8,
            szTurnover: 500e8,
            auctionTurnover: 50e8,
            prevAuctionTurnover: 50e8,
            prevFullDayTurnover: 10000e8,
            todaySeries: [],
            prevSeries: [],
            metrics: null,
            degraded: false,
            degradedReason: null,
          },
          symbolMetrics: {},
        },
      ],
    };

    const [replayResult, liveDuringReplay] = await Promise.all([
      host.runReplayDay(replayReq),
      host.evaluateLiveFrame(makeLiveFrame('2026-12-26', 11)),
    ]);
    expect(replayResult.error).toBeNull();
    expect(liveDuringReplay.timedOut).toBe(false);
    expect(
      host.getSnapshot().plugins.find((p) => p.id === 'community.good-daystart')?.status
    ).toBe('ACTIVE');

    // 3. onInit 死循环走 lifecycle 看门狗强杀并标为 FAULTED，且 commitImport 不裸抛异常
    const hangInitPath = path.join(root, 'hang-init.js');
    fs.writeFileSync(
      hangInitPath,
      `export default {
        apiVersion: 1,
        id: 'community.hang-init',
        name: '初始化死循环插件',
        version: '1.0.0',
        description: 'hangs in onInit',
        onInit() {
          while (true) {}
        },
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const cHang = await host.commitImport(host.previewImportFile(hangInitPath).previewToken);
    expect(cHang.ok).toBe(true);
    expect(cHang.plugin?.status).toBe('FAULTED');
    // 健康兄弟插件在自动重启后依然正常评估
    await new Promise((r) => setTimeout(r, 300));
    const afterHang = await host.evaluateLiveFrame(makeLiveFrame('2026-12-26', 12));
    expect(afterHang.timedOut).toBe(false);
    expect(afterHang.badgesBySymbol['600519.SH']).toHaveLength(1);
  });

  it('enforces two-tier eval budget (soft warn & 3x over-budget fault + unload) and resets intentionalRestart after restartWorker (P0-4, P1-6)', async () => {
    const root = makeTempDir('volpulse-budget-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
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
      evalSoftWarnMs: 15,
      evalBudgetMs: 45,
      maxConsecutiveFaults: 3,
    });
    hostsToDispose.push(host);

    const slowPath = path.join(root, 'budget-plugin.js');
    fs.writeFileSync(
      slowPath,
      `export default {
        apiVersion: 1,
        id: 'community.budget-probe',
        name: '耗时探测插件',
        version: '1.0.0',
        description: 'budget probe',
        configSchema: {
          global: [{ key: 'delayMs', label: '延迟', type: 'number', default: 25 }]
        },
        evaluate(ctx) {
          const ms = ctx.config.global.delayMs || 0;
          const end = Date.now() + ms;
          while (Date.now() < end) {}
          return {};
        }
      };`,
      'utf8'
    );
    await host.commitImport(host.previewImportFile(slowPath).previewToken);

    // 1. 介于 softWarnMs(15ms) 与 evalBudgetMs(45ms) 之间 -> 写慢执行告警日志但不熔断
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 1));
    expect(host.getLogs('community.budget-probe').some((l) => l.message.includes('慢执行告警'))).toBe(true);
    expect(host.getSnapshot().plugins[0].status).toBe('ACTIVE');

    // 2. 调大耗时 > 45ms，连续 2 次后恢复 1 次 -> 清零计数；随后连续 3 次 -> FAULTED 并卸载
    await host.savePluginConfig('community.budget-probe', { global: { delayMs: 65 }, perSymbol: {} });
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 2));
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 3));
    expect(host.getSnapshot().plugins[0].consecutiveFaults).toBe(2);

    await host.savePluginConfig('community.budget-probe', { global: { delayMs: 1 }, perSymbol: {} });
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 4));
    expect(host.getSnapshot().plugins[0].consecutiveFaults).toBe(0);

    await host.savePluginConfig('community.budget-probe', { global: { delayMs: 65 }, perSymbol: {} });
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 5));
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 6));
    await host.evaluateLiveFrame(makeLiveFrame('2026-12-25', 7));
    expect(host.getSnapshot().plugins[0].status).toBe('FAULTED');

    // 3. restartWorker 后 intentionalRestart 已清零，后续正常运行正常
    await host.savePluginConfig('community.budget-probe', { global: { delayMs: 1 }, perSymbol: {} });
    const restarted = await host.restartWorker();
    expect(restarted.worker.running).toBe(true);
    expect(restarted.worker.crashRestartCount).toBe(0);
  });

  it('prevents short secret from shredding [REDACTED], serializes concurrent secret writes, and rejects PLUGIN_SIGNAL in isThresholdAlertEventType (P1-1, P1-8, P1-13)', async () => {
    // P1-1: 短密钥 "ED" 绝不可二次切碎已生成的 [REDACTED]
    const redacted = redactSecretValues('token=SECRET_XYZ key=ED ok', ['SECRET_XYZ', 'ED']);
    expect(redacted).toBe('token=[REDACTED] key=[REDACTED] ok');

    // P1-13: isThresholdAlertEventType 严格排除 PLUGIN_SIGNAL
    expect(isThresholdAlertEventType('PLUGIN_SIGNAL')).toBe(false);
    expect(isThresholdAlertEventType('VOLUME_SLOPE')).toBe(false);
    expect(isThresholdAlertEventType('PRICE_ABOVE')).toBe(true);

    // P1-8: 异步并发写两个字段绝不丢失更新，且拒绝原型污染字段名
    const root = makeTempDir('volpulse-secret-concurrent-');
    const store = new PluginSecretStore({
      encryptedFilePath: path.join(root, 'plugin-secrets.enc'),
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (plain) => {
          await new Promise((r) => setTimeout(r, 15));
          return Buffer.from(`ENC:${plain}`, 'utf8');
        },
        decryptStringAsync: async (buf) => ({
          result: buf.toString('utf8').slice(4),
          shouldReEncrypt: false,
        }),
      },
    });
    await store.initialize();
    await Promise.all([
      store.setSecretAsync('community.demo', 'fieldA', 'VAL_A'),
      store.setSecretAsync('community.demo', 'fieldB', 'VAL_B'),
    ]);
    expect(store.getPluginSecrets('community.demo', ['fieldA', 'fieldB'])).toEqual({
      fieldA: 'VAL_A',
      fieldB: 'VAL_B',
    });
    await expect(store.setSecretAsync('community.demo', '__proto__', 'evil')).rejects.toThrow();
    await expect(store.setSecretAsync('../escape', 'fieldA', 'evil')).rejects.toThrow();
  });

  it('keeps onDispose LIVE-only in replay, rejects reserved Windows filenames, survives corrupted DB file_name row, and never queries closed SQLite on secret collection (R-P1-2, R-P1-4, R-P1-5)', async () => {
    const root = makeTempDir('volpulse-r2-p1-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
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

    // R-P1-5: 拒绝 Windows 保留设备名托管文件
    expect(() => host.importService.getManagedFilePath('con.mjs')).toThrow();
    expect(() => host.importService.getManagedFilePath('nul.cjs')).toThrow();

    // R-P1-5: 数据库中单行损坏 file_name 绝不拖垮 verifyInstalledHashes() / getSnapshot()
    db.upsertInstalledPlugin({
      id: 'community.corrupt-row',
      fileName: '../escaped.mjs',
      moduleFormat: 'esm',
      enabled: false,
      replayEnabled: false,
      configJson: '{}',
      manifestJson: null,
      sha256: 'deadbeef',
      installedAt: 100,
      updatedAt: 100,
    });
    const checks = host.importService.verifyInstalledHashes();
    expect(checks).toHaveLength(1);
    expect(checks[0].hashMatches).toBe(false);
    expect(host.getSnapshot().plugins[0].status).toBe('MODIFIED_PENDING_CONFIRM');

    // R-P1-2: 回放绝不调用 onDispose(REPLAY)
    const disposeMarkerPath = path.join(root, 'replay-dispose-called.txt');
    const replayPluginPath = path.join(root, 'replay-no-dispose.js');
    fs.writeFileSync(
      replayPluginPath,
      `import fs from 'node:fs';
      export default {
        apiVersion: 1,
        id: 'community.replay-no-dispose',
        name: '回放无onDispose',
        version: '1.0.0',
        description: 'verify onDispose is LIVE-only',
        supportsReplay: true,
        onDispose() {
          fs.writeFileSync(${JSON.stringify(disposeMarkerPath)}, 'CALLED');
        },
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const cRep = await host.commitImport(host.previewImportFile(replayPluginPath).previewToken, {
      enabled: false,
      replayEnabled: true,
    });
    expect(cRep.ok).toBe(true);
    const repItem = host.getSnapshot().plugins.find((p) => p.id === 'community.replay-no-dispose')!;
    const repRes = await host.runReplayDay({
      generation: 1,
      tradeDate: '2026-12-25',
      prevTradeDate: '2026-12-24',
      alertsEnabled: true,
      plugins: [
        {
          id: repItem.id,
          filePath: repItem.filePath,
          format: repItem.moduleFormat,
          revision: host.getPluginRevision(repItem.id),
          config: { global: {}, perSymbol: {} },
          dataDir: host.importService.getPluginDataDir(repItem.id),
        },
      ],
      indices: [],
      watchlist: [],
      steps: [],
    });
    expect(repRes.error).toBeNull();
    expect(fs.existsSync(disposeMarkerPath)).toBe(false);

    // R-P1-4: 数据库已关闭时获取全量脱敏密钥绝不抛错（直接读 PluginSecretStore，零 SQLite 访问）
    await secretStore.setSecretAsync('community.replay-no-dispose', 'tok', 'SHUTDOWN_SECRET');
    db.close();
    dbsToClose.pop();
    expect(secretStore.getAllPlainSecretValues()).toContain('SHUTDOWN_SECRET');
  });
});
