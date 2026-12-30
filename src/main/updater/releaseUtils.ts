import {
  GITHUB_RELEASES_PAGE_URL,
  UPDATE_SHA256_SUMS_FILENAME,
} from '../../shared/constants';
import type {
  ReleaseUpdateInfo,
  UpdateAssetInfo,
  UpdatePlatformStrategy,
} from '../../shared/types';

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly normalized: string;
}

export interface GitHubReleaseAssetRaw {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
}

export interface GitHubReleaseRaw {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

const SEMVER_REGEX =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const SHA256_LINE_REGEX = /^([0-9a-fA-F]{64})\s+\*?(.+)$/;

/** 仅允许 https:// 外部链接（禁止 javascript:/file:/http:/data: 等协议） */
export function isSafeExternalHttpsUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 解析语义化版本号（支持前导 v、prerelease 与忽略 build metadata） */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_REGEX.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prereleaseRaw = match[4];
  const prerelease: (string | number)[] = prereleaseRaw
    ? prereleaseRaw
        .split('.')
        .filter((part) => part.length > 0)
        .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];

  const normalized = prereleaseRaw
    ? `${major}.${minor}.${patch}-${prereleaseRaw}`
    : `${major}.${minor}.${patch}`;

  return { major, minor, patch, prerelease, normalized };
}

/** 按 SemVer 2.0.0 规则比较两个版本号：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new RangeError(`Invalid semver comparison: "${a}" vs "${b}"`);
  }

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aIsNum = typeof ai === 'number';
    const bIsNum = typeof bi === 'number';
    if (aIsNum && bIsNum) return ai > bi ? 1 : -1;
    if (aIsNum !== bIsNum) return aIsNum ? -1 : 1;
    return String(ai) > String(bi) ? 1 : -1;
  }

  return 0;
}

/** 判断 candidate 是否严格高于 current */
export function isNewerVersion(candidate: string, current: string): boolean {
  const pc = parseSemver(candidate);
  const pcur = parseSemver(current);
  if (!pc || !pcur) return false;
  return compareSemver(pc.normalized, pcur.normalized) > 0;
}

/** 解析当前运行平台对应的更新策略 */
export function resolvePlatformStrategy(
  platform: NodeJS.Platform,
  arch: string
): UpdatePlatformStrategy {
  if (platform === 'win32' && arch === 'x64') {
    return 'win-auto-replace';
  }
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return 'mac-dmg-open';
  }
  return 'unsupported';
}

/** 解析 SHA256SUMS.txt 为 filename -> lowercase hex map */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!content) return map;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = SHA256_LINE_REGEX.exec(line);
    if (!match) continue;

    const hash = match[1].toLowerCase();
    const fileName = match[2].trim().replace(/^\.\//, '');
    if (fileName) {
      map.set(fileName, hash);
    }
  }
  return map;
}

/** 从 Release assets 列表中挑选当前平台/架构对应的安装包及 SHA256SUMS.txt 链接 */
export function selectReleaseAsset(
  rawAssets: readonly GitHubReleaseAssetRaw[],
  version: string,
  platform: NodeJS.Platform,
  arch: string
): UpdateAssetInfo | null {
  const normalizedAssets = rawAssets
    .map((item) => {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const downloadUrl =
        typeof item.browser_download_url === 'string' ? item.browser_download_url.trim() : '';
      const size =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? Math.floor(item.size)
          : 0;
      return { name, downloadUrl, size };
    })
    .filter((item) => item.name.length > 0 && isSafeExternalHttpsUrl(item.downloadUrl));

  const sha256Asset = normalizedAssets.find(
    (item) => item.name.toLowerCase() === UPDATE_SHA256_SUMS_FILENAME.toLowerCase()
  );

  let expectedExactName: string | null = null;
  let fallbackSuffix: string | null = null;

  if (platform === 'win32' && arch === 'x64') {
    expectedExactName = `ashare-volpulse-${version}-win-x64.zip`;
    fallbackSuffix = '-win-x64.zip';
  } else if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    expectedExactName = `ashare-volpulse-${version}-mac-${arch}.dmg`;
    fallbackSuffix = `-mac-${arch}.dmg`;
  } else {
    return null;
  }

  const matched =
    normalizedAssets.find((item) => item.name.toLowerCase() === expectedExactName!.toLowerCase()) ??
    normalizedAssets.find((item) => item.name.toLowerCase().endsWith(fallbackSuffix!.toLowerCase()));

  if (!matched) {
    return null;
  }

  return {
    name: matched.name,
    downloadUrl: matched.downloadUrl,
    size: matched.size,
    sha256: null,
    sha256SumsUrl: sha256Asset?.downloadUrl ?? null,
  };
}

/** 解析 GitHub Release JSON；草稿或预发布版本返回 null */
export function parseGitHubRelease(
  raw: unknown,
  platform: NodeJS.Platform,
  arch: string
): ReleaseUpdateInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as GitHubReleaseRaw;

  if (obj.draft === true || obj.prerelease === true) {
    return null;
  }

  const tagName = typeof obj.tag_name === 'string' ? obj.tag_name.trim() : '';
  const semver = parseSemver(tagName);
  if (!semver || semver.prerelease.length > 0) {
    return null;
  }

  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : tagName;
  const body = typeof obj.body === 'string' ? obj.body : '';
  const publishedAt =
    typeof obj.published_at === 'string' && obj.published_at.trim().length > 0
      ? obj.published_at.trim()
      : null;
  const htmlUrl =
    typeof obj.html_url === 'string' && isSafeExternalHttpsUrl(obj.html_url)
      ? obj.html_url.trim()
      : GITHUB_RELEASES_PAGE_URL;

  const rawAssets = Array.isArray(obj.assets) ? (obj.assets as GitHubReleaseAssetRaw[]) : [];
  const asset = selectReleaseAsset(rawAssets, semver.normalized, platform, arch);

  return {
    version: semver.normalized,
    tagName,
    name,
    body,
    publishedAt,
    htmlUrl,
    asset,
  };
}
