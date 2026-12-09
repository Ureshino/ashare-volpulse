/**
 * `package-app.mjs` 的类型声明。脚本本身是 ESM JS（打包时直接 `node scripts/package-app.mjs`），
 * 这里只声明被单测引用的导出，避免为了测试而给整个构建脚本加 allowJs。
 */
export interface ResolvedVersion {
  version: string;
  source: string;
}

export interface VersionDrift {
  tag: string;
  tagVersion: string;
  version: string;
}

export function resolvePackageVersion(): ResolvedVersion;

export function describeVersionDrift(version: string, reachableTag: string): VersionDrift | null;

export function resolveVersionDrift(version: string): VersionDrift | null;

export function resolveElectronMirror(): { mirror: string; source: string };
