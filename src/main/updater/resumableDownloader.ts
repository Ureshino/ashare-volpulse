import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UpdateDownloadProgress } from '../../shared/types';
import { isSafeExternalHttpsUrl } from './releaseUtils';

export type FetchLike = typeof globalThis.fetch;

export interface DownloadStateMeta {
  version: string;
  assetName: string;
  downloadUrl: string;
  etag: string | null;
  lastModified: string | null;
  totalBytes: number | null;
  expectedSha256: string | null;
  verified: boolean;
  updatedAt: number;
}

export interface ParsedContentRange {
  start: number | null;
  end: number | null;
  total: number | null;
}

export type CachedDownloadInspection =
  | { status: 'none' }
  | {
      status: 'paused';
      partPath: string;
      receivedBytes: number;
      totalBytes: number | null;
      meta: DownloadStateMeta | null;
    }
  | {
      status: 'ready';
      filePath: string;
      receivedBytes: number;
      totalBytes: number;
      meta: DownloadStateMeta;
    };

export interface ResumableDownloadOptions {
  targetDir: string;
  version: string;
  assetName: string;
  downloadUrl: string;
  expectedSize?: number | null;
  expectedSha256: string;
  userAgent?: string;
  fetchImpl?: FetchLike;
  /** 仅用于本地 127.0.0.1 单元测试；生产默认严格要求 https:// */
  allowInsecureHttpForTest?: boolean;
  onProgress?: (progress: UpdateDownloadProgress) => void;
  onVerifying?: () => void;
}

export interface ResumableDownloadResult {
  status: 'completed' | 'paused' | 'cancelled';
  filePath?: string;
  receivedBytes: number;
  totalBytes: number | null;
}

const META_FILENAME = 'download-state.json';
const MAX_REDIRECT_HOPS = 8;
const PROGRESS_THROTTLE_MS = 120;

export function getDownloadPaths(targetDir: string, assetName: string) {
  const safeBase = path.basename(assetName);
  return {
    finalPath: path.join(targetDir, safeBase),
    partPath: path.join(targetDir, `${safeBase}.part`),
    metaPath: path.join(targetDir, META_FILENAME),
  };
}

/** 解析 HTTP Content-Range 头，例如 `bytes 100-199/200` 或 `bytes *\/200` */
export function parseContentRange(header: string | null | undefined): ParsedContentRange | null {
  if (!header) return null;
  const trimmed = header.trim();
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const total = rangeMatch[3] === '*' ? null : Number(rangeMatch[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
    if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
    return { start, end, total };
  }
  const unsatisfiedMatch = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfiedMatch) {
    const total = Number(unsatisfiedMatch[1]);
    if (!Number.isSafeInteger(total) || total < 0) return null;
    return { start: null, end: null, total };
  }
  return null;
}

