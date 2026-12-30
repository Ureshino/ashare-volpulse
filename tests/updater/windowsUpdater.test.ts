import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWindowsSwapCommand,
  buildWindowsSwapScript,
  checkWindowsInstallEligibility,
  resolveWindowsPowerShellExe,
  validateWindowsStagingDir,
} from '../../src/main/updater/windowsUpdater';

const execFileAsync = promisify(execFile);

describe('windowsUpdater safety guards, staging validation and swap script', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-win-updater-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('blocks dev mode, non-win32, root, desktop/downloads and userData overlap directories', () => {
    const userDataDir = 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse';
    const homeDir = 'C:\\Users\\alice';

    expect(
      checkWindowsInstallEligibility({
        platform: 'darwin',
        isPackaged: true,
        execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
        userDataDir,
        skipWriteProbe: true,
      }).eligible
    ).toBe(false);

    expect(
      checkWindowsInstallEligibility({
        platform: 'win32',
        isPackaged: false,
        execPath: 'D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe',
        userDataDir,
        homeDir,
        skipWriteProbe: true,
      }).eligible
    ).toBe(false);

    for (const unsafeExec of [
      'C:\\A股能量看板.exe',
      'C:\\Users\\alice\\Desktop\\A股能量看板.exe',
      'C:\\Users\\alice\\Downloads\\A股能量看板.exe',
      'C:\\Program Files\\A股能量看板.exe',
      `${userDataDir}\\A股能量看板.exe`,
      `${userDataDir}\\sub\\A股能量看板.exe`,
    ]) {
      const res = checkWindowsInstallEligibility({
        platform: 'win32',
        isPackaged: true,
        execPath: unsafeExec,
        userDataDir,
        homeDir,
        skipWriteProbe: true,
      });
      expect(res.eligible, `expected ineligible for ${unsafeExec}`).toBe(false);
    }

    const safeDir = createTempDir();
    const safeExec = path.join(safeDir, 'A股能量看板.exe');
    const safeRes = checkWindowsInstallEligibility({
      platform: 'win32',
      isPackaged: true,
      execPath: safeExec,
      userDataDir,
      homeDir,
      skipWriteProbe: false,
    });
    if (process.platform === 'win32') {
      expect(safeRes.eligible).toBe(true);
      expect(safeRes.installDir).toBe(path.win32.resolve(safeDir));
    }
  });

  it('validates both flat and single-nested staging directories and rejects incomplete packages', () => {
    const flatDir = createTempDir();
    fs.writeFileSync(path.join(flatDir, 'A股能量看板.exe'), 'exe-binary');
    fs.mkdirSync(path.join(flatDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(flatDir, 'resources', 'app.asar'), 'asar-archive');

    const flatRes = validateWindowsStagingDir(flatDir);
    expect(flatRes.valid).toBe(true);
    expect(flatRes.payloadDir).toBe(flatDir);

    const nestedRoot = createTempDir();
    const nestedInner = path.join(nestedRoot, 'ashare-volpulse-0.1.9');
    fs.mkdirSync(path.join(nestedInner, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(nestedInner, 'A股能量看板.exe'), 'exe-binary');
    fs.writeFileSync(path.join(nestedInner, 'resources', 'app.asar'), 'asar-archive');

    const nestedRes = validateWindowsStagingDir(nestedRoot);
    expect(nestedRes.valid).toBe(true);
    expect(nestedRes.payloadDir).toBe(nestedInner);

    const brokenDir = createTempDir();
    fs.writeFileSync(path.join(brokenDir, 'A股能量看板.exe'), 'exe-binary');
    expect(validateWindowsStagingDir(brokenDir).valid).toBe(false);
  });

  it('encodes detached PowerShell swap command safely with UTF-16LE base64 and rollback logic', () => {
    const opts = {
      pid: 43210,
      installDir: "D:\\My Apps\\O'Brien A股能量看板",
      stagingPayloadDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.1.9\\staging',
      exeName: 'A股能量看板.exe',
      backupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\backup-0.1.8-43210',
      cleanupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.1.9',
      errorReportPath: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\last-update-error.json',
      targetVersion: '0.1.9',
    };

    const script = buildWindowsSwapScript(opts);
    expect(script).toContain('$pidToWait = 43210');
    expect(script).toContain("O''Brien A股能量看板");
    expect(script).toContain('function Restore-FromBackup');
    expect(script).toContain('Start-Process -FilePath $exePath -WorkingDirectory $installDir');
    expect(script).toContain('Write-UpdateError');

    const cmd = buildWindowsSwapCommand(opts);
    expect(cmd.command.toLowerCase()).toContain('powershell.exe');
    expect(cmd.args).toContain('-EncodedCommand');
    const encoded = cmd.args[cmd.args.length - 1];
    const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(decoded).toBe(script);
  });

  it('restores all remaining backup files even when one file in installDir is exclusively locked (including 8.3 short paths)', async () => {
    if (process.platform !== 'win32') return;

    const root = createTempDir();
    // 使用较长目录名以便在支持 8.3 短路径的卷上覆盖 RUNNER~1 一类短路径场景
    const nestedRoot = path.join(root, 'longdirectoryname_rollback_case_12345');
    const installDir = path.join(nestedRoot, 'install');
    const backupDir = path.join(nestedRoot, 'backup');
    fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(backupDir, 'resources'), { recursive: true });

    // installDir 仅残留一个被独占锁定的旧文件 a_locked.dll，其余文件已丢失
    fs.writeFileSync(path.join(installDir, 'a_locked.dll'), 'old-locked-dll');

    // backupDir 包含完整的旧版本文件（按字母序 a_locked.dll 排在 z_app.exe 与 resources/app.asar 前面）
    fs.writeFileSync(path.join(backupDir, 'a_locked.dll'), 'old-locked-dll');
    fs.writeFileSync(path.join(backupDir, 'z_app.exe'), 'old-app-exe');
    fs.writeFileSync(path.join(backupDir, 'resources', 'app.asar'), 'old-app-asar');

    // 提取 Restore-FromBackup 函数并在持有 FileShare.None 锁期间执行回滚验证
    const fullScript = buildWindowsSwapScript({
      pid: 999999,
      installDir,
      stagingPayloadDir: path.join(nestedRoot, 'staging'),
      exeName: 'z_app.exe',
      backupDir,
      cleanupDir: path.join(nestedRoot, 'cleanup'),
      errorReportPath: path.join(nestedRoot, 'err.json'),
      targetVersion: '0.1.9',
    });
    const fnMatch = /function Restore-FromBackup[\s\S]*?\n\}/.exec(fullScript);
    expect(fnMatch).not.toBeNull();

    const escapedInstall = installDir.replace(/'/g, "''");
    const escapedBackup = backupDir.replace(/'/g, "''");
    const lockedPath = path.join(installDir, 'a_locked.dll').replace(/'/g, "''");

    const testPs = [
      "$ErrorActionPreference = 'Stop'",
      fnMatch![0],
      `$backupArg = '${escapedBackup}'`,
      'try {',
      '  $fso = New-Object -ComObject Scripting.FileSystemObject',
      '  $shortBackup = $fso.GetFolder($backupArg).ShortPath',
      '  if ($shortBackup) { $backupArg = $shortBackup }',
      '} catch {}',
      `$fs = [System.IO.File]::Open('${lockedPath}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
      'try {',
      `  Restore-FromBackup $backupArg '${escapedInstall}'`,
      '} finally {',
      '  $fs.Dispose()',
      '}',
    ].join('\n');

    const encoded = Buffer.from(testPs, 'utf16le').toString('base64');
    await execFileAsync(
      resolveWindowsPowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15_000 }
    );

    expect(fs.readFileSync(path.join(installDir, 'z_app.exe'), 'utf8')).toBe('old-app-exe');
    expect(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8')).toBe(
      'old-app-asar'
    );
  }, 20_000);
});
