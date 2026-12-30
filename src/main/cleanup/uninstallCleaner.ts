import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  APP_PRODUCT_NAME,
  APP_START_MENU_SHORTCUT_FILENAME,
  APP_USER_MODEL_ID,
  APP_WINDOWS_EXE_NAME,
  DATABASE_FILENAME,
  ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME,
  ENCRYPTED_KEY_FILENAME,
  ENCRYPTED_PLUGIN_SECRETS_FILENAME,
  PLUGIN_DATA_DIR_NAME,
  PLUGINS_DIR_NAME,
} from '../../shared/constants';
import type {
  UninstallCleanupItem,
  UninstallCleanupPreview,
  UninstallCleanupResult,
} from '../../shared/types';

const execFileAsync = promisify(execFile);

const FMTID_APP_USER_MODEL = '9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3';
const PID_APP_USER_MODEL_ID = 5;
const PID_TOAST_ACTIVATOR_CLSID = 26;
const ELECTRON_ACTIVATOR_DEFAULT = 'Electron Notification Activator';
const WIN_CLSID_BASE = 'HKCU\\Software\\Classes\\CLSID';
const WIN_AUMID_KEY = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`;
const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

export interface WindowsShortcutInspection {
  appUserModelId: string | null;
  toastActivatorClsid: string | null;
  mentionsAppExe: boolean;
  ownedByApp: boolean;
}

export interface WindowsToastActivatorEntry {
  /** 形如 {0684FBCC-C600-4C95-9EA7-74CE22ECED4E} */
  clsid: string;
  defaultValue: string | null;
  customActivator: number | null;
  localServer32: string | null;
}

export interface WindowsRunEntry {
  name: string;
  value: string;
}

export interface WindowsRegistryScanResult {
  activators: WindowsToastActivatorEntry[];
  aumidKeyExists: boolean;
  runEntries: WindowsRunEntry[];
}

export interface WindowsRegistryAdapter {
  scanAll(extraClsid?: string | null): Promise<WindowsRegistryScanResult>;
  listRunEntries(): Promise<WindowsRunEntry[]>;
  deleteKey(hkcuPath: string): Promise<void>;
  deleteRunValue(name: string): Promise<void>;
}

export interface DeferredRemoveCommand {
  command: string;
  args: string[];
}

export interface CleanupFsOps {
  existsSync(filePath: string): boolean;
  readFileSync(filePath: string): Buffer;
  unlinkSync(filePath: string): void;
  rmSync?(targetPath: string, options?: { recursive?: boolean; force?: boolean }): void;
}

const DEFAULT_FS_OPS: CleanupFsOps = {
  existsSync: (filePath) => fs.existsSync(filePath),
  readFileSync: (filePath) => fs.readFileSync(filePath),
  unlinkSync: (filePath) => fs.unlinkSync(filePath),
  rmSync: (targetPath, options) => fs.rmSync(targetPath, options),
};

export interface UninstallCleanupContext {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  userDataDir: string;
  execPath: string;
  pid: number;
  appDataDir?: string | null;
  homeDir?: string;
  autoLaunchEnabled?: boolean;
  portableExecutableFile?: string | null;
  registry?: WindowsRegistryAdapter;
  fsOps?: CleanupFsOps;
  disableAutoLaunch?: () => boolean;
  /** 阶段 1（可恢复）：停止后台轮询与通知派发，避免外部清理期间再生快捷方式或写库 */
  beforeExternalCleanup?: () => void | Promise<void>;
  /** 阶段 1 失败回滚：外部清理出错未进入关库阶段时，恢复后台服务 */
  onExternalCleanupAborted?: () => void | Promise<void>;
  /** 阶段 2（不可逆）：外部清理全部成功后调用，关闭数据库连接、注销托盘/老板键并准备退出 */
  beforeDatabaseRemoval?: () => void | Promise<void>;
  spawnDeferred?: (cmd: DeferredRemoveCommand) => void;
}

function formatGuidLittleEndian(buf: Buffer, offset: number): string {
  const g1 = buf.readUInt32LE(offset).toString(16).padStart(8, '0');
  const g2 = buf.readUInt16LE(offset + 4).toString(16).padStart(4, '0');
  const g3 = buf.readUInt16LE(offset + 6).toString(16).padStart(4, '0');
  const g4 = buf.subarray(offset + 8, offset + 10).toString('hex');
  const g5 = buf.subarray(offset + 10, offset + 16).toString('hex');
  return `${g1}-${g2}-${g3}-${g4}-${g5}`.toUpperCase();
}

export function normalizeClsid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^\{|\}$/g, '').toUpperCase();
  if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(trimmed)) {
    return null;
  }
  return `{${trimmed}}`;
}

/**
 * 纯二进制解析 Windows .lnk 快捷方式：
 * - 按 MS-PROPSTORE Integer Name 规范（13 字节头）解析 1SPS 中的 AppUserModel.ID (PID 5) 与 ToastActivatorCLSID (PID 26)
 * - 检查 UTF-16LE（偶/奇偏移）是否包含本应用可执行文件名
 */
export function inspectWindowsShortcutBuffer(buf: Buffer): WindowsShortcutInspection {
  let appUserModelId: string | null = null;
  let toastActivatorClsid: string | null = null;

  const magic = Buffer.from('1SPS', 'ascii');
  let pos = 0;
  while ((pos = buf.indexOf(magic, pos)) !== -1) {
    if (pos >= 4 && pos + 20 <= buf.length) {
      const storageSize = buf.readUInt32LE(pos - 4);
      const storageEnd = Math.min(buf.length, pos - 4 + storageSize);
      const fmtid = formatGuidLittleEndian(buf, pos + 4);

      if (fmtid === FMTID_APP_USER_MODEL && storageSize >= 24) {
        let p = pos + 20;
        // MS-PROPSTORE Integer Name 头长度固定为 13 字节：ValueSize(4) + ID(4) + Reserved(1) + VT(2) + Padding(2)
        while (p + 13 <= storageEnd) {
          const valSize = buf.readUInt32LE(p);
          if (valSize === 0 || valSize < 13 || p + valSize > storageEnd) break;
          const pid = buf.readUInt32LE(p + 4);
          const vt = buf.readUInt16LE(p + 9);
          const raw = buf.subarray(p + 13, p + valSize);

          if (pid === PID_APP_USER_MODEL_ID && vt === 31 && raw.length >= 4) {
            const charCount = raw.readUInt32LE(0);
            const strBytes = Math.min(raw.length - 4, charCount * 2);
            if (strBytes > 0) {
              const decoded = raw
                .subarray(4, 4 + strBytes)
                .toString('utf16le')
                .replace(/\0+$/, '')
                .trim();
              if (decoded) {
                appUserModelId = decoded;
              }
            }
          } else if (pid === PID_TOAST_ACTIVATOR_CLSID && vt === 72 && raw.length >= 16) {
            toastActivatorClsid = normalizeClsid(formatGuidLittleEndian(raw, 0));
          }

          p += valSize;
        }
      }
    }
    pos += 4;
  }

  const exeLower = APP_WINDOWS_EXE_NAME.toLowerCase();
  const utf16Even = buf.toString('utf16le').toLowerCase();
  const utf16Odd = buf.length > 1 ? buf.subarray(1).toString('utf16le').toLowerCase() : '';
  const mentionsAppExe = utf16Even.includes(exeLower) || utf16Odd.includes(exeLower);

  const ownedByAumid =
    typeof appUserModelId === 'string' &&
    appUserModelId.toLowerCase() === APP_USER_MODEL_ID.toLowerCase();

  return {
    appUserModelId,
    toastActivatorClsid,
    mentionsAppExe,
    ownedByApp: ownedByAumid || mentionsAppExe,
  };
}

function extractExePathFromCommand(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    const closeIdx = trimmed.indexOf('"', 1);
    if (closeIdx > 1) {
      return trimmed.slice(1, closeIdx).trim();
    }
  }
  const exeMatch = /^(.+?\.exe)(?:\s|$)/i.exec(trimmed);
  return exeMatch ? exeMatch[1].trim() : trimmed;
}

function normalizeWinPathForCompare(p: string): string {
  return p.trim().replace(/\//g, '\\').toLowerCase();
}

export function isOwnedWindowsExecutable(
  targetCommand: string | null | undefined,
  currentExecPath: string,
  isPackaged: boolean,
  portableExecutableFile?: string | null
): boolean {
  const exePath = extractExePathFromCommand(targetCommand);
  if (!exePath) return false;

  const normalizedTarget = normalizeWinPathForCompare(exePath);
  const baseName = normalizedTarget.split('\\').pop() ?? '';
  if (baseName === APP_WINDOWS_EXE_NAME.toLowerCase()) {
    return true;
  }

  if (portableExecutableFile?.trim()) {
    if (normalizedTarget === normalizeWinPathForCompare(portableExecutableFile)) {
      return true;
    }
  }

  // 开发态下 process.execPath 为通用 electron.exe，绝不可凭 execPath 匹配以防误删其他 Electron 项目
  if (isPackaged && currentExecPath.trim()) {
    if (normalizedTarget === normalizeWinPathForCompare(currentExecPath)) {
      return true;
    }
  }

  return false;
}

/**
 * 严格判定 HKCU\Software\Classes\CLSID\{...} 是否属于本应用的 Electron Notification Activator：
 * - 优先允许与本应用开始菜单 .lnk 内 ToastActivatorCLSID 精确一致且为 Electron 激活器或指向本应用 .exe 的键
 * - 否则必须三重满足：Default === "Electron Notification Activator" && CustomActivator === 1 && LocalServer32 明确指向本应用
 */
export function isOwnedToastActivatorEntry(
  entry: WindowsToastActivatorEntry,
  ctx: {
    shortcutClsid?: string | null;
    execPath: string;
    isPackaged: boolean;
    portableExecutableFile?: string | null;
  }
): boolean {
  const entryClsid = normalizeClsid(entry.clsid);
  if (!entryClsid) return false;

  const normalizedShortcutClsid = normalizeClsid(ctx.shortcutClsid);
  const isElectronActivator = entry.defaultValue?.trim() === ELECTRON_ACTIVATOR_DEFAULT;
  const ownsExe = isOwnedWindowsExecutable(
    entry.localServer32,
    ctx.execPath,
    ctx.isPackaged,
    ctx.portableExecutableFile
  );

  if (normalizedShortcutClsid && entryClsid === normalizedShortcutClsid) {
    return isElectronActivator || ownsExe;
  }

  return isElectronActivator && entry.customActivator === 1 && ownsExe;
}

/**
 * 严格判定 HKCU\...\Run 下的开机自启项是否属于本应用，防止误删用户其他软件自启项。
 */
export function isOwnedWindowsRunEntry(
  entry: WindowsRunEntry,
  ctx: {
    execPath: string;
    isPackaged: boolean;
    portableExecutableFile?: string | null;
  }
): boolean {
  const nameLower = entry.name.trim().toLowerCase();
  const valueLower = entry.value.trim().toLowerCase();
  if (!nameLower && !valueLower) return false;

  const ownedNames = new Set([
    APP_USER_MODEL_ID.toLowerCase(),
    APP_PRODUCT_NAME.toLowerCase(),
    'ashare-volpulse',
    `electron.app.${APP_PRODUCT_NAME.toLowerCase()}`,
    'electron.app.ashare-volpulse',
  ]);
  if (ownedNames.has(nameLower)) {
    return true;
  }

  if (
    isOwnedWindowsExecutable(
      entry.value,
      ctx.execPath,
      ctx.isPackaged,
      ctx.portableExecutableFile
    )
  ) {
    return true;
  }

  // 开发态仅当可执行程序本身为当前 execPath 或 electron.exe 且启动参数指向本项目目录时匹配
  if (!ctx.isPackaged && valueLower.includes('ashare-volpulse')) {
    const exePath = extractExePathFromCommand(entry.value);
    const normalizedExe = normalizeWinPathForCompare(exePath);
    const exeBase = normalizedExe.split('\\').pop() ?? '';
    if (
      exeBase === 'electron.exe' ||
      (ctx.execPath.trim() && normalizedExe === normalizeWinPathForCompare(ctx.execPath))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 安全路径守卫：防止异常配置导致误删根目录、用户主目录、AppData/Application Support、hithink-finance 或程序本体目录。
 */
export function isSafeUserDataDirToDelete(
  userDataDir: string,
  options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    appDataDir?: string | null;
    execPath?: string | null;
  }
): boolean {
  if (!userDataDir || !userDataDir.trim()) return false;
  if (/[\0\r\n]/.test(userDataDir)) return false;

  const platform = options?.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  if (platform === 'win32') {
    if (!/^[a-zA-Z]:\\/.test(userDataDir.trim())) return false;
  } else if (!pathImpl.isAbsolute(userDataDir)) {
    return false;
  }

  const resolved = pathImpl.resolve(userDataDir);
  const parsed = pathImpl.parse(resolved);
  if (resolved === parsed.root) return false;

  const normalize = (p: string) =>
    platform === 'win32' ? pathImpl.resolve(p).toLowerCase() : pathImpl.resolve(p);
  const resolvedNorm = normalize(resolved);

  const homeDir = options?.homeDir ?? os.homedir();
  if (homeDir && resolvedNorm === normalize(homeDir)) return false;
  if (options?.appDataDir && resolvedNorm === normalize(options.appDataDir)) return false;

  // 严禁等于或包含当前可执行程序所在目录（防误删解压目录或源码工作区）
  if (options?.execPath?.trim()) {
    const execDirNorm = normalize(pathImpl.dirname(options.execPath));
    const sep = platform === 'win32' ? '\\' : '/';
    if (
      execDirNorm === resolvedNorm ||
      execDirNorm.startsWith(`${resolvedNorm}${sep}`) ||
      resolvedNorm.startsWith(`${execDirNorm}${sep}`)
    ) {
      return false;
    }
  }

  const baseLower = pathImpl.basename(resolved).toLowerCase();
  if (
    !baseLower ||
    baseLower === 'hithink-finance' ||
    baseLower === 'roaming' ||
    baseLower === 'application support'
  ) {
    return false;
  }

  return (
    baseLower.includes('ashare-volpulse') ||
    baseLower.includes(APP_PRODUCT_NAME.toLowerCase())
  );
}

/**
 * 构造进程退出后延迟清空 userData 目录的跨平台分离命令：
 * - 等待主进程 PID 退出（最多 15 秒）；若超时后进程仍存活则直接退出脚本，绝不强删运行中进程的数据目录
 * - Windows 使用 PowerShell -EncodedCommand（UTF-16LE Base64），零引号/空格/中文转义注入风险
 * - macOS / POSIX 使用 /bin/sh 位置参数传递 PID 与目录路径，零 shell 注入风险
 */
export function buildDeferredRemoveCommand(
  platform: NodeJS.Platform,
  pid: number,
  userDataDir: string
): DeferredRemoveCommand {
  const safePid = Math.max(1, Math.floor(pid));
  const resolvedDir =
    platform === 'win32' ? path.win32.resolve(userDataDir) : path.posix.resolve(userDataDir);

  if (platform === 'win32') {
    const escapedPath = resolvedDir.replace(/'/g, "''");
    const psScript = [
      `$pidToWait = ${safePid}`,
      `$targetDir = '${escapedPath}'`,
      'for ($i = 0; $i -lt 60; $i++) {',
      '  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }',
      '  Start-Sleep -Milliseconds 250',
      '}',
      'if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) { exit 0 }',
      'for ($j = 0; $j -lt 10; $j++) {',
      '  if (-not (Test-Path -LiteralPath $targetDir)) { break }',
      '  Remove-Item -LiteralPath $targetDir -Recurse -Force -ErrorAction SilentlyContinue',
      '  if (-not (Test-Path -LiteralPath $targetDir)) { break }',
      '  Start-Sleep -Milliseconds 300',
      '}',
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    return {
      command: 'powershell.exe',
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

  return {
    command: '/bin/sh',
    args: [
      '-c',
      'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 60 ]; do sleep 0.25; i=$((i+1)); done; if kill -0 "$1" 2>/dev/null; then exit 0; fi; j=0; while [ -e "$2" ] && [ "$j" -lt 10 ]; do rm -rf -- "$2" 2>/dev/null || true; [ ! -e "$2" ] && break; sleep 0.3; j=$((j+1)); done',
      '_',
      String(safePid),
      resolvedDir,
    ],
  };
}

function hkcuToSubKeyPath(hkcuPath: string): string {
  if (!hkcuPath.toUpperCase().startsWith('HKCU\\')) {
    throw new Error(`Refusing non-HKCU registry path: ${hkcuPath}`);
  }
  return hkcuPath.slice(5);
}

async function runPowerShellUtf8Async(script: string): Promise<string> {
  const wrapped = `$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${script}`;
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
  return stdout.trim();
}

function parseJsonArray<T>(raw: string): T[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as T[]) : [parsed as T];
}

/**
 * 基于 .NET Registry API 的异步 Windows 注册表适配器：
 * - 单次 PowerShell 调用完成全部只读扫描，避免阻塞主进程事件循环
 * - 使用 GetValue('') 与显式类型判断，免疫 Get-ItemProperty 性能抖动与跨轮变量污染
 * - 删除 Run 值使用 DeleteValue(name, $false)，在 disableAutoLaunch 已先删除时幂等不报错且无通配符风险
 */
export function createWindowsRegistryAdapter(): WindowsRegistryAdapter {
  return {
    async scanAll(extraClsid?: string | null): Promise<WindowsRegistryScanResult> {
      const normalizedExtra = normalizeClsid(extraClsid) ?? '';
      const escapedExtra = normalizedExtra.replace(/'/g, "''");
      const escapedAumid = hkcuToSubKeyPath(WIN_AUMID_KEY).replace(/'/g, "''");
      const script = `
