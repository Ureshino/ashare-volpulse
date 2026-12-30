import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertValidFieldKey,
  assertValidPluginId,
  validateFieldKey,
  validatePluginId,
} from '../../shared/pluginSanitizers';
import type { PluginSecretFieldStatus, PluginSecretsMap } from '../../shared/pluginTypes';
import type { SafeStorageAdapter } from './secretStore';

export interface PluginSecretStoreOptions {
  /** 插件加密密钥文件的绝对路径（userData/plugin-secrets.enc） */
  encryptedFilePath: string;
  /** Electron safeStorage 实例或测试桩 */
  safeStorage?: SafeStorageAdapter;
}

type StoredSecretsPayload = Record<string, Record<string, string>>;

function normalizePayload(raw: unknown): StoredSecretsPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const result: StoredSecretsPayload = {};
  for (const [pluginId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!validatePluginId(pluginId).valid || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const fields: Record<string, string> = {};
    for (const [key, val] of Object.entries(entry as Record<string, unknown>)) {
      if (validateFieldKey(key).valid && typeof val === 'string' && val.trim().length > 0) {
        fields[key] = val.trim();
      }
    }
    if (Object.keys(fields).length > 0) {
      result[pluginId] = fields;
    }
  }
  return result;
}

/**
 * 插件敏感字段（type: 'secret'）独立加密凭据存储。
 *
 * 安全卫生：
 * - 经 Electron safeStorage 整体加密落盘至 plugin-secrets.enc，严禁存入 SQLite 或明文 JSON；
 * - 对渲染进程仅暴露 { key, configured } 与 encryptionAvailable，永不回传明文或片段；
 * - 仅在实盘异步/生命周期钩子中通过 ctx.secrets 按需下发给对应插件，绝不传入 evaluate 或 REPLAY。
 */
export class PluginSecretStore {
  private readonly encryptedFilePath: string;
  private readonly safeStorage?: SafeStorageAdapter;

