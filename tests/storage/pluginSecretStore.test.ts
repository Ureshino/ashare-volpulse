import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const tempDirs: string[] = [];

function makeTempFile(name = 'plugin-secrets.enc'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volpulse-plugin-secret-test-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function makeFakeSafeStorage(asyncMode = false): SafeStorageAdapter {
  const encrypt = (plain: string) => Buffer.from(`ENC:${plain}`, 'utf8');
  const decrypt = (buf: Buffer) => {
    const str = buf.toString('utf8');
    if (!str.startsWith('ENC:')) throw new Error('corrupted');
    return str.slice(4);
  };
  if (asyncMode) {
    return {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => encrypt(plain),
      decryptStringAsync: async (buf) => ({ result: decrypt(buf), shouldReEncrypt: false }),
    };
  }
  return {
    isEncryptionAvailable: () => true,
    encryptString: encrypt,
    decryptString: decrypt,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginSecretStore', () => {
  it('encrypts secrets via safeStorage, never leaks plaintext in status, and tracks secret counts', () => {
    const filePath = makeTempFile();
    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: makeFakeSafeStorage(false),
    });

    expect(store.isEncryptionAvailable()).toBe(true);
    expect(store.getSecretCount('community.feishu')).toBe(0);

    store.setSecretSync('community.feishu', 'webhookUrl', 'https://hook.example/secret-xyz');
    expect(fs.existsSync(filePath)).toBe(true);
    // 文件内容为 safeStorage 加密后字节而非明文 JSON
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    expect(rawDisk.startsWith('ENC:')).toBe(true);

    expect(store.getSecretCount('community.feishu')).toBe(1);
    const statuses = store.getPluginSecretStatuses('community.feishu', ['webhookUrl', 'signKey']);
    expect(statuses).toEqual([
      { key: 'webhookUrl', configured: true },
      { key: 'signKey', configured: false },
    ]);
    expect(JSON.stringify(statuses)).not.toContain('secret-xyz');

    expect(store.getPluginSecrets('community.feishu', ['webhookUrl', 'signKey'])).toEqual({
      webhookUrl: 'https://hook.example/secret-xyz',
      signKey: null,
    });
    expect(store.getAllPlainSecretValues('community.feishu')).toEqual([
      'https://hook.example/secret-xyz',
    ]);

    store.clearSecretSync('community.feishu', 'webhookUrl');
    expect(store.getSecretCount('community.feishu')).toBe(0);
    // 全部清除后删除密文文件，不留空壳
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('supports async safeStorage lifecycle and per-plugin full clear on uninstall', async () => {
    const filePath = makeTempFile();
    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: makeFakeSafeStorage(true),
    });
    await store.initialize();
    await store.setSecretAsync('plugin.a', 'tok', 'tok-a-123');
    await store.setSecretAsync('plugin.b', 'tok', 'tok-b-456');

    expect(store.getSecretCount('plugin.a')).toBe(1);
    expect(store.getSecretCount('plugin.b')).toBe(1);

    await store.clearPluginSecretsAsync('plugin.a');
    expect(store.getSecretCount('plugin.a')).toBe(0);
    expect(store.getPluginSecrets('plugin.b', ['tok'])).toEqual({ tok: 'tok-b-456' });
  });
});
