import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_WINDOWS_EXE_NAME } from '../../shared/constants';

const execFileAsync = promisify(execFile);

export interface WindowsInstallEligibilityResult {
  eligible: boolean;
  installDir: string | null;
  exeName: string;
  reason: string | null;
}

export interface WindowsStagingValidationResult {
  valid: boolean;
  payloadDir: string | null;
  reason: string | null;
}

export interface DetachedSpawnCommand {
  command: string;
  args: string[];
}

export interface WindowsSwapCommandOptions {
  pid: number;
  installDir: string;
  stagingPayloadDir: string;
  exeName: string;
  backupDir: string;
  cleanupDir: string;
  errorReportPath: string;
  targetVersion: string;
}

function normalizeWinPathForCompare(p: string): string {
  return path.win32.resolve(p).toLowerCase();
}

/** 优先定位绝对路径的 Windows PowerShell，避免受异常 PATH 影响 */
export function resolveWindowsPowerShellExe(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  if (process.platform === 'win32') {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // 回退到 PATH 查找
    }
  }
  return 'powershell.exe';
}

/**
 * 校验 Windows 安装目录是否安全可覆盖：
 * - 拒绝非 Windows 平台或开发态（防止覆盖 node_modules/electron）
 * - 拒绝盘符根目录、系统目录、桌面/下载等用户共享目录以及与 userDataDir 重叠/包含的目录
 * - 通过临时探针文件验证目录确实具有写权限
 */
export function checkWindowsInstallEligibility(params: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  userDataDir: string;
  homeDir?: string;
  skipWriteProbe?: boolean;
}): WindowsInstallEligibilityResult {
  const exeName = APP_WINDOWS_EXE_NAME;

  if (params.platform !== 'win32') {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '当前平台不支持 Windows 自动覆盖替换。',
    };
  }

  if (!params.isPackaged) {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '当前处于开发模式，禁止覆盖程序目录；可打开已下载安装包目录手动验证。',
    };
  }

  const trimmedExec = params.execPath?.trim();
  if (!trimmedExec || !/^[a-zA-Z]:\\/.test(trimmedExec) || /[\0\r\n]/.test(trimmedExec)) {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '无法识别当前程序可执行文件路径，已中止覆盖。',
    };
  }

  const resolvedExec = path.win32.resolve(trimmedExec);
  const installDir = path.win32.dirname(resolvedExec);
  const parsed = path.win32.parse(installDir);
  if (installDir === parsed.root) {
    return {
      eligible: false,
      installDir,
      exeName,
      reason: '程序位于磁盘根目录，为防误删已禁止自动覆盖，请手动解压替换。',
    };
  }

  const normInstall = normalizeWinPathForCompare(installDir);
  const homeDir = params.homeDir ?? os.homedir();
  const userCommonSubDirs =
    homeDir && homeDir.trim()
      ? ['Desktop', 'Downloads', 'Documents', 'Pictures', 'Videos', 'Music'].map((sub) =>
          path.win32.join(homeDir, sub)
        )
      : [];
  const forbiddenDirs = [
    homeDir,
    ...userCommonSubDirs,
    params.userDataDir,
    process.env.WINDIR,
    process.env.SYSTEMROOT,
    'C:\\Users',
    'C:\\Windows',
    'C:\\Windows\\System32',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]
    .filter((d): d is string => Boolean(d && d.trim()))
    .map((d) => normalizeWinPathForCompare(d));

  if (forbiddenDirs.includes(normInstall)) {
    return {
      eligible: false,
      installDir,
      exeName,
      reason:
        '当前程序位于桌面/下载/系统等共享目录，为避免影响同目录其他文件已禁止自动覆盖，请打开下载目录后手动解压替换。',
    };
  }

  // 严禁安装目录与 userDataDir 存在包含关系，防止替换过程误删本地 SQLite / 加密凭据
  if (params.userDataDir?.trim() && /^[a-zA-Z]:\\/.test(params.userDataDir.trim())) {
    const normUserData = normalizeWinPathForCompare(params.userDataDir);
    if (
      normInstall === normUserData ||
      normInstall.startsWith(`${normUserData}\\`) ||
      normUserData.startsWith(`${normInstall}\\`)
    ) {
      return {
        eligible: false,
        installDir,
        exeName,
        reason: '程序目录与用户数据目录存在重叠，为保护本地数据已禁止自动覆盖。',
      };
    }
  }

  const resolvedExeBase = path.win32.basename(resolvedExec);
  const effectiveExeName = resolvedExeBase.toLowerCase().endsWith('.exe')
    ? resolvedExeBase
    : APP_WINDOWS_EXE_NAME;

  if (!params.skipWriteProbe) {
    const probePath = path.join(installDir, `.ashare-volpulse-write-probe-${process.pid}.tmp`);
    try {
      fs.writeFileSync(probePath, 'ok', 'utf8');
      fs.unlinkSync(probePath);
    } catch {
      return {
        eligible: false,
        installDir,
        exeName: effectiveExeName,
        reason:
          '当前程序目录没有写入权限（例如位于 Program Files 受保护目录），请打开下载目录后手动解压覆盖。',
      };
    }
  }

  return {
    eligible: true,
    installDir,
    exeName: effectiveExeName,
    reason: null,
  };
}

