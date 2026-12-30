import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PLUGIN_DATA_DIR_NAME,
  PLUGIN_MAX_FILE_BYTES,
  PLUGIN_PREVIEW_TOKEN_TTL_MS,
  PLUGIN_VALIDATE_TIMEOUT_MS,
  PLUGINS_DIR_NAME,
} from '../../shared/constants';
import {
  assertValidPluginId,
  parseAndSanitizeConfigJson,
  sanitizeConfigValues,
} from '../../shared/pluginSanitizers';
import type {
  InstalledPluginRecord,
  PluginCommitImportOptions,
  PluginImportMismatchInfo,
  PluginImportPreview,
  PluginManifestSummary,
  PluginModuleFormat,
  PluginStaticMetaPreview,
} from '../../shared/pluginTypes';
import type { AppDatabase } from '../storage/database';
import type { PluginSecretStore } from '../storage/pluginSecretStore';
import type { WorkerToHostMessage, WorkerValidateModuleResponse } from './protocol';
import { createSanitizedWorkerEnv, type PluginWorkerTransportFactory } from './transport';

interface CachedPreviewEntry {
  readonly previewToken: string;
  readonly fileName: string;
  readonly buffer: Buffer;
  readonly sha256: string;
  readonly staticMeta: PluginStaticMetaPreview;
  readonly expiresAt: number;
}

export interface PluginImportServiceOptions {
  readonly userDataDir: string;
  readonly database: AppDatabase;
  readonly secretStore: PluginSecretStore;
  readonly workerEntryPath: string;
  readonly transportFactory: PluginWorkerTransportFactory;
  readonly validateTimeoutMs?: number;
  readonly now?: () => number;
}

export interface PluginHashCheckEntry {
  readonly record: InstalledPluginRecord;
  readonly filePath: string;
  readonly diskSha256: string | null;
  readonly hashMatches: boolean;
}

export interface CommitImportInternalResult {
  readonly ok: boolean;
  readonly mismatch?: PluginImportMismatchInfo;
  readonly record?: InstalledPluginRecord;
  readonly manifest?: PluginManifestSummary;
  readonly error?: string;
}

const ALLOWED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

function computeSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function stripCommentsForStaticInspect(source: string): string {
  // 简易剥离单行与块注释（保留字符串字面量，防止 URL 中的 // 被误截断）
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, strLiteral) => (strLiteral ? match : ' ')
  );
}

/** 静态探测模块格式（零代码执行） */
export function detectPluginModuleFormat(
  source: string,
  fileName: string
): PluginModuleFormat {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.cjs') return 'cjs';
  if (ext === '.mjs') return 'esm';

  const stripped = stripCommentsForStaticInspect(source);
  if (/\bexport\s+default\b/.test(stripped) || /^\s*import\s+/m.test(stripped)) {
    return 'esm';
  }
  if (/\bmodule\.exports\b/.test(stripped) || /\bexports\s*\./.test(stripped)) {
    return 'cjs';
  }
  return 'esm';
}

function extractStaticStringField(stripped: string, fieldName: string): string | null {
  const regex = new RegExp(
    `(?:^|[\\s,{])${fieldName}\\s*:\\s*(?:'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)")`,
    'm'
  );
  const match = regex.exec(stripped);
  const raw = match?.[1] ?? match?.[2] ?? null;
  return raw !== null ? raw.trim() : null;
}

function extractStaticNumberField(stripped: string, fieldName: string): number | null {
  const regex = new RegExp(`(?:^|[\\s,{])${fieldName}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`, 'm');
  const match = regex.exec(stripped);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

/** 零执行静态提取元信息预览（优先从 export default / module.exports 块提取） */
export function extractStaticMetaPreview(
  source: string,
  fileName: string
): PluginStaticMetaPreview {
  const stripped = stripCommentsForStaticInspect(source);
  const exportIdx = Math.max(
    stripped.lastIndexOf('export default'),
    stripped.lastIndexOf('module.exports')
  );
  const primarySegment = exportIdx >= 0 ? stripped.slice(exportIdx) : stripped;

  const pickStr = (field: string) =>
    extractStaticStringField(primarySegment, field) ?? extractStaticStringField(stripped, field);
  const pickNum = (field: string) =>
    extractStaticNumberField(primarySegment, field) ?? extractStaticNumberField(stripped, field);

  return {
    id: pickStr('id'),
    name: pickStr('name'),
    version: pickStr('version'),
    description: pickStr('description'),
    author: pickStr('author'),
    apiVersion: pickNum('apiVersion'),
    detectedFormat: detectPluginModuleFormat(source, fileName),
  };
}

function resolveSafeChildPath(baseDir: string, segment: string, label: string): string {
  if (
    !segment ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\0') ||
    segment === '.' ||
    segment === '..'
  ) {
    throw new Error(`非法${label}路径段：${segment}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, segment);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label}路径越界：${segment}`);
  }
  return resolvedTarget;
}

const SAFE_MANAGED_FILENAME_REGEX = /^[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])\.(?:mjs|cjs)$/;

