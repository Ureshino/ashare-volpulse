import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CustomProviderSettingsStore,
  DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
  normalizeCustomProviderBaseUrl,
  sanitizeCustomHttpProviderConfig,
  validateCustomHttpProviderConfigForSave,
} from '../../src/main/storage/customProviderSettingsStore';
import { CustomProviderTokenStore } from '../../src/main/storage/customProviderTokenStore';
import { AppDatabase } from '../../src/main/storage/database';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import { createMainRuntimeContainer, sanitizeErrorText } from '../../src/main/shellController';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volpulse-custom-provider-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CustomProviderSettingsStore', () => {
  it('normalizes valid http/https baseUrl and rejects unsafe or credential-embedded URLs', () => {
    expect(normalizeCustomProviderBaseUrl('')).toEqual({ url: '', valid: true, error: null });
    expect(normalizeCustomProviderBaseUrl('  http://127.0.0.1:18080///  ')).toEqual({
      url: 'http://127.0.0.1:18080',
      valid: true,
      error: null,
    });
    expect(normalizeCustomProviderBaseUrl('https://example.com:8443/bridge/')).toEqual({
      url: 'https://example.com:8443/bridge',
      valid: true,
      error: null,
    });

    expect(normalizeCustomProviderBaseUrl('file:///etc/passwd').valid).toBe(false);
    expect(normalizeCustomProviderBaseUrl('javascript:alert(1)').valid).toBe(false);
    expect(normalizeCustomProviderBaseUrl('http://user:pass@127.0.0.1:18080').valid).toBe(false);
    expect(normalizeCustomProviderBaseUrl('http://127.0.0.1:18080?token=abc').valid).toBe(false);
    expect(normalizeCustomProviderBaseUrl('http://127.0.0.1:18080#frag').valid).toBe(false);
    expect(normalizeCustomProviderBaseUrl('not-a-url').valid).toBe(false);
  });

  it('validates enabled config, clamps timeout/displayName, and persists in SQLite', () => {
    const db = new AppDatabase(':memory:');
    try {
      const store = new CustomProviderSettingsStore(db);
      expect(store.load()).toEqual(DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG);

      // 启用时缺 URL 或全关能力必须拒绝落盘
      expect(() => store.update({ enabled: true, baseUrl: '' })).toThrow(/Base URL|服务地址/);
      expect(() =>
        store.update({
          enabled: true,
          baseUrl: 'http://127.0.0.1:18080',
          capabilities: { snapshots: false, intraday: false, calendar: false, search: false },
        })
      ).toThrow(/至少勾选一项能力/);

      // 非法协议直接抛错且不污染存储
      expect(() => store.update({ baseUrl: 'ftp://127.0.0.1:21' })).toThrow(/http/);
      expect(store.load().enabled).toBe(false);

      // 合法配置保存并钳位超时/截断显示名
      const saved = store.update({
        enabled: true,
        displayName: '  超级长自定义数据源名称超过二十四个字符的测试标题示例12345  ',
        baseUrl: 'http://127.0.0.1:18080/',
        timeoutMs: 999999,
        capabilities: { snapshots: true, intraday: true, calendar: true, search: true },
        cybScopeGroup: 'tx_sina',
      });
      expect(saved.enabled).toBe(true);
      expect(saved.baseUrl).toBe('http://127.0.0.1:18080');
      expect(saved.timeoutMs).toBe(30000);
      expect(saved.displayName.length).toBe(24);
      expect(saved.cybScopeGroup).toBe('tx_sina');
      expect(store.load()).toEqual(saved);

      // sanitize 遇到历史脏数据时安全降级关闭
      expect(
        sanitizeCustomHttpProviderConfig({
          enabled: true,
          baseUrl: 'file:///bad',
          timeoutMs: 10,
        })
      ).toMatchObject({
        enabled: false,
        baseUrl: '',
        timeoutMs: 1000,
      });

      expect(
        validateCustomHttpProviderConfigForSave({
          ...DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG,
          enabled: true,
          baseUrl: 'http://127.0.0.1:18080',
        })
      ).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('CustomProviderTokenStore & sanitizeErrorText', () => {
  it('supports async safeStorage encryption, never exposes plaintext in status, and redacts errors', async () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'custom-provider-token.enc');
    const safeStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptStringAsync: async (buf) => ({
        result: buf.toString('utf8').replace(/^enc:/, ''),
        shouldReEncrypt: false,
      }),
    };

    const store = new CustomProviderTokenStore({ encryptedFilePath: tokenPath, safeStorage });
    await store.initialize();
    expect(await store.getStatusAsync()).toEqual({
      configured: false,
      encryptionAvailable: true,
    });
    expect(store.getToken()).toBeNull();

    const secret = 'super-secret-bearer-token-9988';
    await store.setTokenAsync(`  ${secret}  `);
    const status = await store.getStatusAsync();
    expect(status).toEqual({ configured: true, encryptionAvailable: true });
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(store.getToken()).toBe(secret);
    // 原子写入后目录内不应残留任何 .tmp 文件
    expect(fs.readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false);

    const rt = createMainRuntimeContainer(true);
    rt.customProviderTokenStore = store;
    expect(sanitizeErrorText(rt, `request failed with ${secret}`)).toBe('request failed with ***');

    // 重新实例化从磁盘解密读回
    const reloaded = new CustomProviderTokenStore({ encryptedFilePath: tokenPath, safeStorage });
    await reloaded.initialize();
    expect(reloaded.getToken()).toBe(secret);

    store.clearToken();
    expect(fs.existsSync(tokenPath)).toBe(false);
    expect(await store.getStatusAsync()).toEqual({
      configured: false,
      encryptionAvailable: true,
    });
  });

  it('supports sync safeStorage and rejects writes when encryption is unavailable', () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'custom-provider-token.enc');
    const syncAdapter: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`sync:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^sync:/, ''),
    };
    const store = new CustomProviderTokenStore({
      encryptedFilePath: tokenPath,
      safeStorage: syncAdapter,
    });
    store.setTokenSync('tok-sync-123');
    expect(store.getToken()).toBe('tok-sync-123');
    expect(store.getStatus()).toEqual({ configured: true, encryptionAvailable: true });

    const unavailable = new CustomProviderTokenStore({
      encryptedFilePath: tokenPath,
      safeStorage: { isEncryptionAvailable: () => false },
    });
    expect(() => unavailable.setTokenSync('tok-fail')).toThrow(/not available/);
  });
});