/**
 * 校验 Windows ZIP 解压后的暂存目录是否包含完整核心文件（A股能量看板.exe 与 resources/app.asar）。
 * 兼容平铺目录结构或单层包裹子目录结构。
 */
export function validateWindowsStagingDir(
  stagingDir: string,
  exeName = APP_WINDOWS_EXE_NAME
): WindowsStagingValidationResult {
  const checkPayload = (candidateDir: string): boolean => {
    const exePath = path.join(candidateDir, exeName);
    const asarPath = path.join(candidateDir, 'resources', 'app.asar');
    try {
      return (
        fs.existsSync(exePath) &&
        fs.statSync(exePath).isFile() &&
        fs.statSync(exePath).size > 0 &&
        fs.existsSync(asarPath) &&
        fs.statSync(asarPath).isFile() &&
        fs.statSync(asarPath).size > 0
      );
    } catch {
      return false;
    }
  };

  if (checkPayload(stagingDir)) {
    return { valid: true, payloadDir: stagingDir, reason: null };
  }

  try {
    const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
    const subDirs = entries.filter((entry) => entry.isDirectory());
    if (subDirs.length === 1 && entries.length === 1) {
      const nestedDir = path.join(stagingDir, subDirs[0].name);
      if (checkPayload(nestedDir)) {
        return { valid: true, payloadDir: nestedDir, reason: null };
      }
    }
  } catch {
    // 忽略目录读取错误，统一返回无效原因
  }

  return {
    valid: false,
    payloadDir: null,
    reason: `解压后的安装包缺少核心程序文件（${exeName} 或 resources/app.asar），已中止更新。`,
  };
}

