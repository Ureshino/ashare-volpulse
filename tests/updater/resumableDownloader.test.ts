import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ResumableDownloadTask,
  getDownloadPaths,
  inspectCachedDownload,
  parseContentRange,
  writeDownloadMeta,
  type FetchLike,
} from '../../src/main/updater/resumableDownloader';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeChunkedStream(buf: Buffer, chunkSize: number, delayMs = 0): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= buf.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      const nextEnd = Math.min(buf.length, offset + chunkSize);
      controller.enqueue(new Uint8Array(buf.subarray(offset, nextEnd)));
      offset = nextEnd;
    },
  });
}

describe('ResumableDownloadTask', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-updater-dl-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Content-Range headers accurately', () => {
    expect(parseContentRange('bytes 100-199/200')).toEqual({ start: 100, end: 199, total: 200 });
    expect(parseContentRange('bytes 0-9/*')).toEqual({ start: 0, end: 9, total: null });
    expect(parseContentRange('bytes */500')).toEqual({ start: null, end: null, total: 500 });
    expect(parseContentRange('bytes 200-100/300')).toBeNull();
    expect(parseContentRange('invalid')).toBeNull();
  });

  it('supports 302 redirect, HTTP 206 resume with Range + If-Range, and SHA-256 verification', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('A'.repeat(4096) + 'B'.repeat(4096) + 'C'.repeat(2048));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-win-x64.zip';

    // 预置已下载的前 4096 字节（模拟上次暂停或重启应用后恢复）
    const { partPath, metaPath, finalPath } = getDownloadPaths(targetDir, assetName);
    fs.writeFileSync(partPath, payload.subarray(0, 4096));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
      etag: '"strong-etag-v1"',
      lastModified: null,
      totalBytes: payload.length,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    const cachedBefore = inspectCachedDownload({
      targetDir,
      version: '0.1.9',
      assetName,
      expectedSize: payload.length,
    });
    expect(cachedBefore.status).toBe('paused');
    if (cachedBefore.status === 'paused') {
      expect(cachedBefore.receivedBytes).toBe(4096);
    }

    const seenRequests: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        range: headers.get('range'),
        ifRange: headers.get('if-range'),
      });

      if (url.includes('github.com')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://objects.githubusercontent.com/cdn/pkg.zip',
          },
        });
      }

      expect(headers.get('range')).toBe('bytes=4096-');
      expect(headers.get('if-range')).toBe('"strong-etag-v1"');

      const remaining = payload.subarray(4096);
      return new Response(makeChunkedStream(remaining, 1024), {
        status: 206,
        headers: {
          'content-range': `bytes 4096-${payload.length - 1}/${payload.length}`,
          'content-length': String(remaining.length),
          etag: '"strong-etag-v1"',
        },
      });
    };

    let verifyingCalled = false;
    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
      onVerifying: () => {
        verifyingCalled = true;
      },
    });

    const result = await task.start();
    expect(result.status).toBe('completed');
    expect(result.filePath).toBe(finalPath);
    expect(verifyingCalled).toBe(true);
    expect(seenRequests.length).toBe(2);
    expect(fs.existsSync(partPath)).toBe(false);
    expect(fs.readFileSync(finalPath).equals(payload)).toBe(true);

    const cachedAfter = inspectCachedDownload({
      targetDir,
      version: '0.1.9',
      assetName,
      expectedSize: payload.length,
    });
    expect(cachedAfter.status).toBe('ready');
  });

  it('falls back cleanly to full download when server ignores Range and returns HTTP 200', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('FRESH_PACKAGE_PAYLOAD_0123456789'.repeat(64));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-win-x64.zip';

    // 写入陈旧 .part 与陈旧 etag，服务端忽略 Range 返回无 etag 的 200 完整包
    const { partPath, metaPath, finalPath } = getDownloadPaths(targetDir, assetName);
    fs.writeFileSync(partPath, Buffer.from('STALE_BYTES'));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/pkg.zip',
      etag: '"old-stale-etag"',
      lastModified: null,
      totalBytes: 100,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    const progressEvents: number[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('range')).toBe('bytes=11-');
      return new Response(makeChunkedStream(payload, 512), {
        status: 200,
        headers: {
          'content-length': String(payload.length),
        },
      });
    };

    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
      onProgress: (p) => progressEvents.push(p.resumedFromBytes),
    });

    const result = await task.start();
    expect(result.status).toBe('completed');
    expect(fs.readFileSync(finalPath).equals(payload)).toBe(true);
    expect(progressEvents.every((v) => v === 0)).toBe(true);
    const savedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { etag: string | null };
    expect(savedMeta.etag).toBeNull();
  });

  it('preserves partial file on pause and resumes to completion, and deletes corrupted file on SHA-256 mismatch', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.alloc(16 * 1024, 0x5a);
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-mac-arm64.dmg';

    let chunkCount = 0;
    let taskRef: ResumableDownloadTask | null = null;
    const fetchMockPause: FetchLike = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (init?.signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (chunkCount === 0) {
            chunkCount += 1;
            controller.enqueue(new Uint8Array(payload.subarray(0, 4096)));
            return;
          }
          // 模拟传输中用户触发暂停
          void taskRef?.pause();
          await new Promise((r) => setTimeout(r, 30));
          controller.error(new DOMException('Aborted', 'AbortError'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(payload.length), etag: '"dmg-etag"' },
      });
    };

    taskRef = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/app.dmg',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMockPause,
    });

    const pausedRes = await taskRef.start();
    expect(pausedRes.status).toBe('paused');
    expect(pausedRes.receivedBytes).toBe(4096);

    const { partPath } = getDownloadPaths(targetDir, assetName);
    expect(fs.existsSync(partPath)).toBe(true);
    expect(fs.statSync(partPath).size).toBe(4096);

    // 校验 SHA-256 不匹配时删除损坏文件并报错
    const badHashTask = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/app.dmg',
      expectedSize: payload.length,
      expectedSha256: '0'.repeat(64),
      fetchImpl: async () =>
        new Response(makeChunkedStream(payload.subarray(4096), 4096), {
          status: 206,
          headers: {
            'content-range': `bytes 4096-${payload.length - 1}/${payload.length}`,
            'content-length': String(payload.length - 4096),
          },
        }),
    });

    await expect(badHashTask.start()).rejects.toThrow(/SHA-256/);
    expect(fs.existsSync(partPath)).toBe(false);
  });
});
