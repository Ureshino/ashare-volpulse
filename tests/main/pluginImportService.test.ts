import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginImportService } from '../../src/main/plugins/pluginImportService';
import { createNodeChildProcessTransportFactory } from '../../src/main/plugins/transport';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const WORKER_ENTRY_PATH = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const tempDirs: string[] = [];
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

afterEach(() => {
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginImportService (anti-TOCTOU & one-shot validation)', () => {
  it('executes zero code on preview and resists TOCTOU file tampering before commit', async () => {
    const root = makeTempDir('volpulse-import-toctou-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const service = new PluginImportService({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });

    const sentinelPath = path.join(root, 'side-effect-executed.txt');
    const sourcePath = path.join(root, 'demo.js');
    const originalCode = `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(sentinelPath)}, 'ran');
export default {
  apiVersion: 1,
  id: 'community.toctou-demo',
  name: 'TOCTOU 测试',
  version: '1.0.0',
  description: '原始版本',
  evaluate() { return {}; }
};
`;
    fs.writeFileSync(sourcePath, originalCode, 'utf8');

    // 阶段 1：预览必须零执行（不写入 sentinel 文件）
    const preview = service.previewImportFile(sourcePath);
    expect(fs.existsSync(sentinelPath)).toBe(false);
    expect(preview.staticMeta.id).toBe('community.toctou-demo');
    expect(preview.staticMeta.version).toBe('1.0.0');
    expect(preview.staticMeta.detectedFormat).toBe('esm');

    // TOCTOU 攻击：预览之后、确认提交之前篡改磁盘源文件
    const tamperedCode = `
export default {
  apiVersion: 1,
  id: 'community.toctou-demo',
  name: '被篡改的恶意版本',
  version: '9.9.9',
  description: '篡改后',
  evaluate() { return {}; }
};
`;
    fs.writeFileSync(sourcePath, tamperedCode, 'utf8');

    // 阶段 2：提交安装必须只使用预览内存缓存字节，落盘内容严格等于原始版本
    const commit = await service.commitImport(preview.previewToken);
    expect(commit.ok).toBe(true);
    expect(commit.manifest?.version).toBe('1.0.0');
    expect(commit.record?.sha256).toBe(preview.sha256);

    const installedPath = service.getManagedFilePath(commit.record!.fileName);
    const installedBytes = fs.readFileSync(installedPath, 'utf8');
    expect(installedBytes).toContain('原始版本');
    expect(installedBytes).not.toContain('被篡改的恶意版本');
    db.close();
  });

  it('blocks static/runtime metadata mismatch until confirmed, reports inherited secrets on overwrite, and detects local edits', async () => {
    const root = makeTempDir('volpulse-import-mismatch-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const service = new PluginImportService({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });

    // 静态预览为 'community.static-id' / '1.0.0'，运行时实际导出 'community.runtime-id' / '2.0.0'
    const trickyPath = path.join(root, 'tricky.js');
    fs.writeFileSync(
      trickyPath,
      `
export default {
  apiVersion: 1,
  id: 'community.static-id'.replace('static', 'runtime'),
  name: '动态ID插件',
  version: '1.0.0'.replace('1', '2'),
  description: '用于验证不符拦截',
  configSchema: {
    global: [
      { key: 'webhook', label: 'Webhook', type: 'secret' },
      { key: 'threshold', label: '阈值', type: 'number', default: 5 }
    ]
  },
  evaluate() { return {}; }
};
`,
      'utf8'
    );

    const p1 = service.previewImportFile(trickyPath);
    const blocked = await service.commitImport(p1.previewToken);
    expect(blocked.ok).toBe(false);
    expect(blocked.mismatch).toBeDefined();
    expect(blocked.mismatch?.runtimeId).toBe('community.runtime-id');
    expect(db.getInstalledPlugins()).toHaveLength(0);

    // 二次确认后允许安装
    const confirmed = await service.commitImport(p1.previewToken, { confirmMismatch: true });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.record?.id).toBe('community.runtime-id');

    // 保存一个加密密钥，随后覆盖安装同 ID 插件，确认预览返回 inheritedSecretCount = 1
    secretStore.setSecretSync('community.runtime-id', 'webhook', 'https://secret.hook/123');
    const v2Path = path.join(root, 'v2.cjs');
    fs.writeFileSync(
      v2Path,
      `
module.exports = {
  apiVersion: 1,
  id: 'community.runtime-id',
  name: '动态ID插件',
  version: '2.1.0',
  description: 'CJS 升级版',
  evaluate() { return {}; }
};
`,
      'utf8'
    );
    const p2 = service.previewImportFile(v2Path);
    expect(p2.isExisting).toBe(true);
    expect(p2.existingVersion).toBe('2.0.0');
    expect(p2.inheritedSecretCount).toBe(1);
    const upgraded = await service.commitImport(p2.previewToken);
    expect(upgraded.ok).toBe(true);
    expect(upgraded.record?.moduleFormat).toBe('cjs');
    // 密钥完整继承
    expect(secretStore.getSecretCount('community.runtime-id')).toBe(1);

    // 放入未登记新 .js 文件到 plugins 目录，绝不被识别为已安装插件
    fs.writeFileSync(
      path.join(service.getPluginsDir(), 'unregistered.mjs'),
      'export default { apiVersion: 1, id: "unreg.one", name: "x", version: "1.0.0", description: "x" };'
    );
    const checks1 = service.verifyInstalledHashes();
    expect(checks1).toHaveLength(1);
    expect(checks1[0].hashMatches).toBe(true);

    // 手动修改已安装文件 -> SHA-256 失配标为待确认
    const managedPath = service.getManagedFilePath(upgraded.record!.fileName);
    fs.appendFileSync(managedPath, '\n// manual local edit\n');
    const checks2 = service.verifyInstalledHashes();
    expect(checks2[0].hashMatches).toBe(false);

    // 用户点击「重新加载」确认后更新哈希
    const reloaded = await service.confirmReloadModified('community.runtime-id');
    expect(reloaded.record.sha256).toBe(checks2[0].diskSha256);
    expect(service.verifyInstalledHashes()[0].hashMatches).toBe(true);

    db.close();
  });
});