/**
 * 单文件插件两阶段防 TOCTOU 导入、一次性校验子进程与磁盘 SHA-256 完整性服务。
 */
export class PluginImportService {
  private readonly pluginsDir: string;
  private readonly pluginDataDir: string;
  private readonly database: AppDatabase;
  private readonly secretStore: PluginSecretStore;
  private readonly workerEntryPath: string;
  private readonly transportFactory: PluginWorkerTransportFactory;
  private readonly validateTimeoutMs: number;
  private readonly now: () => number;

  private readonly previewCache = new Map<string, CachedPreviewEntry>();

  constructor(options: PluginImportServiceOptions) {
    this.pluginsDir = path.join(options.userDataDir, PLUGINS_DIR_NAME);
    this.pluginDataDir = path.join(options.userDataDir, PLUGIN_DATA_DIR_NAME);
    this.database = options.database;
    this.secretStore = options.secretStore;
    this.workerEntryPath = options.workerEntryPath;
    this.transportFactory = options.transportFactory;
    this.validateTimeoutMs = options.validateTimeoutMs ?? PLUGIN_VALIDATE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  getPluginDataDir(pluginId: string): string {
    const safeId = assertValidPluginId(pluginId);
    return resolveSafeChildPath(this.pluginDataDir, safeId, '插件数据目录');
  }

  getManagedFilePath(fileName: string): string {
    if (
      typeof fileName !== 'string' ||
      fileName.includes('..') ||
      !SAFE_MANAGED_FILENAME_REGEX.test(fileName)
    ) {
      throw new Error(`非法插件托管文件名：${String(fileName)}`);
    }
    const baseName = fileName.slice(0, -4);
    assertValidPluginId(baseName);
    return resolveSafeChildPath(this.pluginsDir, fileName, '插件托管文件');
  }

  private resolveExistingVersion(existing: InstalledPluginRecord): string | null {
    if (existing.manifestJson) {
      try {
        const parsed = JSON.parse(existing.manifestJson) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      } catch {
        // 忽略损坏的 manifestJson，回退读取磁盘静态预览
      }
    }
    try {
      const existingPath = this.getManagedFilePath(existing.fileName);
      if (fs.existsSync(existingPath)) {
        const oldSource = fs.readFileSync(existingPath, 'utf8');
        return extractStaticMetaPreview(oldSource, existing.fileName).version;
      }
    } catch {
      return null;
    }
    return null;
  }

  private purgeExpiredPreviews(): void {
    const ts = this.now();
    for (const [token, entry] of this.previewCache.entries()) {
      if (entry.expiresAt <= ts) {
        this.previewCache.delete(token);
      }
    }
  }

  /**
   * 阶段 1（零执行）：读取并缓存原始字节、计算 SHA-256、静态提取元信息并签发一次性 previewToken。
   */
  previewImportFile(filePath: string): PluginImportPreview {
    this.purgeExpiredPreviews();
    const trimmed = filePath.trim();
    if (!trimmed) {
      throw new Error('请选择要导入的 .js 插件文件');
    }
    const ext = path.extname(trimmed).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new Error(`仅支持导入单文件 .js / .mjs / .cjs 插件，收到：${ext || '无扩展名'}`);
    }
    if (!fs.existsSync(trimmed)) {
      throw new Error(`插件文件不存在：${trimmed}`);
    }

    const stat = fs.statSync(trimmed);
    if (!stat.isFile()) {
      throw new Error('导入目标必须为普通文件');
    }
    if (stat.size <= 0) {
      throw new Error('插件文件内容为空');
    }
    if (stat.size > PLUGIN_MAX_FILE_BYTES) {
      throw new Error(
        `插件文件体积 ${(stat.size / (1024 * 1024)).toFixed(2)} MB 超过上限 2 MB`
      );
    }

    const buffer = fs.readFileSync(trimmed);
    if (buffer.length <= 0) {
      throw new Error('插件文件内容为空');
    }
    if (buffer.length > PLUGIN_MAX_FILE_BYTES) {
      throw new Error(
        `插件文件体积 ${(buffer.length / (1024 * 1024)).toFixed(2)} MB 超过上限 2 MB`
      );
    }
    const sourceText = buffer.toString('utf8');
    const sha256 = computeSha256(buffer);
    const fileName = path.basename(trimmed);
    const staticMeta = extractStaticMetaPreview(sourceText, fileName);

    let isExisting = false;
    let existingVersion: string | null = null;
    let inheritedSecretCount = 0;
    if (staticMeta.id) {
      const existing = this.database.getInstalledPlugin(staticMeta.id);
      if (existing) {
        isExisting = true;
        inheritedSecretCount = this.secretStore.getSecretCount(staticMeta.id);
        existingVersion = this.resolveExistingVersion(existing);
      }
    }

    const previewToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = this.now() + PLUGIN_PREVIEW_TOKEN_TTL_MS;
    this.previewCache.set(previewToken, {
      previewToken,
      fileName,
      buffer,
      sha256,
      staticMeta,
      expiresAt,
    });

    return {
      previewToken,
      fileName,
      fileSizeBytes: buffer.length,
      sha256,
      sourcePreview: sourceText,
      staticMeta,
      isExisting,
      existingVersion,
      inheritedSecretCount,
      expiresAt,
    };
  }

