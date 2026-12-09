import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SEMVER_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

// 国内直连 GitHub Releases 常超时（connect ETIMEDOUT），electron-builder 下载 Electron 二进制时会卡住；
// @electron/get 支持用 ELECTRON_MIRROR 覆盖下载源。只在用户未显式配置时兜底注入，CI 仍可自行覆盖。
const DEFAULT_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';

function parseSemverTag(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  return match ? match[1] : null;
}

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8'));
  return parseSemverTag(pkg.version) ?? '0.1.0';
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * 打包版本号解析。优先级：
 *   1) 环境变量 APP_VERSION（显式覆盖，最高优先级）
 *   2) CI 的 GITHUB_REF_NAME（tag 触发时 tag 即权威，release.yml 会先 npm version 同步）
 *   3) package.json 的 version（本地开发打包的唯一权威来源）
 *
 * 注意：这里刻意**不**再读取本地 git tag。历史上曾把 `git describe --tags` 放在
 * package.json 之前，导致本地打了新版本号却没打 tag 时，产物名仍停留在旧 tag 上
 * （例如 package.json=0.1.8、最近 tag=v0.1.7 → 产物名变成 0.1.7）。
 * git tag 现在只用于 resolveVersionDrift() 的一致性提示，不参与决策。
 */
export function resolvePackageVersion() {
  const envAppVersion = parseSemverTag(process.env.APP_VERSION);
  if (envAppVersion) {
    return { version: envAppVersion, source: `env APP_VERSION=${process.env.APP_VERSION}` };
  }

  const githubRefName = process.env.GITHUB_REF_NAME;
  const ciTagVersion = parseSemverTag(githubRefName);
  if (ciTagVersion) {
    return { version: ciTagVersion, source: `CI tag ${githubRefName}` };
  }

  const pkgVersion = readPackageVersion();
  return { version: pkgVersion, source: 'package.json' };
}

/**
 * 纯函数：判断包版本与最近 tag 是否漂移。便于单测，不触碰 git。
 */
export function describeVersionDrift(version, reachableTag) {
  const tagVersion = parseSemverTag(reachableTag);
  if (!tagVersion || tagVersion === version) {
    return null;
  }
  return { tag: reachableTag, tagVersion, version };
}

/**
 * 比较 package.json 版本与当前提交可达的最新 v* tag，仅在两者不一致时返回漂移信息，
 * 供打包日志提示「改了版本号但没打 tag」或「tag 落后于 package.json」。不参与版本决策。
 */
export function resolveVersionDrift(version) {
  const reachableTag = runGit(['describe', '--tags', '--abbrev=0', '--match', 'v*']);
  return describeVersionDrift(version, reachableTag);
}

/**
 * 按 @electron/get 的 mirrorVar 优先级解析 Electron 下载源，避免我们注入的兜底值
 * 覆盖用户在 .npmrc / 环境变量里的配置，也避免日志谎报实际使用的源。
 * 优先级（与 node_modules/@electron/get/dist/artifact-utils.js 的 mirrorVar 一致）：
 *   npm_config_electron_mirror > NPM_CONFIG_ELECTRON_MIRROR >
 *   npm_package_config_electron_mirror > ELECTRON_MIRROR > 内置兜底
 */
export function resolveElectronMirror() {
  const candidates = [
    ['npm_config_electron_mirror', process.env.npm_config_electron_mirror],
    ['NPM_CONFIG_ELECTRON_MIRROR', process.env.NPM_CONFIG_ELECTRON_MIRROR],
    ['npm_package_config_electron_mirror', process.env.npm_package_config_electron_mirror],
    ['ELECTRON_MIRROR', process.env.ELECTRON_MIRROR],
  ];
  for (const [name, value] of candidates) {
    const trimmed = value?.trim();
    if (trimmed) {
      return { mirror: trimmed, source: `env ${name}` };
    }
  }
  return { mirror: DEFAULT_ELECTRON_MIRROR, source: '默认兜底' };
}

