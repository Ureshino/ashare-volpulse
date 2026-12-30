import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CN_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 检查 node_modules/electron 下的二进制与 path.txt / dist/version 是否完整就绪。
 */
export function isElectronBinaryReady(electronDir, env = process.env) {
  const pkgPath = join(electronDir, 'package.json');
  if (!existsSync(pkgPath)) {
    return { ready: false, reason: 'MISSING_ELECTRON_PACKAGE' };
  }

  let expectedVersion = '';
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    expectedVersion = String(pkg.version ?? '').trim();
  } catch {
    return { ready: false, reason: 'INVALID_ELECTRON_PACKAGE' };
  }

  const pathTxtPath = join(electronDir, 'path.txt');
  const distVersionPath = join(electronDir, 'dist', 'version');
  if (!existsSync(pathTxtPath) || !existsSync(distVersionPath)) {
    return { ready: false, reason: 'MISSING_BINARY_METADATA' };
  }

  let relativeBinary = '';
  let installedVersion = '';
  try {
    relativeBinary = readFileSync(pathTxtPath, 'utf8').trim();
    installedVersion = readFileSync(distVersionPath, 'utf8').trim().replace(/^v/, '');
  } catch {
    return { ready: false, reason: 'UNREADABLE_BINARY_METADATA' };
  }

  if (!relativeBinary || (expectedVersion && installedVersion !== expectedVersion)) {
    return { ready: false, reason: 'VERSION_MISMATCH' };
  }

  const binaryPath = env.ELECTRON_OVERRIDE_DIST_PATH
    ? env.ELECTRON_OVERRIDE_DIST_PATH
    : join(electronDir, 'dist', relativeBinary);

  if (!existsSync(binaryPath)) {
    return { ready: false, reason: 'MISSING_BINARY_FILE' };
  }

  return { ready: true, reason: null, binaryPath, version: expectedVersion };
}

/**
 * 决策自动补全 Electron 二进制时的镜像尝试顺序：
 * - 用户已显式配置 ELECTRON_MIRROR 或 npm_config_electron_mirror：严格尊重用户配置，不覆盖
 * - CI 环境（CI=true / GITHUB_ACTIONS=true）：直接走 GitHub 官方源
 * - 本地开发环境：优先国内镜像（npmmirror），失败时自动回退 GitHub 官方源
 */
export function resolveElectronInstallMirrors(env = process.env) {
  const explicitMirror =
    env.ELECTRON_MIRROR?.trim() ||
    env.npm_config_electron_mirror?.trim() ||
    env.NPM_CONFIG_ELECTRON_MIRROR?.trim();
  if (explicitMirror) {
    return [{ label: `自定义镜像 (${explicitMirror})`, mirror: explicitMirror }];
  }

  const isCi = env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
  if (isCi) {
    return [{ label: 'GitHub 官方源 (CI)', mirror: null }];
  }

  return [
    { label: `国内镜像 (${DEFAULT_CN_ELECTRON_MIRROR})`, mirror: DEFAULT_CN_ELECTRON_MIRROR },
    { label: 'GitHub 官方源（回退）', mirror: null },
  ];
}

export function ensureElectronBinary(options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR;
  const env = options.env ?? process.env;
  const electronDir = join(rootDir, 'node_modules', 'electron');

  const initial = isElectronBinaryReady(electronDir, env);
  if (initial.ready) {
    return { ok: true, repaired: false, binaryPath: initial.binaryPath };
  }

  if (initial.reason === 'MISSING_ELECTRON_PACKAGE') {
    console.error('[ensure-electron] 未找到 node_modules/electron，请先执行 npm install。');
    return { ok: false, repaired: false, reason: initial.reason };
  }

  const installScript = join(electronDir, 'install.js');
  if (!existsSync(installScript)) {
    console.error('[ensure-electron] 缺少 node_modules/electron/install.js，请重新执行 npm install。');
    return { ok: false, repaired: false, reason: 'MISSING_INSTALL_SCRIPT' };
  }

  console.log(
    `[ensure-electron] 检测到 Electron 二进制未就绪（${initial.reason}），正在自动补全安装以避免 "Error: Electron uninstall"...`
  );

  const attempts = resolveElectronInstallMirrors(env);
  const runInstaller =
    options.runInstaller ??
    ((attemptEnv) =>
      spawnSync(process.execPath, [installScript], {
        cwd: rootDir,
        stdio: 'inherit',
        env: attemptEnv,
      }));

  for (const attempt of attempts) {
    console.log(`[ensure-electron] 尝试从 ${attempt.label} 下载 Electron 二进制...`);
    const nextEnv = { ...env };
    if (attempt.mirror) {
      nextEnv.ELECTRON_MIRROR = attempt.mirror;
    } else {
      delete nextEnv.ELECTRON_MIRROR;
      delete nextEnv.npm_config_electron_mirror;
      delete nextEnv.NPM_CONFIG_ELECTRON_MIRROR;
    }

    const res = runInstaller(nextEnv);
    if (!res.error && res.status === 0) {
      const verified = isElectronBinaryReady(electronDir, env);
      if (verified.ready) {
        console.log(`[ensure-electron] Electron 二进制已就绪：${verified.binaryPath}`);
        return { ok: true, repaired: true, binaryPath: verified.binaryPath };
      }
    }
  }

  console.error(
    [
      '[ensure-electron] 自动补全 Electron 二进制失败。请检查网络连接后手动执行：',
      `  PowerShell: $env:ELECTRON_MIRROR='${DEFAULT_CN_ELECTRON_MIRROR}'; node node_modules/electron/install.js`,
      `  macOS/Linux: ELECTRON_MIRROR=${DEFAULT_CN_ELECTRON_MIRROR} node node_modules/electron/install.js`,
      '  （若本机 npm 配置了 ignore-scripts=true，可改用 npm run ensure:electron 或关闭该配置后重装）',
    ].join('\n')
  );
  return { ok: false, repaired: false, reason: 'INSTALL_FAILED' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = ensureElectronBinary();
  if (!result.ok) {
    process.exit(1);
  }
}