$hkcu = [Microsoft.Win32.Registry]::CurrentUser
$extra = '${escapedExtra}'
$activators = @()
$clsidRoot = $hkcu.OpenSubKey('Software\\Classes\\CLSID', $false)
if ($null -ne $clsidRoot) {
  try {
    foreach ($subName in $clsidRoot.GetSubKeyNames()) {
      $def = $null
      $ca = $null
      $lsVal = $null
      $subKey = $clsidRoot.OpenSubKey($subName, $false)
      if ($null -eq $subKey) { continue }
      try {
        $rawDef = $subKey.GetValue('')
        if ($rawDef -is [string]) { $def = $rawDef }
        $rawCa = $subKey.GetValue('CustomActivator')
        if ($rawCa -is [int] -or $rawCa -is [long]) { $ca = [int]$rawCa }
        if ($def -eq 'Electron Notification Activator' -or ($extra -ne '' -and $subName.ToUpperInvariant() -eq $extra.ToUpperInvariant())) {
          $lsKey = $subKey.OpenSubKey('LocalServer32', $false)
          if ($null -ne $lsKey) {
            try {
              $rawLs = $lsKey.GetValue('')
              if ($rawLs -is [string]) { $lsVal = $rawLs }
            } finally {
              $lsKey.Close()
            }
          }
          $activators += [pscustomobject]@{
            clsid = [string]$subName
            defaultValue = $def
            customActivator = $ca
            localServer32 = $lsVal
          }
        }
      } finally {
        $subKey.Close()
      }
    }
  } finally {
    $clsidRoot.Close()
  }
}