function escapePsSingleQuote(raw: string): string {
  return raw.replace(/'/g, "''");
}

/**
 * 使用 Windows 内置 .NET System.IO.Compression.ZipFile 解压 ZIP 到暂存目录（零原生 C++ 依赖）。
 */
export async function extractWindowsZipToStaging(
  zipPath: string,
  stagingDir: string
): Promise<void> {
  if (fs.existsSync(stagingDir)) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  fs.mkdirSync(stagingDir, { recursive: true });

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$zipPath = '${escapePsSingleQuote(path.win32.resolve(zipPath))}'`,
    `$destDir = '${escapePsSingleQuote(path.win32.resolve(stagingDir))}'`,
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $destDir)',
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  await execFileAsync(
    resolveWindowsPowerShellExe(),
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
}

/**
 * 构造脱离主进程执行的 PowerShell 原子替换 + 逐文件容错回滚 + 自动重启脚本源码。
 * 所有路径均通过单引号安全转义并按 UTF-16LE Base64 传入 -EncodedCommand，免疫空格/中文/引号注入。
 */
export function buildWindowsSwapScript(options: WindowsSwapCommandOptions): string {
  const safePid = Math.max(1, Math.floor(options.pid));
  const installDir = escapePsSingleQuote(path.win32.resolve(options.installDir));
  const stagingDir = escapePsSingleQuote(path.win32.resolve(options.stagingPayloadDir));
  const backupDir = escapePsSingleQuote(path.win32.resolve(options.backupDir));
  const cleanupDir = escapePsSingleQuote(path.win32.resolve(options.cleanupDir));
  const errorReportPath = escapePsSingleQuote(path.win32.resolve(options.errorReportPath));
  const exeName = escapePsSingleQuote(path.win32.basename(options.exeName));
  const targetVersion = escapePsSingleQuote(options.targetVersion);

  return [
    "$ErrorActionPreference = 'Stop'",
    `$pidToWait = ${safePid}`,
    `$installDir = '${installDir}'`,
    `$stagingDir = '${stagingDir}'`,
    `$backupDir = '${backupDir}'`,
    `$cleanupDir = '${cleanupDir}'`,
    `$errorReportPath = '${errorReportPath}'`,
    `$exeName = '${exeName}'`,
    `$targetVersion = '${targetVersion}'`,
    '$exePath = Join-Path $installDir $exeName',
    '$asarPath = Join-Path $installDir "resources\\app.asar"',
    '',
    'function Write-UpdateError([string]$msg) {',
    '  try {',
    '    $errDir = Split-Path -Parent $errorReportPath',
    '    if ($errDir -and -not (Test-Path -LiteralPath $errDir)) {',
    '      New-Item -ItemType Directory -Path $errDir -Force | Out-Null',
    '    }',
    '    $payload = @{',
    '      version = $targetVersion',
    '      message = $msg',
    '      timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    } | ConvertTo-Json -Compress',
    '    [System.IO.File]::WriteAllText($errorReportPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '',
    'function Restore-FromBackup([string]$srcRoot, [string]$dstRoot) {',
    '  if (-not (Test-Path -LiteralPath $srcRoot)) { return }',
    '  if (-not (Test-Path -LiteralPath $dstRoot)) {',
    '    try { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null } catch {}',
    '  }',
    '  Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue | ForEach-Object {',
    '    $targetPath = Join-Path $dstRoot $_.Name',
    '    if ($_.PSIsContainer) {',
    '      Restore-FromBackup $_.FullName $targetPath',
    '    } else {',
    '      try {',
    '        Copy-Item -LiteralPath $_.FullName -Destination $targetPath -Force',
    '      } catch {}',
    '    }',
    '  }',
    '}',
    '',
    '# 1. 等待主进程退出并释放所有子进程对安装目录的文件锁（最多 30 秒）',
    '$resolvedInstallDir = try { (Get-Item -LiteralPath $installDir -ErrorAction Stop).FullName } catch { $installDir }',
    '$normPrefix = ($resolvedInstallDir.TrimEnd("\\") + "\\").ToLowerInvariant()',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  $mainAlive = $null -ne (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)',
    '  $childAlive = $false',
    '  if (-not $mainAlive) {',
    '    try {',
    '      $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normPrefix)',
    '      }',
    '      if ($procs) { $childAlive = $true }',
    '    } catch {}',
    '  }',
    '  if (-not $mainAlive -and -not $childAlive) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) {',
    '  Write-UpdateError "等待旧版本进程退出超时，已放弃覆盖替换。"',
    '  exit 1',
    '}',
    '',
    '# 2. 再次确认暂存新版本目录完整',
    'if (-not (Test-Path -LiteralPath (Join-Path $stagingDir $exeName)) -or -not (Test-Path -LiteralPath (Join-Path $stagingDir "resources\\app.asar"))) {',
    '  Write-UpdateError "新版本暂存文件缺失，已中止更新。"',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 3. 备份当前安装目录（备份失败时不触碰原目录）',
    'try {',
    '  if (Test-Path -LiteralPath $backupDir) {',
    '    Remove-Item -LiteralPath $backupDir -Recurse -Force',
    '  }',
    '  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null',
    '  Get-ChildItem -LiteralPath $installDir -Force | ForEach-Object {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $backupDir -Recurse -Force',
    '  }',
    '} catch {',
    '  Write-UpdateError ("备份当前版本失败，未改动原程序：" + $_.Exception.Message)',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 4. 清空旧程序文件并拷入新版本，异常时逐文件容错回滚（单个锁定文件不阻断其余文件恢复）',
    'try {',
    '  $cleared = $false',
    '  $lastClearErr = $null',
    '  for ($attempt = 0; $attempt -lt 12; $attempt++) {',
    '    try {',
    '      Get-ChildItem -LiteralPath $installDir -Force | ForEach-Object {',
    '        Remove-Item -LiteralPath $_.FullName -Recurse -Force',
    '      }',
    '      $cleared = $true',
    '      break',
    '    } catch {',
    '      $lastClearErr = $_',
    '      Start-Sleep -Milliseconds 400',
    '    }',
    '  }',
    '  if (-not $cleared) {',
    '    throw $lastClearErr',
    '  }',
    '',
    '  Get-ChildItem -LiteralPath $stagingDir -Force | ForEach-Object {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $installDir -Recurse -Force',
    '  }',
    '',
    '  if (-not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $asarPath)) {',
    '    throw "替换后缺少主程序或 app.asar 文件"',
    '  }',
    '} catch {',
    '  $errMsg = $_.Exception.Message',
    '  Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {',
    '    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '  Restore-FromBackup $backupDir $installDir',
    '  Write-UpdateError ("替换新版本失败并已回滚旧版本：" + $errMsg)',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 5. 替换成功：清理历史错误、备份与更新缓存，并重启新版本',
    'if (Test-Path -LiteralPath $errorReportPath) { Remove-Item -LiteralPath $errorReportPath -Force -ErrorAction SilentlyContinue }',
    'if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    'if (Test-Path -LiteralPath $cleanupDir) { Remove-Item -LiteralPath $cleanupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    'Start-Process -FilePath $exePath -WorkingDirectory $installDir',
  ].join('\n');
}

export function buildWindowsSwapCommand(options: WindowsSwapCommandOptions): DetachedSpawnCommand {
  const script = buildWindowsSwapScript(options);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return {
    command: resolveWindowsPowerShellExe(),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ],
  };
}
