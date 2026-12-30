import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HITHINK_API_KEY_ENV } from '../../src/shared/constants';
import { PluginHost } from '../../src/main/plugins/pluginHost';
import type { WorkerLiveFrameInput } from '../../src/main/plugins/protocol';
import { createNodeChildProcessTransportFactory } from '../../src/main/plugins/transport';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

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

function makeLiveFrame(overrides?: Partial<WorkerLiveFrameInput>): WorkerLiveFrameInput {
  return {
    phase: 'MORNING_SESSION',
    isContinuousTrading: true,
    stale: false,
    tradeDate: '2026-12-25',
    prevTradeDate: '2026-12-24',
    minuteIndex: 10,
    slotIndex: 11,
    elapsedSeconds: 30,
    timestampMs: 1798165830000,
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
          price: 1520,
          prevClose: 1500,
          open: 1505,
          high: 1525,
          low: 1500,
          changeAmt: 20,
          changePct: 1.33,
          volumeShares: 100_000,
          turnoverCny: 151_500_000,
          tradeDate: '2026-12-25',
          timestampMs: 1798165830000,
        },
        metrics: null,
        degraded: false,
        auctionTurnoverCny: 5_000_000,
        prevAuctionTurnoverCny: 4_800_000,
        prevFullDayTurnoverCny: 3_000_000_000,
      },
    ],
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (hostsToDispose.length > 0) {
    const host = hostsToDispose.pop()!;
    await host.dispose();
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginHost (real child_process worker)', () => {
  it('stays lazy (no worker spawned) when zero plugins are enabled, then loads ESM+CJS, isolates frozen DTOs, strips env API key, and redacts logs', async () => {
    const prevEnvKey = process.env[HITHINK_API_KEY_ENV];
    process.env[HITHINK_API_KEY_ENV] = 'TOP_SECRET_HITHINK_KEY_999';

    try {
      const root = makeTempDir('volpulse-host-basic-');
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

      await host.initialize('2026-12-25');
      expect(host.isWorkerRunning()).toBe(false);

      // 插件 A (ESM)：检查 env 无 HITHINK_FINANCE_API_KEY、读写 dataDir、日志含密钥被脱敏、尝试篡改冻结 DTO
      const pluginAPath = path.join(root, 'plugin-a.js');
      fs.writeFileSync(
        pluginAPath,
        `
import fs from 'node:fs';
import path from 'node:path';
export default {
  apiVersion: 1,
  id: 'test.esm-alpha',
  name: 'ESM插件A',
  version: '1.0.0',
  description: '测试 ESM、dataDir、env 卫生与脱敏',
  configSchema: {
    global: [{ key: 'webhook', label: 'Webhook', type: 'secret' }]
  },
  onInit(ctx) {
    fs.writeFileSync(path.join(ctx.dataDir, 'init-check.json'), JSON.stringify({
      hasHithinkEnv: Boolean(process.env.HITHINK_FINANCE_API_KEY),
      secretReceived: ctx.secrets.webhook || null
    }));
    if (ctx.secrets.webhook) {
      ctx.log.info('已加载密钥: ' + ctx.secrets.webhook);
    }
  },
  evaluate(ctx) {
    let frozeThrown = false;
    try {
      ctx.watchlist[0].quote.price = 99999;
    } catch {
      frozeThrown = true;
    }
    return {
      badges: {
        '600519.SH': [{ text: frozeThrown ? 'FROZEN_OK' : 'MUTATED', tone: 'accent' }]
      }
    };
  }
};
`,
        'utf8'
      );

      // 插件 B (CJS)：验证收到的 price 未被 A 篡改
      const pluginBPath = path.join(root, 'plugin-b.cjs');
      fs.writeFileSync(
        pluginBPath,
        `
module.exports = {
  apiVersion: 1,
  id: 'test.cjs-beta',
  name: 'CJS插件B',
  version: '1.0.0',
  description: '测试 CJS 与 DTO 隔离',
  evaluate(ctx) {
    const p = ctx.watchlist[0]?.quote?.price;
    return {
      badges: {
        '600519.SH': [{ text: 'P=' + p, tone: 'up' }]
      }
    };
  }
};
`,
        'utf8'
      );

      const pA = host.previewImportFile(pluginAPath);
      expect((await host.commitImport(pA.previewToken)).ok).toBe(true);
      await host.savePluginSecret('test.esm-alpha', 'webhook', 'https://feishu.test/secret-token-xyz');
      // 触发重载使 onInit 打印含密钥日志
      await host.reloadPlugin('test.esm-alpha');

      const pB = host.previewImportFile(pluginBPath);
      expect((await host.commitImport(pB.previewToken)).ok).toBe(true);
      expect(host.isWorkerRunning()).toBe(true);

      const evalRes = await host.evaluateLiveFrame(makeLiveFrame());
      expect(evalRes.timedOut).toBe(false);
      expect(evalRes.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual([
        'FROZEN_OK',
        'P=1520',
      ]);

      // 验证 dataDir 写入与 process.env 卫生
      const initCheck = JSON.parse(
        fs.readFileSync(
          path.join(host.importService.getPluginDataDir('test.esm-alpha'), 'init-check.json'),
          'utf8'
        )
      ) as { hasHithinkEnv: boolean; secretReceived: string | null };
      expect(initCheck.hasHithinkEnv).toBe(false);
      expect(initCheck.secretReceived).toBe('https://feishu.test/secret-token-xyz');

      // 验证日志已脱敏
      const logs = host.getLogs('test.esm-alpha');
      expect(logs.some((l) => l.message.includes('[REDACTED]'))).toBe(true);
      expect(logs.some((l) => l.message.includes('secret-token-xyz'))).toBe(false);

      db.close();
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env[HITHINK_API_KEY_ENV];
      } else {
        process.env[HITHINK_API_KEY_ENV] = prevEnvKey;
      }
    }
  });

  it('faults a throwing plugin after 3 consecutive failures (resetting counter on 1 success) without impacting sibling plugins', async () => {
    const root = makeTempDir('volpulse-host-fault-');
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

    // 前 2 次抛错，第 3 次成功（清零计数），随后连续 3 次抛错触发 FAULTED
    const flakyPath = path.join(root, 'flaky.js');
    fs.writeFileSync(
      flakyPath,
      `
let calls = 0;
export default {
  apiVersion: 1,
  id: 'test.flaky-one',
  name: '偶发异常插件',
  version: '1.0.0',
  description: '验证连续 3 次故障熔断与成功 1 次清零',
  evaluate() {
    calls += 1;
    if (calls === 3) {
      return { badges: { '600519.SH': [{ text: 'RECOVERED', tone: 'up' }] } };
    }
    throw new Error('boom-' + calls);
  }
};
`,
      'utf8'
    );

    const healthyPath = path.join(root, 'healthy.js');
    fs.writeFileSync(
      healthyPath,
      `
export default {
  apiVersion: 1,
  id: 'test.healthy-sibling',
  name: '健康插件',
  version: '1.0.0',
  description: '不应受异常插件影响',
  evaluate() {
    return { badges: { '600519.SH': [{ text: 'OK', tone: 'accent' }] } };
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(flakyPath).previewToken);
    await host.commitImport(host.previewImportFile(healthyPath).previewToken);

    await host.evaluateLiveFrame(makeLiveFrame()); // fail 1
    await host.evaluateLiveFrame(makeLiveFrame()); // fail 2
    expect(host.getSnapshot().plugins.find((p) => p.id === 'test.flaky-one')?.consecutiveFaults).toBe(2);

    // 第 3 次成功 -> 清零连续故障计数
    const r3 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(r3.badgesBySymbol['600519.SH']?.map((b) => b.text)).toContain('RECOVERED');
    expect(host.getSnapshot().plugins.find((p) => p.id === 'test.flaky-one')?.consecutiveFaults).toBe(0);

    // 随后连续 3 次失败 -> 进入 FAULTED，健康插件不受影响
    await host.evaluateLiveFrame(makeLiveFrame());
    await host.evaluateLiveFrame(makeLiveFrame());
    const r6 = await host.evaluateLiveFrame(makeLiveFrame());
    const snap = host.getSnapshot();
    expect(snap.plugins.find((p) => p.id === 'test.flaky-one')?.status).toBe('FAULTED');
    expect(snap.plugins.find((p) => p.id === 'test.healthy-sibling')?.status).toBe('ACTIVE');
    expect(r6.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['OK']);

    db.close();
  });

  it('kills and auto-restarts worker on infinite loop watchdog, accurately blames culprit without consuming crash quota, and resumes healthy plugin', async () => {
    const root = makeTempDir('volpulse-host-watchdog-');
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
      liveWatchdogMs: 250,
    });
    hostsToDispose.push(host);

    const healthyPath = path.join(root, 'good.js');
    fs.writeFileSync(
      healthyPath,
      `
export default {
  apiVersion: 1,
  id: 'test.good-peer',
  name: '正常插件',
  version: '1.0.0',
  description: '重启后恢复',
  evaluate() {
    return { badges: { '600519.SH': [{ text: 'ALIVE', tone: 'up' }] } };
  }
};
`,
      'utf8'
    );

    const hangPath = path.join(root, 'hang.js');
    fs.writeFileSync(
      hangPath,
      `
export default {
  apiVersion: 1,
  id: 'test.hang-loop',
  name: '死循环插件',
  version: '1.0.0',
  description: '触发看门狗',
  evaluate() {
    while (true) {}
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(healthyPath).previewToken);
    await host.commitImport(host.previewImportFile(hangPath).previewToken);

    const eval1 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval1.timedOut).toBe(true);
    expect(eval1.stale).toBe(true);

    // 死循环插件精准被标为 FAULTED，正常插件保持 ACTIVE，且不消耗 crashRestartCount
    const snap = host.getSnapshot();
    expect(snap.plugins.find((p) => p.id === 'test.hang-loop')?.status).toBe('FAULTED');
    expect(snap.plugins.find((p) => p.id === 'test.good-peer')?.status).toBe('ACTIVE');
    expect(snap.worker.crashRestartCount).toBe(0);

    // 等待看门狗自动重启完成，随后正常插件立即恢复产出
    await waitFor(() => host.isWorkerRunning(), 4000);
    const eval2 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval2.timedOut).toBe(false);
    expect(eval2.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['ALIVE']);

    db.close();
  });

  it('enforces onAlert concurrency cap (3) and queue cap (20) with subscribeAlerts filtering', async () => {
    const root = makeTempDir('volpulse-host-alert-');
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

    const outPath = path.join(root, 'alert-stats.json');
    const alertPluginPath = path.join(root, 'alert-sub.js');
    fs.writeFileSync(
      alertPluginPath,
      `
import fs from 'node:fs';
let active = 0;
let maxActive = 0;
let handled = 0;
export default {
  apiVersion: 1,
  id: 'test.alert-sub',
  name: '告警订阅测试',
  version: '1.0.0',
  description: '验证并发上限与队列上限',
  supportsReplay: false,
  subscribeAlerts: 'all',
  async onAlert(event) {
    active += 1;
    if (active > maxActive) maxActive = active;
    await new Promise((r) => setTimeout(r, 40));
    handled += 1;
    active -= 1;
    fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ maxActive, handled }));
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(alertPluginPath).previewToken);

    // 连续投递 26 条告警：并发 3 + 队列 20 = 最多处理 23 条，3 条最旧溢出被丢弃并记录 warn 日志
    for (let i = 1; i <= 26; i++) {
      host.notifyLiveAlert({
        id: i,
        eventType: 'VOLUME_SLOPE',
        symbol: '600519.SH',
        name: '贵州茅台',
        tradeDate: '2026-12-25',
        minuteIndex: 10,
        direction: 'SURGE',
        slope: 4.1,
        windowMultiple: 1.8,
        cumRatio: 0.2,
        ruleKey: null,
        thresholdMeta: null,
        pluginMeta: null,
        message: `alert-${i}`,
        createdAt: Date.now() + i,
        isSimulated: false,
      });
    }

    await waitFor(() => {
      if (!fs.existsSync(outPath)) return false;
      try {
        const stats = JSON.parse(fs.readFileSync(outPath, 'utf8')) as { handled: number };
        return stats.handled >= 23;
      } catch {
        return false;
      }
    }, 5000);

    const stats = JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
      maxActive: number;
      handled: number;
    };
    expect(stats.maxActive).toBeLessThanOrEqual(3);
    expect(stats.handled).toBe(23);
    expect(host.getLogs('test.alert-sub').some((l) => l.level === 'warn')).toBe(true);

    db.close();
  });
});