$aumidExists = $false
$aumidKey = $hkcu.OpenSubKey('${escapedAumid}', $false)
if ($null -ne $aumidKey) {
  $aumidExists = $true
  $aumidKey.Close()
}

$runs = @()
$runKey = $hkcu.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Run', $false)
if ($null -ne $runKey) {
  try {
    foreach ($valName in $runKey.GetValueNames()) {
      $val = $runKey.GetValue($valName)
      $runs += [pscustomobject]@{
        name = [string]$valName
        value = if ($null -ne $val) { [string]$val } else { '' }
      }
    }
  } finally {
    $runKey.Close()
  }
}

[pscustomobject]@{
  activators = $activators
  aumidKeyExists = $aumidExists
  runEntries = $runs
} | ConvertTo-Json -Depth 4 -Compress
`;
      const raw = await runPowerShellUtf8Async(script);
      if (!raw) {
        return { activators: [], aumidKeyExists: false, runEntries: [] };
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const rawActivators = Array.isArray(parsed.activators)
        ? parsed.activators
        : parsed.activators
          ? [parsed.activators]
          : [];
      const rawRuns = Array.isArray(parsed.runEntries)
        ? parsed.runEntries
        : parsed.runEntries
          ? [parsed.runEntries]
          : [];

      return {
        activators: rawActivators
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            clsid: typeof item.clsid === 'string' ? item.clsid : '',
            defaultValue: typeof item.defaultValue === 'string' ? item.defaultValue : null,
            customActivator:
              typeof item.customActivator === 'number' && Number.isFinite(item.customActivator)
                ? item.customActivator
                : null,
            localServer32: typeof item.localServer32 === 'string' ? item.localServer32 : null,
          }))
          .filter((item) => Boolean(item.clsid)),
        aumidKeyExists: Boolean(parsed.aumidKeyExists),
        runEntries: rawRuns
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            name: typeof item.name === 'string' ? item.name : '',
            value: typeof item.value === 'string' ? item.value : '',
          }))
          .filter((item) => Boolean(item.name)),
      };
    },

    async listRunEntries(): Promise<WindowsRunEntry[]> {
      const script = `