  /**
   * 拉起一次性短生命周期校验子进程验证插件协议，校验完立即销毁，绝不波及常驻实盘插件进程。
   */
  async validateModuleInOneShotWorker(
    filePath: string,
    format: PluginModuleFormat
  ): Promise<PluginManifestSummary> {
    const transport = this.transportFactory({
      modulePath: this.workerEntryPath,
      args: ['--validate-only'],
      env: createSanitizedWorkerEnv(),
      serviceName: 'ashare-volpulse-plugin-validator',
    });

    return await new Promise<PluginManifestSummary>((resolve, reject) => {
      let settled = false;
      const reqId = 1;

      const finish = (err: Error | null, manifest?: PluginManifestSummary) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubMsg();
        unsubExit();
        transport.kill();
        if (err) {
          reject(err);
        } else if (manifest) {
          resolve(manifest);
        } else {
          reject(new Error('插件校验未返回有效元信息'));
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`插件校验超时（> ${this.validateTimeoutMs}ms）`));
      }, this.validateTimeoutMs);

      const unsubMsg = transport.onMessage((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as WorkerToHostMessage;
        if (msg.type === 'ready') {
          transport.postMessage({
            type: 'validate-module',
            reqId,
            filePath,
            format,
          });
          return;
        }
        if (msg.type === 'response' && msg.reqId === reqId) {
          if (msg.ok) {
            const data = msg.data as WorkerValidateModuleResponse;
            finish(null, data.manifest);
          } else {
            finish(new Error(msg.error || '插件协议校验失败'));
          }
        }
      });