/**
 * electron-builder 的缓存根目录，与 app-builder-lib/out/util/electronGet.js 的 getCacheDirectory 保持一致。
 */
function resolveBuilderCacheRoot() {
  const appName = 'electron-builder';
  // 与 app-builder-lib getCacheDirectory 一致：只有绝对路径的环境变量才生效
  const override = process.env.ELECTRON_BUILDER_CACHE?.trim();
  if (override && parse(override).root) {
    return override;
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', appName);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const username = process.env.USERNAME?.trim().toLowerCase();
    // 以 SYSTEM 身份运行时不用 LOCALAPPDATA（与 electron-builder 上游行为一致）
    const isSystemUser =
      localAppData?.toLowerCase().includes('\\windows\\system32\\') || username === 'system';
    if (!localAppData || isSystemUser) {
      return join(tmpdir(), `${appName}-cache`);
    }
    return join(localAppData, appName, 'Cache');
  }
  const xdgCache = process.env.XDG_CACHE_HOME?.trim();
  return xdgCache && parse(xdgCache).root
    ? join(xdgCache, appName)
    : join(homedir(), '.cache', appName);
}

/**
 * 是否已有另一个 electron-builder 进程在跑。有则绝不能碰锁目录，否则会抢走活进程的锁。
 */
function findLiveBuilderProcesses() {
  if (process.platform === 'win32') {
    // tasklist 读不到命令行，用 CIM 过滤出命令行含 electron-builder 的 node 进程
    try {
      const script =
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
        "Where-Object { $_.CommandLine -match 'electron-builder' -and $_.ProcessId -ne $PID } | " +
        'ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('pgrep', ['-fl', 'electron-builder[/]cli\\.js'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    // pgrep 无匹配时退出码 1，视为没有活进程
    return [];
  }
}

function rmQuietly(target) {
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function isDirectoryEmpty(dirPath) {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

/**
 * 清理上一次构建被打断留下的残留：
 * 1) 临时目录里的 proper-lockfile 锁目录（`xxx.lock` 是真实目录，孤儿锁会让下次构建报 ELOCKED）
 * 2) electron-builder 缓存里没有 .state 的半成品解压目录，及其 .lock / .tmp 兄弟节点
 * 只在确认没有存活构建进程时才动手。
 */
export function cleanBuildResidue({ dryRun = false } = {}) {
  const removed = [];
  const live = findLiveBuilderProcesses();
  if (live.length > 0) {
    console.warn('[package-app] 检测到另一个打包进程仍在运行，跳过残留清理（避免抢走它的锁）：');
    for (const item of live.slice(0, 5)) {
      console.warn(`  - ${item}`);
    }
    console.warn('[package-app] 若确认该进程已卡死，先结束它，再重新执行打包。');
    return { removed, skipped: true };
  }

  const tmpDir = tmpdir();
  // proper-lockfile 的锁是加锁路径再追加 `.lock` 得到的**目录**：
  //   eb-dl-<hash>.lock        → eb-dl-<hash>.lock.lock
  //   .electron-builder-toolset.lock → .electron-builder-toolset.lock.lock
  // 只删这些目录；`.lock` 基文件本身是正常产物（每次构建都会重建），删了没有意义。
  const lockCandidates = [
    /^eb-dl-[0-9a-f]+\.lock\.lock$/,
    /^\.electron-builder-toolset\.lock\.lock$/,
  ];
  for (const entry of safeReaddir(tmpDir)) {
    if (!lockCandidates.some((pattern) => pattern.test(entry))) {
      continue;
    }
    const fullPath = join(tmpDir, entry);
    if (dryRun) {
      removed.push(fullPath);
      continue;
    }
    if (rmQuietly(fullPath)) {
      removed.push(fullPath);
    }
  }

  const cacheRoot = resolveBuilderCacheRoot();
  for (const releaseName of safeReaddir(cacheRoot)) {
    const releaseDir = join(cacheRoot, releaseName);
    for (const entry of safeReaddir(releaseDir)) {
      const fullPath = join(releaseDir, entry);
      // 游离的锁目录 / 半成品临时解压目录，一律清理
      if (/\.(lock|tmp)$/.test(entry) || /\.lock\.lock$/.test(entry)) {
        if (dryRun || rmQuietly(fullPath)) {
          removed.push(fullPath);
        }
        continue;
      }
      // 解压目录存在但没有 .state，且内容为空 → 上次解压被打断
      if (!existsSync(`${fullPath}.state`) && isDirectoryEmpty(fullPath)) {
        if (dryRun || rmQuietly(fullPath)) {
          removed.push(fullPath);
        }
      }
    }
  }

  if (removed.length > 0) {
    const action = dryRun ? '待清理' : '已清理';
    console.log(`[package-app] ${action}构建残留 ${removed.length} 项：`);
    for (const item of removed.slice(0, 10)) {
      console.log(`  - ${item}`);
    }
    if (removed.length > 10) {
      console.log(`  ... 另有 ${removed.length - 10} 项`);
    }
  }

  return { removed, skipped: false };
}

function safeReaddir(dirPath) {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function runNodeScript(scriptRelativePath, args, extraEnv = {}) {
  const scriptPath = resolve(ROOT_DIR, scriptRelativePath);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function main() {
  const rawArgs = process.argv.slice(2);
  let targetPlatform = 'win';
  let skipBuild = false;
  let skipClean = false;
  let cleanOnly = false;
  const passthroughArgs = [];

  for (const arg of rawArgs) {
    if (arg === '--win' || arg === '--platform=win') {
      targetPlatform = 'win';
    } else if (arg === '--mac' || arg === '--platform=mac') {
      targetPlatform = 'mac';
    } else if (arg === '--skip-build') {
      skipBuild = true;
    } else if (arg === '--no-clean') {
      skipClean = true;
    } else if (arg === '--clean-only') {
      cleanOnly = true;
    } else {
      passthroughArgs.push(arg);
    }
  }

  if (cleanOnly) {
    cleanBuildResidue();
    return;
  }

  if (!skipClean) {
    cleanBuildResidue();
  }

  const { version, source } = resolvePackageVersion();
  console.log(`[package-app] 目标平台: ${targetPlatform} | 版本号: ${version} (来源: ${source})`);

  const drift = resolveVersionDrift(version);
  if (drift) {
    console.warn(
      `[package-app] 警告: package.json 版本 ${drift.version} 与最近 tag ${drift.tag} ` +
        `(${drift.tagVersion}) 不一致，产物将使用 ${drift.version}；发版前记得打 tag v${drift.version}`,
    );
  }

  if (!skipBuild) {
    runNodeScript('node_modules/electron-vite/bin/electron-vite.js', ['build']);
  }

  const builderArgs =
    targetPlatform === 'mac'
      ? ['--mac', 'dmg', '--arm64', '--x64', '--publish', 'never']
      : ['--win', 'zip', '--x64', '--publish', 'never'];

  builderArgs.push(`-c.extraMetadata.version=${version}`, ...passthroughArgs);
  // Windows zip 使用标准 7za -mx=9 压缩，避免 compression=maximum 触发 -mfb=258 -mpass=15 导致 10+ 分钟卡死
  const builderEnv =
    targetPlatform === 'win' && !process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
      ? { ELECTRON_BUILDER_COMPRESSION_LEVEL: '9' }
      : {};
  const electronMirror = resolveElectronMirror();
  console.log(`[package-app] Electron 下载源: ${electronMirror.mirror} (${electronMirror.source})`);
  runNodeScript('node_modules/electron-builder/cli.js', builderArgs, {
    ...builderEnv,
    ELECTRON_MIRROR: electronMirror.mirror,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