  private encryptionAvailableCache: boolean | null = null;
  private cachedPayload: StoredSecretsPayload | null = null;
  private cachedMtimeMs: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: PluginSecretStoreOptions) {
    this.encryptedFilePath = options.encryptedFilePath;
    this.safeStorage = options.safeStorage;
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private usesAsyncSafeStorage(): boolean {
    return typeof this.safeStorage?.isAsyncEncryptionAvailable === 'function';
  }

  private isSyncEncryptionAvailable(): boolean {
    try {
      return Boolean(this.safeStorage?.isEncryptionAvailable?.());
    } catch {
      return false;
    }
  }

  isEncryptionAvailable(): boolean {
    if (this.usesAsyncSafeStorage()) {
      return Boolean(this.encryptionAvailableCache);
    }
    return this.isSyncEncryptionAvailable();
  }

  private async checkAsyncEncryptionAvailable(): Promise<boolean> {
    try {
      const available = Boolean(await this.safeStorage?.isAsyncEncryptionAvailable?.());
      this.encryptionAvailableCache = available;
      return available;
    } catch {
      this.encryptionAvailableCache = false;
      return false;
    }
  }

  private writeEncryptedAtomically(encrypted: Buffer): void {
    fs.mkdirSync(path.dirname(this.encryptedFilePath), { recursive: true });
    const tmpPath = `${this.encryptedFilePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
      fs.renameSync(tmpPath, this.encryptedFilePath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // 忽略临时文件清理失败
        }
      }
      throw err;
    }
  }

  private async refreshCacheAsync(): Promise<void> {
    const available = await this.checkAsyncEncryptionAvailable();
    if (!available || !fs.existsSync(this.encryptedFilePath)) {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      return;
    }

    try {
      const stat = fs.statSync(this.encryptedFilePath);
      if (this.cachedMtimeMs === stat.mtimeMs && this.cachedPayload !== null) {
        return;
      }

      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) {
        this.cachedPayload = {};
        this.cachedMtimeMs = stat.mtimeMs;
        return;
      }

      const decryptedObj = await this.safeStorage?.decryptStringAsync?.(encrypted);
      const rawJson = decryptedObj?.result ?? '';
      const parsed = rawJson ? normalizePayload(JSON.parse(rawJson)) : {};
      this.cachedPayload = parsed;
      this.cachedMtimeMs = stat.mtimeMs;

      if (
        decryptedObj?.shouldReEncrypt &&
        Object.keys(parsed).length > 0 &&
        typeof this.safeStorage?.encryptStringAsync === 'function'
      ) {
        try {
          const reEncrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(parsed));
          this.writeEncryptedAtomically(reEncrypted);
          this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
        } catch {
          // 重加密失败不影响内存态
        }
      }
    } catch {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
    }
  }

  async initialize(): Promise<void> {
    if (this.usesAsyncSafeStorage()) {
      await this.refreshCacheAsync();
      return;
    }
    this.encryptionAvailableCache = this.isSyncEncryptionAvailable();
  }

  private readPayload(): StoredSecretsPayload {
    if (!this.safeStorage || !this.isEncryptionAvailable()) {
      return {};
    }
    if (!fs.existsSync(this.encryptedFilePath)) {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      return {};
    }
    if (this.usesAsyncSafeStorage()) {
      return this.cachedPayload ?? {};
    }
    try {
      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) return {};
      const decrypted = this.safeStorage.decryptString?.(encrypted) ?? '';
      if (!decrypted) return {};
      return normalizePayload(JSON.parse(decrypted));
    } catch {
      return {};
    }
  }

  private persistPayloadSync(payload: StoredSecretsPayload): void {
    if (Object.keys(payload).length === 0) {
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      return;
    }
    if (!this.safeStorage || !this.isSyncEncryptionAvailable() || !this.safeStorage.encryptString) {
      throw new Error('OS safeStorage encryption is not available.');
    }
    const encrypted = this.safeStorage.encryptString(JSON.stringify(payload));
    this.writeEncryptedAtomically(encrypted);
    this.cachedPayload = payload;
    try {
      this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = null;
    }
  }

  private async persistPayloadAsync(payload: StoredSecretsPayload): Promise<void> {
    if (!this.usesAsyncSafeStorage()) {
      this.persistPayloadSync(payload);
      return;
    }
    if (Object.keys(payload).length === 0) {
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      return;
    }
    const available = await this.checkAsyncEncryptionAvailable();
    if (!available || typeof this.safeStorage?.encryptStringAsync !== 'function') {
      throw new Error('OS safeStorage encryption is not available.');
    }
    const encrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(payload));
    this.writeEncryptedAtomically(encrypted);
    this.cachedPayload = payload;
    try {
      this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = null;
    }
  }

  /** 获取单个插件已解密的 secret 映射（仅供主进程下发给实盘异步/生命周期钩子与日志脱敏） */
  getPluginSecrets(pluginId: string, fieldKeys?: readonly string[]): PluginSecretsMap {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    const result: Record<string, string | null> = {};

    if (fieldKeys !== undefined) {
      for (const key of fieldKeys) {
        result[key] = Object.hasOwn(stored, key) ? stored[key] : null;
      }
    } else {
      for (const [key, val] of Object.entries(stored)) {
        result[key] = val;
      }
    }
    return result;
  }

  /** 查询单个插件各 secret 字段的脱敏配置状态（永不返回明文） */
  getPluginSecretStatuses(
    pluginId: string,
    fieldKeys: readonly string[]
  ): PluginSecretFieldStatus[] {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    return fieldKeys.map((key) => ({
      key,
      configured: Object.hasOwn(stored, key) && Boolean(stored[key]),
    }));
  }

  /** 查询指定插件已保存的密钥数量（用于同 ID 覆盖更新确认弹窗提示） */
  getSecretCount(pluginId: string): number {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
    return stored ? Object.keys(stored).length : 0;
  }

  /** 获取所有已保存密钥明文值（仅用于主进程/Worker 内存日志脱敏） */
  getAllPlainSecretValues(pluginId?: string): string[] {
    const payload = this.readPayload();
    if (pluginId !== undefined) {
      return Object.values(Object.hasOwn(payload, pluginId) ? payload[pluginId] : {});
    }
    const values: string[] = [];
    for (const fields of Object.values(payload)) {
      values.push(...Object.values(fields));
    }
    return values;
  }

  setSecretSync(pluginId: string, fieldKey: string, plainValue: string): void {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    const trimmed = plainValue.trim();
    if (!trimmed) {
      throw new Error('密钥不能为空；如需移除请使用清除操作。');
    }
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use setSecretAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    const prevPluginFields = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    const next: StoredSecretsPayload = {
      ...payload,
      [pluginId]: {
        ...prevPluginFields,
        [fieldKey]: trimmed,
      },
    };
    this.persistPayloadSync(next);
  }

  async setSecretAsync(pluginId: string, fieldKey: string, plainValue: string): Promise<void> {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    const trimmed = plainValue.trim();
    if (!trimmed) {
      throw new Error('密钥不能为空；如需移除请使用清除操作。');
    }
    return this.enqueueWrite(async () => {
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      const payload = this.readPayload();
      const prevPluginFields = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
      const next: StoredSecretsPayload = {
        ...payload,
        [pluginId]: {
          ...prevPluginFields,
          [fieldKey]: trimmed,
        },
      };
      await this.persistPayloadAsync(next);
    });
  }

  clearSecretSync(pluginId: string, fieldKey: string): void {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use clearSecretAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    const existing = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
    if (!existing || !Object.hasOwn(existing, fieldKey)) return;
    const nextFields = { ...existing };
    delete nextFields[fieldKey];
    const next = { ...payload };
    if (Object.keys(nextFields).length === 0) {
      delete next[pluginId];
    } else {
      next[pluginId] = nextFields;
    }
    this.persistPayloadSync(next);
  }

  async clearSecretAsync(pluginId: string, fieldKey: string): Promise<void> {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    return this.enqueueWrite(async () => {
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      const payload = this.readPayload();
      const existing = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
      if (!existing || !Object.hasOwn(existing, fieldKey)) return;
      const nextFields = { ...existing };
      delete nextFields[fieldKey];
      const next = { ...payload };
      if (Object.keys(nextFields).length === 0) {
        delete next[pluginId];
      } else {
        next[pluginId] = nextFields;
      }
      await this.persistPayloadAsync(next);
    });
  }

  clearPluginSecretsSync(pluginId: string): void {
    assertValidPluginId(pluginId);
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use clearPluginSecretsAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    if (!Object.hasOwn(payload, pluginId)) return;
    const next = { ...payload };
    delete next[pluginId];
    this.persistPayloadSync(next);
  }

  async clearPluginSecretsAsync(pluginId: string): Promise<void> {
    assertValidPluginId(pluginId);
    return this.enqueueWrite(async () => {
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      const payload = this.readPayload();
      if (!Object.hasOwn(payload, pluginId)) return;
      const next = { ...payload };
      delete next[pluginId];
      await this.persistPayloadAsync(next);
    });
  }

  clearAll(): void {
    if (fs.existsSync(this.encryptedFilePath)) {
      fs.unlinkSync(this.encryptedFilePath);
    }
    this.cachedPayload = {};
    this.cachedMtimeMs = null;
  }
}