      const unsubExit = transport.onExit((code) => {
        if (!settled) {
          finish(new Error(`一次性插件校验进程异常退出（code=${String(code)}）`));
        }
      });
    });
  }

  /**
   * 阶段 2（防 TOCTOU）：仅使用预览阶段内存缓存的字节（绝不重读外部路径），
   * 在一次性校验子进程通过后原子落盘并写入数据库；失败时宿主托管文件原子回滚。
   */
  async commitImport(
    previewToken: string,
    options?: PluginCommitImportOptions
  ): Promise<CommitImportInternalResult> {
    this.purgeExpiredPreviews();
    const cached = this.previewCache.get(previewToken);
    if (!cached) {
      return { ok: false, error: '导入预览令牌无效或已过期，请重新选择插件文件。' };
    }

    // 二次校验内存缓存字节 SHA-256
    const verifyHash = computeSha256(cached.buffer);
    if (verifyHash !== cached.sha256) {
      this.previewCache.delete(previewToken);
      return { ok: false, error: '缓存字节完整性校验失败，已中止安装。' };
    }

    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const format = cached.staticMeta.detectedFormat;
    const ext = format === 'cjs' ? '.cjs' : '.mjs';
    const stagingPath = path.join(
      this.pluginsDir,
      `.staging-${crypto.randomBytes(8).toString('hex')}${ext}`
    );

    let manifest: PluginManifestSummary;
    try {
      fs.writeFileSync(stagingPath, cached.buffer);
      manifest = await this.validateModuleInOneShotWorker(stagingPath, format);
    } catch (err: unknown) {
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // 忽略清理失败
      }
      this.previewCache.delete(previewToken);
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const existing = this.database.getInstalledPlugin(manifest.id);
    const realExistingVersion = existing ? this.resolveExistingVersion(existing) : null;
    const realInheritedSecretCount = existing ? this.secretStore.getSecretCount(manifest.id) : 0;

    // 严格校验静态预览 id / version 与运行时导出一致性：
    // 动态构造导致 staticMeta.id === null 或 version === null 时绝不放行，必须二次确认并展示真实覆盖/密钥继承信息
    const idMismatch = cached.staticMeta.id !== manifest.id;
    const versionMismatch = cached.staticMeta.version !== manifest.version;

    if ((idMismatch || versionMismatch) && !options?.confirmMismatch) {
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // 忽略
      }
      return {
        ok: false,
        mismatch: {
          staticId: cached.staticMeta.id,
          runtimeId: manifest.id,
          staticVersion: cached.staticMeta.version,
          runtimeVersion: manifest.version,
          isExisting: Boolean(existing),
          existingVersion: realExistingVersion,
          inheritedSecretCount: realInheritedSecretCount,
        },
        error:
          cached.staticMeta.id === null || cached.staticMeta.version === null
            ? '插件 id 或 version 无法在零执行阶段静态识别（疑似动态构造），请核实运行时实际导出并二次确认后再安装。'
            : '插件运行时导出的 id 或 version 与静态源码预览不一致，请二次确认后再安装。',
      };
    }

    const targetFileName = `${manifest.id}${ext}`;
    const targetPath = this.getManagedFilePath(targetFileName);
    const oldFilePath = existing ? this.getManagedFilePath(existing.fileName) : null;

    // 保留原有非敏感配置（按新 Schema 重清洗）
    const mergedConfigJson = existing
      ? JSON.stringify(parseAndSanitizeConfigJson(existing.configJson, manifest.configSchema))
      : JSON.stringify(sanitizeConfigValues(manifest.configSchema, {}));

    let previousTargetBackup: Buffer | null = null;
    if (fs.existsSync(targetPath)) {
      previousTargetBackup = fs.readFileSync(targetPath);
    }

    const nowMs = this.now();
    const record: InstalledPluginRecord = {
      id: manifest.id,
      fileName: targetFileName,
      moduleFormat: format,
      enabled: options?.enabled ?? existing?.enabled ?? true,
      replayEnabled: options?.replayEnabled ?? existing?.replayEnabled ?? manifest.supportsReplay,
      configJson: mergedConfigJson,
      manifestJson: JSON.stringify(manifest),
      sha256: cached.sha256,
      installedAt: existing?.installedAt ?? nowMs,
      updatedAt: nowMs,
    };

    try {
      fs.renameSync(stagingPath, targetPath);
      this.database.upsertInstalledPlugin(record);
      // 若覆盖更新且模块格式发生变化（如 .mjs <-> .cjs），清理旧文件
      if (oldFilePath && oldFilePath !== targetPath && fs.existsSync(oldFilePath)) {
        try {
          fs.unlinkSync(oldFilePath);
        } catch {
          // 忽略旧格式文件清理失败
        }
      }
      fs.mkdirSync(this.getPluginDataDir(manifest.id), { recursive: true });
      this.previewCache.delete(previewToken);
      return { ok: true, record, manifest };
    } catch (err: unknown) {
      // 原子回滚托管文件
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // 忽略
      }
      try {
        if (previousTargetBackup !== null) {
          fs.writeFileSync(targetPath, previousTargetBackup);
        } else if (fs.existsSync(targetPath)) {
          fs.unlinkSync(targetPath);
        }
      } catch {
        // 忽略回滚次级错误
      }
      this.previewCache.delete(previewToken);
      return {
        ok: false,
        error: `落盘或写库失败（已回滚）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 仅核查 installed_plugins 已登记记录的磁盘 SHA-256（绝不扫描/加载目录中未登记的新文件）。
   */
  verifyInstalledHashes(): PluginHashCheckEntry[] {
    const records = this.database.getInstalledPlugins();
    return records.map((record) => {
      let filePath: string;
      try {
        filePath = this.getManagedFilePath(record.fileName);
      } catch {
        return {
          record,
          filePath: path.join(this.pluginsDir, String(record.fileName ?? '')),
          diskSha256: null,
          hashMatches: false,
        };
      }
      if (!fs.existsSync(filePath)) {
        return { record, filePath, diskSha256: null, hashMatches: false };
      }
      try {
        const diskSha256 = computeSha256(fs.readFileSync(filePath));
        return {
          record,
          filePath,
          diskSha256,
          hashMatches: diskSha256 === record.sha256,
        };
      } catch {
        return { record, filePath, diskSha256: null, hashMatches: false };
      }
    });
  }

  /**
   * 用户在设置页明确点击「重新加载」确认本地修改后：
   * 防 TOCTOU：先冻结读取字节并写入临时校验副本，一次性校验子进程仅校验该冻结副本，
   * 通过后原子替换回托管路径并同步更新数据库 SHA-256 与 manifest_json。
   */
  async confirmReloadModified(pluginId: string): Promise<{
    record: InstalledPluginRecord;
    manifest: PluginManifestSummary;
  }> {
    const safeId = assertValidPluginId(pluginId);
    const existing = this.database.getInstalledPlugin(safeId);
    if (!existing) {
      throw new Error(`插件不存在：${safeId}`);
    }
    const filePath = this.getManagedFilePath(existing.fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`插件文件已缺失：${filePath}`);
    }

    const buffer = fs.readFileSync(filePath);
    if (buffer.length <= 0) {
      throw new Error('修改后的插件文件内容为空');
    }
    if (buffer.length > PLUGIN_MAX_FILE_BYTES) {
      throw new Error('修改后的插件文件体积超过 2 MB 上限');
    }

    const newSha = computeSha256(buffer);
    const ext = existing.moduleFormat === 'cjs' ? '.cjs' : '.mjs';
    const verifyStagingPath = path.join(
      this.pluginsDir,
      `.reload-verify-${crypto.randomBytes(8).toString('hex')}${ext}`
    );

    let manifest: PluginManifestSummary;
    try {
      fs.writeFileSync(verifyStagingPath, buffer);
      manifest = await this.validateModuleInOneShotWorker(verifyStagingPath, existing.moduleFormat);
      if (manifest.id !== existing.id) {
        throw new Error(`插件 id 不可被本地修改变更：期望 ${existing.id}，实际 ${manifest.id}`);
      }
      // 原子将已通过校验的冻结字节落盘回托管路径，消除校验与落库之间的 TOCTOU 窗口
      fs.renameSync(verifyStagingPath, filePath);
    } catch (err: unknown) {
      try {
        if (fs.existsSync(verifyStagingPath)) fs.unlinkSync(verifyStagingPath);
      } catch {
        // 忽略临时文件清理失败
      }
      throw err;
    }

    const sanitizedConfigJson = JSON.stringify(
      parseAndSanitizeConfigJson(existing.configJson, manifest.configSchema)
    );
    const manifestJson = JSON.stringify(manifest);

    const updatedAt = this.now();
    this.database.updateInstalledPlugin(safeId, {
      sha256: newSha,
      configJson: sanitizedConfigJson,
      manifestJson,
      updatedAt,
    });

    return {
      record: {
        ...existing,
        sha256: newSha,
        configJson: sanitizedConfigJson,
        manifestJson,
        updatedAt,
      },
      manifest,
    };
  }

  /** 删除托管插件文件、数据库记录与加密密钥（可选清理插件私有 dataDir） */
  async uninstallPlugin(pluginId: string, removeDataDir = false): Promise<boolean> {
    const safeId = assertValidPluginId(pluginId);
    const existing = this.database.getInstalledPlugin(safeId);
    if (!existing) return false;

    const filePath = this.getManagedFilePath(existing.fileName);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // 忽略文件删除失败
      }
    }

    await this.secretStore.clearPluginSecretsAsync(safeId);
    this.database.removeInstalledPlugin(safeId);

    if (removeDataDir) {
      const dataDir = this.getPluginDataDir(safeId);
      if (fs.existsSync(dataDir)) {
        try {
          fs.rmSync(dataDir, { recursive: true, force: true });
        } catch {
          // 忽略数据目录清理失败
        }
      }
    }

    return true;
  }
}