export function readDownloadMeta(metaPath: string): DownloadStateMeta | null {
  try {
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.version !== 'string' || typeof raw.assetName !== 'string') return null;
    return {
      version: raw.version,
      assetName: raw.assetName,
      downloadUrl: typeof raw.downloadUrl === 'string' ? raw.downloadUrl : '',
      etag: typeof raw.etag === 'string' && raw.etag.trim() ? raw.etag.trim() : null,
      lastModified:
        typeof raw.lastModified === 'string' && raw.lastModified.trim()
          ? raw.lastModified.trim()
          : null,
      totalBytes:
        typeof raw.totalBytes === 'number' && Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0
          ? Math.floor(raw.totalBytes)
          : null,
      expectedSha256:
        typeof raw.expectedSha256 === 'string' && raw.expectedSha256.trim()
          ? raw.expectedSha256.trim().toLowerCase()
          : null,
      verified: raw.verified === true,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function writeDownloadMeta(metaPath: string, meta: DownloadStateMeta): void {
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  const tmpPath = `${metaPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmpPath, metaPath);
}

/** 计算文件 SHA-256（流式处理，避免大文件占内存） */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

/** 启动或检查更新后探测目标版本的本地缓存状态（已完成 / 可续传 / 无缓存） */
export function inspectCachedDownload(params: {
  targetDir: string;
  version: string;
  assetName: string;
  expectedSize?: number | null;
}): CachedDownloadInspection {
  const { finalPath, partPath, metaPath } = getDownloadPaths(params.targetDir, params.assetName);
  const meta = readDownloadMeta(metaPath);
  const metaMatches =
    meta !== null && meta.version === params.version && meta.assetName === params.assetName;

  const hasValidSha256 =
    meta !== null &&
    meta.expectedSha256 !== null &&
    /^[0-9a-f]{64}$/.test(meta.expectedSha256);

  if (metaMatches && meta.verified && hasValidSha256 && fs.existsSync(finalPath)) {
    try {
      const stat = fs.statSync(finalPath);
      if (
        stat.isFile() &&
        stat.size > 0 &&
        (!params.expectedSize || params.expectedSize <= 0 || stat.size === params.expectedSize)
      ) {
        return {
          status: 'ready',
          filePath: finalPath,
          receivedBytes: stat.size,
          totalBytes: stat.size,
          meta,
        };
      }
    } catch {
      // 忽略异常，继续检查 .part
    }
  }

  if (fs.existsSync(partPath)) {
    try {
      const stat = fs.statSync(partPath);
      if (stat.isFile() && stat.size > 0 && (metaMatches || meta === null)) {
        const totalBytes =
          meta?.totalBytes ??
          (params.expectedSize && params.expectedSize > 0 ? params.expectedSize : null);
        return {
          status: 'paused',
          partPath,
          receivedBytes: stat.size,
          totalBytes,
          meta: metaMatches ? meta : null,
        };
      }
    } catch {
      // 忽略异常
    }
  }

  return { status: 'none' };
}

function isAllowedDownloadUrl(raw: string, allowInsecureHttpForTest: boolean): boolean {
  if (isSafeExternalHttpsUrl(raw)) return true;
  if (!allowInsecureHttpForTest) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/** 仅使用强 ETag 或 Last-Modified 作为 If-Range（RFC 9110 禁止弱 ETag） */
function resolveIfRangeHeader(meta: DownloadStateMeta | null): string | null {
  if (!meta) return null;
  if (meta.etag && !meta.etag.startsWith('W/') && !meta.etag.startsWith('w/')) {
    return meta.etag;
  }
  return meta.lastModified;
}

/** 手动跟随 3xx 重定向，确保 GitHub Release -> CDN 跳转时始终保留 Range 与 If-Range 请求头 */
async function fetchWithRedirects(params: {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  fetchImpl: FetchLike;
  allowInsecureHttpForTest: boolean;
}): Promise<Response> {
  let currentUrl = params.url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedDownloadUrl(currentUrl, params.allowInsecureHttpForTest)) {
      throw new Error(`拒绝不安全的下载链接协议：${currentUrl}`);
    }
    const response = await params.fetchImpl(currentUrl, {
      method: 'GET',
      headers: params.headers,
      redirect: 'manual',
      signal: params.signal,
    });

    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;

    if (!isRedirect) {
      return response;
    }

    const location = response.headers.get('location');
    if (!location) {
      throw new Error(`下载重定向缺少 Location 头（HTTP ${response.status}）`);
    }
    try {
      await response.body?.cancel();
    } catch {
      // 忽略取消残留体异常
    }
    currentUrl = new URL(location, currentUrl).toString();
  }

  throw new Error('下载重定向次数过多，已中止。');
}

function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stream.closed || stream.destroyed) {
      resolve();
      return;
    }
    const done = () => resolve();
    stream.once('close', done);
    stream.once('error', done);
    stream.end();
  });
}

function writeChunkWithBackpressure(stream: fs.WriteStream, chunk: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      stream.removeListener('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      stream.removeListener('error', onError);
      resolve();
    };
    stream.once('error', onError);
    const ok = stream.write(chunk);
    if (ok) {
      stream.removeListener('error', onError);
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // 忽略删除异常
  }
}

/**
 * 支持 HTTP Range 断点续传、暂停/恢复/取消与 SHA-256 完整性校验的下载任务控制器。
 */
export class ResumableDownloadTask {
  private readonly options: ResumableDownloadOptions;
  private readonly controller = new AbortController();
  private stopIntent: 'none' | 'pause' | 'cancel' = 'none';
  private runPromise: Promise<ResumableDownloadResult> | null = null;

  constructor(options: ResumableDownloadOptions) {
    this.options = options;
  }

  start(): Promise<ResumableDownloadResult> {
    if (!this.runPromise) {
      this.runPromise = this.execute();
    }
    return this.runPromise;
  }

  async pause(): Promise<void> {
    if (this.stopIntent === 'none') {
      this.stopIntent = 'pause';
      this.controller.abort();
    }
    try {
      await this.runPromise;
    } catch {
      // 暂停由 AbortError 收敛
    }
  }

  async cancel(): Promise<void> {
    this.stopIntent = 'cancel';
    this.controller.abort();
    try {
      await this.runPromise;
    } catch {
      // 取消由 AbortError 收敛
    }
    const { partPath, metaPath } = getDownloadPaths(this.options.targetDir, this.options.assetName);
    safeUnlink(partPath);
    safeUnlink(metaPath);
  }

  private async execute(): Promise<ResumableDownloadResult> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const allowInsecureHttp = Boolean(this.options.allowInsecureHttpForTest);
    const expectedSha256 = this.options.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      throw new Error('缺少有效的 SHA-256 校验值，无法执行安全下载。');
    }

    fs.mkdirSync(this.options.targetDir, { recursive: true });
    const { finalPath, partPath, metaPath } = getDownloadPaths(
      this.options.targetDir,
      this.options.assetName
    );

    const existingMeta = readDownloadMeta(metaPath);
    const metaMatches =
      existingMeta !== null &&
      existingMeta.version === this.options.version &&
      existingMeta.assetName === this.options.assetName;

    // 若已存在最终文件且 SHA-256 校验通过，直接复用
    if (metaMatches && existingMeta.verified && fs.existsSync(finalPath)) {
      const actualHash = await computeFileSha256(finalPath);
      if (actualHash === expectedSha256) {
        const size = fs.statSync(finalPath).size;
        return {
          status: 'completed',
          filePath: finalPath,
          receivedBytes: size,
          totalBytes: size,
        };
      }
      safeUnlink(finalPath);
    }

    let offset = 0;
    if (fs.existsSync(partPath)) {
      const stat = fs.statSync(partPath);
      if (stat.isFile() && stat.size > 0 && (metaMatches || existingMeta === null)) {
        offset = stat.size;
      } else {
        safeUnlink(partPath);
      }
    }

    let totalBytes: number | null =
      (metaMatches ? existingMeta?.totalBytes : null) ??
      (this.options.expectedSize && this.options.expectedSize > 0
        ? Math.floor(this.options.expectedSize)
        : null);

    let activeMeta: DownloadStateMeta = {
      version: this.options.version,
      assetName: this.options.assetName,
      downloadUrl: this.options.downloadUrl,
      etag: metaMatches ? existingMeta.etag : null,
      lastModified: metaMatches ? existingMeta.lastModified : null,
      totalBytes,
      expectedSha256,
      verified: false,
      updatedAt: Date.now(),
    };

    let resumedFromBytes = offset;
    let receivedBytes = offset;
    let skipNetworkTransfer = false;
    let writeFlags: 'a' | 'w' = 'w';
    let response: Response;

    const performRequest = async (reqOffset: number): Promise<Response> => {
      const headers: Record<string, string> = {
        'User-Agent': this.options.userAgent ?? 'ashare-volpulse-updater',
      };
      if (reqOffset > 0) {
        headers.Range = `bytes=${reqOffset}-`;
        const ifRange = resolveIfRangeHeader(activeMeta);
        if (ifRange) {
          headers['If-Range'] = ifRange;
        }
      }
      return fetchWithRedirects({
        url: this.options.downloadUrl,
        headers,
        signal: this.controller.signal,
        fetchImpl,
        allowInsecureHttpForTest: allowInsecureHttp,
      });
    };

    try {
      response = await performRequest(offset);

      // 416 处理：如果服务端声明总长度刚好等于本地已下字节数，则说明已下载完整，直接进入校验；否则重置重下
      if (response.status === 416 && offset > 0) {
        const parsed416 = parseContentRange(response.headers.get('content-range'));
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        if (parsed416?.total !== null && parsed416?.total === offset) {
          totalBytes = parsed416.total;
          skipNetworkTransfer = true;
        } else {
          safeUnlink(partPath);
          offset = 0;
          resumedFromBytes = 0;
          receivedBytes = 0;
          response = await performRequest(0);
        }
      }

      if (!skipNetworkTransfer) {
        if (response.status === 206) {
          const parsedRange = parseContentRange(response.headers.get('content-range'));
          if (!parsedRange || parsedRange.start !== offset) {
            // Range 偏移与预期不符，安全回退从头重下，防止拼出损坏包
            try {
              await response.body?.cancel();
            } catch {
              // ignore
            }
            safeUnlink(partPath);
            offset = 0;
            resumedFromBytes = 0;
            receivedBytes = 0;
            response = await performRequest(0);
            if (response.status !== 200) {
              throw new Error(`断点续传回退重下失败（HTTP ${response.status}）`);
            }
            const cl = Number(response.headers.get('content-length') ?? '');
            if (Number.isFinite(cl) && cl > 0) {
              totalBytes = Math.floor(cl);
            }
            writeFlags = 'w';
          } else {
            if (parsedRange.total !== null) {
              totalBytes = parsedRange.total;
            } else {
              const cl = Number(response.headers.get('content-length') ?? '');
              if (Number.isFinite(cl) && cl > 0) {
                totalBytes = offset + Math.floor(cl);
              }
            }
            writeFlags = 'a';
          }
        } else if (response.status === 200) {
          // 服务端不支持 Range 或 If-Range 不匹配，清空 .part 从 0 重下
          offset = 0;
          resumedFromBytes = 0;
          receivedBytes = 0;
          const cl = Number(response.headers.get('content-length') ?? '');
          if (Number.isFinite(cl) && cl > 0) {
            totalBytes = Math.floor(cl);
          }
          writeFlags = 'w';
        } else {
          try {
            await response.body?.cancel();
          } catch {
            // ignore
          }
          throw new Error(`安装包下载请求失败（HTTP ${response.status}）`);
        }
      }
    } catch (err) {
      if (this.stopIntent === 'pause') {
        return { status: 'paused', receivedBytes, totalBytes };
      }
      if (this.stopIntent === 'cancel') {
        safeUnlink(partPath);
        safeUnlink(metaPath);
        return { status: 'cancelled', receivedBytes: 0, totalBytes };
      }
      throw err;
    }

    if (!skipNetworkTransfer) {
      const respEtag = response.headers.get('etag');
      const respLastMod = response.headers.get('last-modified');
      const isFreshFullDownload = writeFlags === 'w';
      activeMeta = {
        ...activeMeta,
        etag: isFreshFullDownload
          ? respEtag?.trim() || null
          : respEtag?.trim() || activeMeta.etag,
        lastModified: isFreshFullDownload
          ? respLastMod?.trim() || null
          : respLastMod?.trim() || activeMeta.lastModified,
        totalBytes,
        updatedAt: Date.now(),
      };
      writeDownloadMeta(metaPath, activeMeta);

      if (!response.body) {
        throw new Error('下载响应体为空，无法写入安装包。');
      }

      const writeStream = fs.createWriteStream(partPath, { flags: writeFlags });
      const reader = response.body.getReader();

      let lastEmitAt = 0;
      let speedWindowStartAt = Date.now();
      let speedWindowBytes = 0;
      let currentSpeed = 0;

      const emitProgress = (force: boolean) => {
        const now = Date.now();
        if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
        const elapsedMs = now - speedWindowStartAt;
        if (elapsedMs >= 300) {
          currentSpeed = Math.round((speedWindowBytes * 1000) / elapsedMs);
          speedWindowStartAt = now;
          speedWindowBytes = 0;
        } else if (force && elapsedMs > 0 && speedWindowBytes > 0) {
          currentSpeed = Math.round((speedWindowBytes * 1000) / elapsedMs);
        }
        lastEmitAt = now;
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10)
            : null;
        this.options.onProgress?.({
          receivedBytes,
          totalBytes,
          percent,
          bytesPerSecond: currentSpeed,
          resumedFromBytes,
        });
      };

      emitProgress(true);

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writeChunkWithBackpressure(writeStream, value);
            receivedBytes += value.byteLength;
            speedWindowBytes += value.byteLength;
            emitProgress(false);
          }
        }
        await closeWriteStream(writeStream);
      } catch (err) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        await closeWriteStream(writeStream);

        if (this.stopIntent === 'pause') {
          activeMeta = { ...activeMeta, updatedAt: Date.now() };
          writeDownloadMeta(metaPath, activeMeta);
          return { status: 'paused', receivedBytes, totalBytes };
        }
        if (this.stopIntent === 'cancel') {
          safeUnlink(partPath);
          safeUnlink(metaPath);
          return { status: 'cancelled', receivedBytes: 0, totalBytes };
        }
        throw err;
      }

      emitProgress(true);
    }

    if (this.stopIntent === 'pause') {
      return { status: 'paused', receivedBytes, totalBytes };
    }
    if (this.stopIntent === 'cancel') {
      safeUnlink(partPath);
      safeUnlink(metaPath);
      return { status: 'cancelled', receivedBytes: 0, totalBytes };
    }

    // 校验总大小（若服务端给出了确定长度）
    if (totalBytes !== null && totalBytes > 0) {
      const actualSize = fs.statSync(partPath).size;
      if (actualSize > totalBytes) {
        safeUnlink(partPath);
        safeUnlink(metaPath);
        throw new Error(
          `安装包大小异常（已下载 ${actualSize} 字节，超出预期 ${totalBytes} 字节），已清理损坏缓存，请重新下载。`
        );
      }
      if (actualSize < totalBytes) {
        throw new Error(
          `安装包下载未完整（已下载 ${actualSize} 字节，预期 ${totalBytes} 字节），请点击继续下载。`
        );
      }
    }

    // SHA-256 完整性校验
    this.options.onVerifying?.();
    const actualSha256 = await computeFileSha256(partPath);
    if (actualSha256 !== expectedSha256) {
      safeUnlink(partPath);
      safeUnlink(metaPath);
      throw new Error('安装包 SHA-256 校验失败，已清理损坏文件，请重新下载。');
    }

    safeUnlink(finalPath);
    fs.renameSync(partPath, finalPath);
    const finalSize = fs.statSync(finalPath).size;
    writeDownloadMeta(metaPath, {
      ...activeMeta,
      totalBytes: finalSize,
      verified: true,
      updatedAt: Date.now(),
    });

    return {
      status: 'completed',
      filePath: finalPath,
      receivedBytes: finalSize,
      totalBytes: finalSize,
    };
  }
}