$hkcu = [Microsoft.Win32.Registry]::CurrentUser
$runs = @()
$runKey = $hkcu.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Run', $false)
if ($null -ne $runKey) {
  try {
    foreach ($valName in $runKey.GetValueNames()) {
      $val = $runKey.GetValue($valName)
      $runs += [pscustomobject]@{
        name = [string]$valName
        value = if ($null -ne $val) { [string]$val } else { '' }
      }
    }
  } finally {
    $runKey.Close()
  }
}
$runs | ConvertTo-Json -Compress
`;
      const raw = await runPowerShellUtf8Async(script);
      return parseJsonArray<Record<string, unknown>>(raw)
        .filter((item) => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name : '',
          value: typeof item.value === 'string' ? item.value : '',
        }))
        .filter((item) => Boolean(item.name));
    },

    async deleteKey(hkcuPath: string): Promise<void> {
      const subKey = hkcuToSubKeyPath(hkcuPath).replace(/'/g, "''");
      await runPowerShellUtf8Async(
        `[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree('${subKey}', $false)`
      );
    },

    async deleteRunValue(name: string): Promise<void> {
      const escapedName = name.replace(/'/g, "''");
      const script = `
$runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Run', $true)
if ($null -ne $runKey) {
  try {
    $runKey.DeleteValue('${escapedName}', $false)
  } finally {
    $runKey.Close()
  }
}
`;
      await runPowerShellUtf8Async(script);
    },
  };
}

export function resolveWindowsStartMenuShortcutPath(appDataDir?: string | null): string | null {
  const base = appDataDir?.trim() || process.env.APPDATA?.trim() || '';
  if (!base) return null;
  return path.win32.join(
    base,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    APP_START_MENU_SHORTCUT_FILENAME
  );
}

interface ScannedCleanupTargets {
  shortcutPath: string | null;
  shortcutOwned: boolean;
  shortcutClsid: string | null;
  clsidKeys: string[];
  aumidKeyExists: boolean;
  runEntries: WindowsRunEntry[];
  databaseFiles: string[];
  encryptedKeyPath: string;
  encryptedKeyExists: boolean;
  pluginsDirPath: string;
  pluginsDirExists: boolean;
  pluginDataDirPath: string;
  pluginDataDirExists: boolean;
  pluginSecretsPath: string;
  pluginSecretsExists: boolean;
  userDataExists: boolean;
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts);
}

async function scanCleanupTargets(ctx: UninstallCleanupContext): Promise<ScannedCleanupTargets> {
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const dbPath = joinForPlatform(ctx.platform, ctx.userDataDir, DATABASE_FILENAME);
  const candidateDbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const existingDbFiles = candidateDbFiles.filter((file) => fsOps.existsSync(file));
  const encryptedKeyPath = joinForPlatform(ctx.platform, ctx.userDataDir, ENCRYPTED_KEY_FILENAME);
  const customTokenPath = joinForPlatform(
    ctx.platform,
    ctx.userDataDir,
    ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME
  );
  const encryptedKeyExists = fsOps.existsSync(encryptedKeyPath) || fsOps.existsSync(customTokenPath);
  const pluginsDirPath = joinForPlatform(ctx.platform, ctx.userDataDir, PLUGINS_DIR_NAME);
  const pluginsDirExists = fsOps.existsSync(pluginsDirPath);
  const pluginDataDirPath = joinForPlatform(ctx.platform, ctx.userDataDir, PLUGIN_DATA_DIR_NAME);
  const pluginDataDirExists = fsOps.existsSync(pluginDataDirPath);
  const pluginSecretsPath = joinForPlatform(
    ctx.platform,
    ctx.userDataDir,
    ENCRYPTED_PLUGIN_SECRETS_FILENAME
  );
  const pluginSecretsExists = fsOps.existsSync(pluginSecretsPath);
  const userDataExists = fsOps.existsSync(ctx.userDataDir);

  if (ctx.platform !== 'win32') {
    return {
      shortcutPath: null,
      shortcutOwned: false,
      shortcutClsid: null,
      clsidKeys: [],
      aumidKeyExists: false,
      runEntries: [],
      databaseFiles: existingDbFiles,
      encryptedKeyPath,
      encryptedKeyExists,
      pluginsDirPath,
      pluginsDirExists,
      pluginDataDirPath,
      pluginDataDirExists,
      pluginSecretsPath,
      pluginSecretsExists,
      userDataExists,
    };
  }

  const shortcutPath = resolveWindowsStartMenuShortcutPath(ctx.appDataDir);
  let shortcutOwned = false;
  let shortcutClsid: string | null = null;
  if (shortcutPath && fsOps.existsSync(shortcutPath)) {
    const buf = fsOps.readFileSync(shortcutPath);
    const inspected = inspectWindowsShortcutBuffer(buf);
    shortcutOwned = inspected.ownedByApp;
    shortcutClsid = inspected.ownedByApp ? inspected.toastActivatorClsid : null;
  }

  const registry = ctx.registry ?? createWindowsRegistryAdapter();
  const regScan = await registry.scanAll(shortcutClsid);
  const clsidSet = new Set<string>();
  for (const entry of regScan.activators) {
    if (
      isOwnedToastActivatorEntry(entry, {
        shortcutClsid,
        execPath: ctx.execPath,
        isPackaged: ctx.isPackaged,
        portableExecutableFile: ctx.portableExecutableFile,
      })
    ) {
      const normalized = normalizeClsid(entry.clsid);
      if (normalized) {
        clsidSet.add(`${WIN_CLSID_BASE}\\${normalized}`);
      }
    }
  }

  const runEntries = regScan.runEntries.filter((entry) =>
    isOwnedWindowsRunEntry(entry, {
      execPath: ctx.execPath,
      isPackaged: ctx.isPackaged,
      portableExecutableFile: ctx.portableExecutableFile,
    })
  );

  return {
    shortcutPath,
    shortcutOwned,
    shortcutClsid,
    clsidKeys: [...clsidSet],
    aumidKeyExists: regScan.aumidKeyExists,
    runEntries,
    databaseFiles: existingDbFiles,
    encryptedKeyPath,
    encryptedKeyExists,
    pluginsDirPath,
    pluginsDirExists,
    pluginDataDirPath,
    pluginDataDirExists,
    pluginSecretsPath,
    pluginSecretsExists,
    userDataExists,
  };
}

/**
 * 实时异步扫描并生成全量卸载清理清单（只读，供二次确认弹窗展示）。
 */
export async function buildUninstallCleanupPreview(
  ctx: UninstallCleanupContext
): Promise<UninstallCleanupPreview> {
  const scanned = await scanCleanupTargets(ctx);
  const items: UninstallCleanupItem[] = [];

  if (ctx.platform === 'win32') {
    if (scanned.shortcutPath) {
      items.push({
        category: 'shortcut',
        label: 'Windows 开始菜单快捷方式（Electron 通知激活器）',
        target: scanned.shortcutPath,
        exists: scanned.shortcutOwned,
      });
    }

    if (scanned.clsidKeys.length > 0) {
      for (const clsidKey of scanned.clsidKeys) {
        items.push({
          category: 'registry',
          label: 'Windows Toast 通知激活器注册表项',
          target: clsidKey,
          exists: true,
        });
      }
    } else {
      items.push({
        category: 'registry',
        label: 'Windows Toast 通知激活器注册表项',
        target: `${WIN_CLSID_BASE}\\{...}（仅匹配本应用激活器）`,
        exists: false,
      });
    }

    if (scanned.aumidKeyExists) {
      items.push({
        category: 'registry',
        label: 'Windows AppUserModelId 注册表项',
        target: WIN_AUMID_KEY,
        exists: true,
      });
    }

    if (scanned.runEntries.length > 0) {
      for (const runEntry of scanned.runEntries) {
        items.push({
          category: 'autoLaunch',
          label: 'Windows 开机自启注册表项',
          target: `${WIN_RUN_KEY}\\${runEntry.name}`,
          exists: true,
        });
      }
    } else {
      items.push({
        category: 'autoLaunch',
        label: 'Windows 开机自启项',
        target: WIN_RUN_KEY,
        exists: Boolean(ctx.autoLaunchEnabled),
      });
    }
  } else if (ctx.platform === 'darwin') {
    items.push({
      category: 'autoLaunch',
      label: 'macOS 登录自启项（Login Items）',
      target: '系统设置 → 通用 → 登录项',
      exists: Boolean(ctx.autoLaunchEnabled),
    });
  }

  const dbPath = joinForPlatform(ctx.platform, ctx.userDataDir, DATABASE_FILENAME);
  items.push({
    category: 'database',
    label: '本地 SQLite 数据库（含 -wal / -shm）与加密凭据（API Key / 自定义数据源令牌）',
    target: dbPath,
    exists: scanned.databaseFiles.length > 0 || scanned.encryptedKeyExists,
  });

  items.push({
    category: 'userData',
    label: '已安装单文件插件目录（plugins/）',
    target: scanned.pluginsDirPath,
    exists: scanned.pluginsDirExists,
  });

  items.push({
    category: 'userData',
    label: '插件私有数据目录（plugin-data/）',
    target: scanned.pluginDataDirPath,
    exists: scanned.pluginDataDirExists,
  });

  items.push({
    category: 'database',
    label: '插件加密密钥文件（plugin-secrets.enc）',
    target: scanned.pluginSecretsPath,
    exists: scanned.pluginSecretsExists,
  });

  items.push({
    category: 'userData',
    label: '应用本地用户数据目录（退出后自动清空全部缓存与配置）',
    target: ctx.userDataDir,
    exists: scanned.userDataExists,
  });

  const protectedNotes =
    ctx.platform === 'darwin'
      ? [
          '不会删除应用程序本体（退出后请将「A股能量看板.app」移入废纸篓即可完成彻底卸载）。',
          '不会删除独立维护的同花顺全局凭据文件（~/Library/Application Support/hithink-finance/credentials.env）。',
        ]
      : [
          '不会删除程序本体文件夹（退出后直接删除解压后的程序目录即可完成彻底卸载）。',
          '不会删除独立维护的同花顺全局凭据文件（%APPDATA%\\hithink-finance\\credentials.env）。',
        ];

  return {
    platform: ctx.platform,
    isDev: !ctx.isPackaged,
    userDataDir: ctx.userDataDir,
    items,
    protectedNotes,
  };
}

/**
 * 两阶段执行全量卸载清理：
 * 阶段 1（可恢复）：
 *   1) 校验 userDataDir 安全边界；
 *   2) 暂停采集/回放与通知（beforeExternalCleanup，不关库、不毁托盘）；
 *   3) 扫描并清理开机自启、Windows 开始菜单快捷方式、CLSID / AppUserModelId / 残留 Run 注册表项；
 *   4) 若阶段 1 出现任何错误：立即回滚恢复服务并返回 errors，绝不关库、绝不调度延迟删目录！
 * 阶段 2（不可逆）：
 *   5) 仅当阶段 1 零错误时调用 beforeDatabaseRemoval 关闭数据库、注销老板键与托盘；
 *   6) 删除 SQLite 主库（含 -wal/-shm）与 hithink-key.enc；
 *   7) 若删库零错误，调度进程退出后延迟删除 userDataDir（带 PID 存活复检）并返回 willQuit: true。
 */
export async function executeUninstallCleanup(
  ctx: UninstallCleanupContext
): Promise<UninstallCleanupResult> {
  const removedTargets: string[] = [];
  const errors: string[] = [];

  if (
    !isSafeUserDataDirToDelete(ctx.userDataDir, {
      platform: ctx.platform,
      homeDir: ctx.homeDir,
      appDataDir: ctx.appDataDir,
      execPath: ctx.execPath,
    })
  ) {
    return {
      ok: false,
      willQuit: false,
      irreversible: false,
      removedTargets,
      scheduledDeferredUserDataCleanup: false,
      errors: [`用户数据目录未通过安全校验，已中止清理：${ctx.userDataDir}`],
    };
  }

  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;

  // 阶段 1：暂停轮询/通知（防止清理外部痕迹期间又触发 Toast 通知重新建出快捷方式）
  if (ctx.beforeExternalCleanup) {
    try {
      await ctx.beforeExternalCleanup();
    } catch (err: unknown) {
      errors.push(`暂停后台服务失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let scanned: ScannedCleanupTargets | null = null;
  if (errors.length === 0) {
    try {
      scanned = await scanCleanupTargets(ctx);
    } catch (err: unknown) {
      errors.push(`扫描待清理系统痕迹失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 1. 取消开机自启（Windows & macOS）
  if (errors.length === 0 && ctx.disableAutoLaunch) {
    try {
      ctx.disableAutoLaunch();
    } catch (err: unknown) {
      errors.push(`关闭开机自启失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Windows 快捷方式与注册表残留清理
  if (errors.length === 0 && ctx.platform === 'win32' && scanned) {
    if (scanned.shortcutPath && scanned.shortcutOwned && fsOps.existsSync(scanned.shortcutPath)) {
      try {
        fsOps.unlinkSync(scanned.shortcutPath);
        removedTargets.push(scanned.shortcutPath);
      } catch (err: unknown) {
        errors.push(
          `删除开始菜单快捷方式失败 (${scanned.shortcutPath})：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const registry = ctx.registry ?? createWindowsRegistryAdapter();
    for (const clsidKey of scanned.clsidKeys) {
      try {
        await registry.deleteKey(clsidKey);
        removedTargets.push(clsidKey);
      } catch (err: unknown) {
        errors.push(
          `删除通知激活器注册表项失败 (${clsidKey})：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (scanned.aumidKeyExists) {
      try {
        await registry.deleteKey(WIN_AUMID_KEY);
        removedTargets.push(WIN_AUMID_KEY);
      } catch (err: unknown) {
        errors.push(
          `删除 AppUserModelId 注册表项失败 (${WIN_AUMID_KEY})：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // 在 disableAutoLaunch() 执行后再复扫一次 Run 残留项做幂等兜底，避免重复删已清键值
    let remainingRunEntries: WindowsRunEntry[] = [];
    try {
      remainingRunEntries = (await registry.listRunEntries()).filter((entry) =>
        isOwnedWindowsRunEntry(entry, {
          execPath: ctx.execPath,
          isPackaged: ctx.isPackaged,
          portableExecutableFile: ctx.portableExecutableFile,
        })
      );
    } catch (err: unknown) {
      errors.push(
        `复检开机自启注册表残留失败：${err instanceof Error ? err.message : String(err)}`
      );
    }

    for (const runEntry of remainingRunEntries) {
      const label = `${WIN_RUN_KEY}\\${runEntry.name}`;
      try {
        await registry.deleteRunValue(runEntry.name);
        removedTargets.push(label);
      } catch (err: unknown) {
        errors.push(
          `删除开机自启注册表项失败 (${label})：${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // 若阶段 1 发生任何错误，安全回滚恢复服务，绝不关库、绝不调度延迟删目录
  if (errors.length > 0) {
    if (ctx.onExternalCleanupAborted) {
      try {
        await ctx.onExternalCleanupAborted();
      } catch {
        // 忽略回滚恢复中的次级异常，保留主错误列表
      }
    }
    return {
      ok: false,
      willQuit: false,
      irreversible: false,
      removedTargets,
      scheduledDeferredUserDataCleanup: false,
      errors,
    };
  }

  // 阶段 2（不可逆）：关闭 SQLite 连接、注销老板键与托盘，准备删库退出
  if (ctx.beforeDatabaseRemoval) {
    try {
      await ctx.beforeDatabaseRemoval();
    } catch (err: unknown) {
      errors.push(`关闭数据库或停止外壳服务失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const dbPath = joinForPlatform(ctx.platform, ctx.userDataDir, DATABASE_FILENAME);
  const directFiles = [
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    joinForPlatform(ctx.platform, ctx.userDataDir, ENCRYPTED_KEY_FILENAME),
    joinForPlatform(ctx.platform, ctx.userDataDir, ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME),
    joinForPlatform(ctx.platform, ctx.userDataDir, ENCRYPTED_PLUGIN_SECRETS_FILENAME),
  ];
  for (const filePath of directFiles) {
    if (!fsOps.existsSync(filePath)) continue;
    try {
      fsOps.unlinkSync(filePath);
      removedTargets.push(filePath);
    } catch (err: unknown) {
      errors.push(
        `删除本地文件失败 (${filePath})：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const pluginDirs = [
    joinForPlatform(ctx.platform, ctx.userDataDir, PLUGINS_DIR_NAME),
    joinForPlatform(ctx.platform, ctx.userDataDir, PLUGIN_DATA_DIR_NAME),
  ];
  for (const dirPath of pluginDirs) {
    if (!fsOps.existsSync(dirPath)) continue;
    try {
      if (fsOps.rmSync) {
        fsOps.rmSync(dirPath, { recursive: true, force: true });
        removedTargets.push(dirPath);
      }
    } catch (err: unknown) {
      errors.push(
        `删除插件目录失败 (${dirPath})：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // 仅当全部删除均成功时才调度退出后延迟清理 userDataDir（绝不在不退出时后台强删目录）
  let scheduledDeferredUserDataCleanup = false;
  if (errors.length === 0 && fsOps.existsSync(ctx.userDataDir)) {
    const cmd = buildDeferredRemoveCommand(ctx.platform, ctx.pid, ctx.userDataDir);
    try {
      if (ctx.spawnDeferred) {
        ctx.spawnDeferred(cmd);
      } else {
        const child = spawn(cmd.command, cmd.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', () => {});
        child.unref();
      }
      scheduledDeferredUserDataCleanup = true;
      removedTargets.push(ctx.userDataDir);
    } catch (err: unknown) {
      errors.push(
        `调度退出后清理数据目录失败 (${ctx.userDataDir})：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    willQuit: ok,
    irreversible: true,
    removedTargets,
    scheduledDeferredUserDataCleanup,
    errors,
  };
}
