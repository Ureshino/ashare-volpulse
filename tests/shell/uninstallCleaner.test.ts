import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeferredRemoveCommand,
  buildUninstallCleanupPreview,
  executeUninstallCleanup,
  inspectWindowsShortcutBuffer,
  isOwnedToastActivatorEntry,
  isOwnedWindowsRunEntry,
  isSafeUserDataDirToDelete,
  type DeferredRemoveCommand,
  type WindowsRegistryAdapter,
  type WindowsRunEntry,
  type WindowsToastActivatorEntry,
} from '../../src/main/cleanup';
import {
  APP_START_MENU_SHORTCUT_FILENAME,
  APP_USER_MODEL_ID,
  APP_WINDOWS_EXE_NAME,
  DATABASE_FILENAME,
  ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME,
  ENCRYPTED_KEY_FILENAME,
  ENCRYPTED_PLUGIN_SECRETS_FILENAME,
  PLUGIN_DATA_DIR_NAME,
  PLUGINS_DIR_NAME,
} from '../../src/shared/constants';

function encodeGuidLE(guid: string): Buffer {
  const clean = guid.replace(/^\{|\}$/g, '');
  const parts = clean.split('-');
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(Number.parseInt(parts[0], 16), 0);
  buf.writeUInt16LE(Number.parseInt(parts[1], 16), 4);
  buf.writeUInt16LE(Number.parseInt(parts[2], 16), 6);
  Buffer.from(parts[3], 'hex').copy(buf, 8);
  Buffer.from(parts[4], 'hex').copy(buf, 10);
  return buf;
}

/** 构造与真实 Windows .lnk 一致的 1SPS AppUserModel 属性存储块，用于确定性单测 */
function buildMockShortcutBuffer(options: {
  aumid?: string;
  clsid?: string;
  targetText?: string;
  oddOffset?: boolean;
}): Buffer {
  const props: Buffer[] = [];
  if (options.clsid) {
    const guidBytes = encodeGuidLE(options.clsid);
    const valSize = 4 + 4 + 1 + 2 + 2 + 16;
    const item = Buffer.alloc(valSize);
    item.writeUInt32LE(valSize, 0);
    item.writeUInt32LE(26, 4);
    item.writeUInt8(0, 8);
    item.writeUInt16LE(72, 9);
    item.writeUInt16LE(0, 11);
    guidBytes.copy(item, 13);
    props.push(item);
  }
  if (options.aumid) {
    const strBuf = Buffer.from(`${options.aumid}\0`, 'utf16le');
    const charCount = options.aumid.length + 1;
    const valSize = 4 + 4 + 1 + 2 + 2 + 4 + strBuf.length;
    const item = Buffer.alloc(valSize);
    item.writeUInt32LE(valSize, 0);
    item.writeUInt32LE(5, 4);
    item.writeUInt8(0, 8);
    item.writeUInt16LE(31, 9);
    item.writeUInt16LE(0, 11);
    item.writeUInt32LE(charCount, 13);
    strBuf.copy(item, 17);
    props.push(item);
  }

  const terminator = Buffer.alloc(4);
  const body = Buffer.concat(props.concat([terminator]));
  const storageSize = 4 + 4 + 16 + body.length;
  const header = Buffer.alloc(24);
  header.writeUInt32LE(storageSize, 0);
  header.write('1SPS', 4, 'ascii');
  encodeGuidLE('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3').copy(header, 8);

  const prefix = Buffer.alloc(options.oddOffset ? 17 : 16, 0x20);
  const targetBytes = options.targetText ? Buffer.from(options.targetText, 'utf16le') : Buffer.alloc(0);
  return Buffer.concat([prefix, targetBytes, header, body]);
}

function createFakeRegistry(initial?: {
  activators?: WindowsToastActivatorEntry[];
  aumidExists?: boolean;
  runs?: WindowsRunEntry[];
  failOnScan?: boolean;
  failOnDeleteKey?: string;
}): {
  adapter: WindowsRegistryAdapter;
  deletedKeys: string[];
  deletedRunValues: string[];
  runs: WindowsRunEntry[];
} {
  const deletedKeys: string[] = [];
  const deletedRunValues: string[] = [];
  const activators = [...(initial?.activators ?? [])];
  const runs = [...(initial?.runs ?? [])];
  const aumidExists = Boolean(initial?.aumidExists);

  const adapter: WindowsRegistryAdapter = {
    scanAll: async () => {
      if (initial?.failOnScan) {
        throw new Error('PowerShell registry scan failed');
      }
      return {
        activators: [...activators],
        aumidKeyExists: aumidExists,
        runEntries: [...runs],
      };
    },
    listRunEntries: async () => [...runs],
    deleteKey: async (hkcuPath) => {
      if (initial?.failOnDeleteKey && hkcuPath === initial.failOnDeleteKey) {
        throw new Error('Registry access denied');
      }
      deletedKeys.push(hkcuPath);
    },
    deleteRunValue: async (name) => {
      deletedRunValues.push(name);
      const idx = runs.findIndex((r) => r.name === name);
      if (idx >= 0) runs.splice(idx, 1);
    },
  };

  return { adapter, deletedKeys, deletedRunValues, runs };
}

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('uninstallCleaner pure matchers and safety guards', () => {
  it('parses Windows .lnk 1SPS AppUserModelId & ToastActivatorCLSID, rejects unrelated shortcuts, and handles malformed 1SPS safely', () => {
    const ownBuf = buildMockShortcutBuffer({
      aumid: APP_USER_MODEL_ID,
      clsid: '{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}',
      targetText: `D:\\Apps\\${APP_WINDOWS_EXE_NAME}`,
      oddOffset: true,
    });
    const inspectedOwn = inspectWindowsShortcutBuffer(ownBuf);
    expect(inspectedOwn.appUserModelId).toBe(APP_USER_MODEL_ID);
    expect(inspectedOwn.toastActivatorClsid).toBe('{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}');
    expect(inspectedOwn.mentionsAppExe).toBe(true);
    expect(inspectedOwn.ownedByApp).toBe(true);

    const otherElectronBuf = buildMockShortcutBuffer({
      aumid: 'com.microsoft.vscode',
      clsid: '{11111111-2222-3333-4444-555555555555}',
      targetText: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
    });
    const inspectedOther = inspectWindowsShortcutBuffer(otherElectronBuf);
    expect(inspectedOther.appUserModelId).toBe('com.microsoft.vscode');
    expect(inspectedOther.ownedByApp).toBe(false);

    // 畸形/截断 1SPS（valSize 为 0 / 9 / 12 且贴近缓冲区尾端）绝不可抛 RangeError
    for (const badValSize of [0, 9, 10, 12]) {
      const malformed = Buffer.alloc(24 + Math.max(badValSize, 10));
      malformed.writeUInt32LE(malformed.length, 0);
      malformed.write('1SPS', 4, 'ascii');
      encodeGuidLE('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3').copy(malformed, 8);
      malformed.writeUInt32LE(badValSize, 24);
      expect(() => inspectWindowsShortcutBuffer(malformed)).not.toThrow();
      expect(inspectWindowsShortcutBuffer(malformed).ownedByApp).toBe(false);
    }
  });

  it('strictly matches only our Electron Notification Activator CLSID and never touches VS Code / other Electron apps', () => {
    const ownPackagedEntry: WindowsToastActivatorEntry = {
      clsid: '{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}',
      defaultValue: 'Electron Notification Activator',
      customActivator: 1,
      localServer32: `D:\\Tools\\ashare\\${APP_WINDOWS_EXE_NAME}`,
    };
    const vscodeEntry: WindowsToastActivatorEntry = {
      clsid: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
      defaultValue: 'Electron Notification Activator',
      customActivator: 1,
      localServer32: 'C:\\Programs\\Microsoft VS Code\\Code.exe',
    };
    const devElectronEntry: WindowsToastActivatorEntry = {
      clsid: '{22222222-3333-4444-5555-666666666666}',
      defaultValue: 'Electron Notification Activator',
      customActivator: 1,
      localServer32: 'D:\\OtherProject\\node_modules\\electron\\dist\\electron.exe',
    };

    expect(
      isOwnedToastActivatorEntry(ownPackagedEntry, {
        execPath: `D:\\Tools\\ashare\\${APP_WINDOWS_EXE_NAME}`,
        isPackaged: true,
      })
    ).toBe(true);

    expect(
      isOwnedToastActivatorEntry(vscodeEntry, {
        execPath: `D:\\Tools\\ashare\\${APP_WINDOWS_EXE_NAME}`,
        isPackaged: true,
      })
    ).toBe(false);

    expect(
      isOwnedToastActivatorEntry(devElectronEntry, {
        execPath: 'D:\\OtherProject\\node_modules\\electron\\dist\\electron.exe',
        isPackaged: false,
      })
    ).toBe(false);

    expect(
      isOwnedToastActivatorEntry(devElectronEntry, {
        shortcutClsid: '{22222222-3333-4444-5555-666666666666}',
        execPath: 'D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe',
        isPackaged: false,
      })
    ).toBe(true);
  });

  it('matches only owned Windows Run auto-launch entries (including strict dev-mode exe check)', () => {
    expect(
      isOwnedWindowsRunEntry(
        { name: APP_USER_MODEL_ID, value: `D:\\Apps\\${APP_WINDOWS_EXE_NAME}` },
        { execPath: `D:\\Apps\\${APP_WINDOWS_EXE_NAME}`, isPackaged: true }
      )
    ).toBe(true);

    expect(
      isOwnedWindowsRunEntry(
        { name: 'OneDrive', value: 'C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe' },
        { execPath: `D:\\Apps\\${APP_WINDOWS_EXE_NAME}`, isPackaged: true }
      )
    ).toBe(false);

    // 开发态：非 electron.exe 但参数碰巧含 ashare-volpulse 的其他工具不得误删
    expect(
      isOwnedWindowsRunEntry(
        { name: 'BackupTool', value: 'C:\\Tools\\sync.exe --dir D:\\Workspace\\ashare-volpulse' },
        {
          execPath: 'D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe',
          isPackaged: false,
        }
      )
    ).toBe(false);

    // 开发态：electron.exe 启动本项目工作目录的自启项允许匹配
    expect(
      isOwnedWindowsRunEntry(
        {
          name: 'ElectronDev',
          value:
            '"D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe" "D:\\Workspace\\ashare-volpulse"',
        },
        {
          execPath: 'D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe',
          isPackaged: false,
        }
      )
    ).toBe(true);
  });

  it('rejects unsafe userData paths including roots, drive-less paths, control chars, app dir, and hithink-finance', () => {
    expect(
      isSafeUserDataDirToDelete('C:\\', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
      })
    ).toBe(false);
    expect(
      isSafeUserDataDirToDelete('\\ashare-volpulse', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
      })
    ).toBe(false);
    expect(
      isSafeUserDataDirToDelete('C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\nrm', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
      })
    ).toBe(false);
    expect(
      isSafeUserDataDirToDelete('C:\\Users\\alice\\AppData\\Roaming\\hithink-finance', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
      })
    ).toBe(false);
    // 严禁命中程序本体解压目录或源码目录
    expect(
      isSafeUserDataDirToDelete('D:\\Workspace\\ashare-volpulse', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
        execPath: `D:\\Workspace\\ashare-volpulse\\release\\win-unpacked\\${APP_WINDOWS_EXE_NAME}`,
      })
    ).toBe(false);

    expect(
      isSafeUserDataDirToDelete('C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse', {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
        execPath: `D:\\Apps\\ashare-volpulse\\${APP_WINDOWS_EXE_NAME}`,
      })
    ).toBe(true);
    expect(
      isSafeUserDataDirToDelete('/Users/alice/Library/Application Support/ashare-volpulse', {
        platform: 'darwin',
        homeDir: '/Users/alice',
        execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      })
    ).toBe(true);
  });

  it('builds safe deferred removal commands with post-wait PID liveness guard for Windows and macOS', () => {
    const winCmd = buildDeferredRemoveCommand(
      'win32',
      4321,
      "C:\\Users\\O'Neil\\AppData\\Roaming\\ashare-volpulse"
    );
    expect(winCmd.command).toBe('powershell.exe');
    expect(winCmd.args).toContain('-EncodedCommand');
    const decoded = Buffer.from(winCmd.args[winCmd.args.length - 1], 'base64').toString('utf16le');
    expect(decoded).toContain('$pidToWait = 4321');
    expect(decoded).toContain("C:\\Users\\O''Neil\\AppData\\Roaming\\ashare-volpulse");
    expect(decoded).toContain('if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) { exit 0 }');

    const macCmd = buildDeferredRemoveCommand(
      'darwin',
      9876,
      '/Users/alice/Library/Application Support/ashare-volpulse'
    );
    expect(macCmd.command).toBe('/bin/sh');
    expect(macCmd.args[1]).toContain('if kill -0 "$1" 2>/dev/null; then exit 0; fi');
    expect(macCmd.args[3]).toBe('9876');
    expect(macCmd.args[4]).toBe('/Users/alice/Library/Application Support/ashare-volpulse');
  });
});

function createVirtualFs(initialEntries: Array<[string, Buffer | string]>) {
  const store = new Map<string, Buffer>(
    initialEntries.map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)])
  );
  return {
    store,
    fsOps: {
      existsSync: (p: string) => store.has(p),
      readFileSync: (p: string) => {
        const b = store.get(p);
        if (!b) throw new Error(`ENOENT: ${p}`);
        return b;
      },
      unlinkSync: (p: string) => {
        store.delete(p);
      },
    },
  };
}

describe('buildUninstallCleanupPreview and executeUninstallCleanup', () => {
  it('cleans Windows shortcut, owned registry keys, handles already-removed Run entry idempotently, and preserves hithink-finance credentials', async () => {
    const homeDir = 'C:\\Users\\alice';
    const appDataDir = 'C:\\Users\\alice\\AppData\\Roaming';
    const userDataDir = `${appDataDir}\\ashare-volpulse`;
    const dbPath = `${userDataDir}\\${DATABASE_FILENAME}`;
    const keyPath = `${userDataDir}\\${ENCRYPTED_KEY_FILENAME}`;
    const globalCredPath = `${appDataDir}\\hithink-finance\\credentials.env`;
    const legacyDbPath = `${appDataDir}\\a-share-monitor\\a-share-monitor.sqlite`;
    const shortcutPath = `${appDataDir}\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_START_MENU_SHORTCUT_FILENAME}`;

    const { store: virtualFiles, fsOps } = createVirtualFs([
      [userDataDir, Buffer.alloc(0)],
      [dbPath, 'sqlite-bytes'],
      [`${dbPath}-wal`, 'wal-bytes'],
      [`${dbPath}-shm`, 'shm-bytes'],
      [keyPath, 'enc-key'],
      [globalCredPath, 'HITHINK_FINANCE_API_KEY=keep-me'],
      [legacyDbPath, 'legacy-keep'],
      [
        shortcutPath,
        buildMockShortcutBuffer({
          aumid: APP_USER_MODEL_ID,
          clsid: '{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}',
          targetText: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
          oddOffset: true,
        }),
      ],
    ]);

    const { adapter, deletedKeys, deletedRunValues, runs } = createFakeRegistry({
      activators: [
        {
          clsid: '{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}',
          defaultValue: 'Electron Notification Activator',
          customActivator: 1,
          localServer32: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
        },
        {
          clsid: '{99999999-9999-9999-9999-999999999999}',
          defaultValue: 'Electron Notification Activator',
          customActivator: 1,
          localServer32: 'C:\\Programs\\Microsoft VS Code\\Code.exe',
        },
      ],
      aumidExists: true,
      runs: [
        { name: APP_USER_MODEL_ID, value: `D:\\Release\\${APP_WINDOWS_EXE_NAME}` },
        { name: 'A股能量看板', value: `D:\\Release\\${APP_WINDOWS_EXE_NAME}` },
        { name: 'SomeOtherApp', value: 'C:\\Apps\\Other.exe' },
      ],
    });

    // 模拟真实场景：Electron setLoginItemSettings(false) 先删除了第一条 Run 项，剩余一条残留由兜底删除
    const disableAutoLaunch = vi.fn(() => {
      const idx = runs.findIndex((r) => r.name === APP_USER_MODEL_ID);
      if (idx >= 0) runs.splice(idx, 1);
      return true;
    });
    const callOrder: string[] = [];
    const beforeExternalCleanup = vi.fn(() => {
      callOrder.push('beforeExternalCleanup');
    });
    const beforeDatabaseRemoval = vi.fn(() => {
      callOrder.push('beforeDatabaseRemoval');
    });
    const onExternalCleanupAborted = vi.fn();
    const spawned: DeferredRemoveCommand[] = [];

    const ctx = {
      platform: 'win32' as const,
      isPackaged: true,
      userDataDir,
      execPath: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
      pid: 12345,
      appDataDir,
      homeDir,
      autoLaunchEnabled: true,
      registry: adapter,
      fsOps,
      disableAutoLaunch,
      beforeExternalCleanup,
      onExternalCleanupAborted,
      beforeDatabaseRemoval,
      spawnDeferred: (cmd: DeferredRemoveCommand) => spawned.push(cmd),
    };

    const preview = await buildUninstallCleanupPreview(ctx);
    expect(preview.isDev).toBe(false);
    expect(preview.items.some((i) => i.category === 'shortcut' && i.exists)).toBe(true);
    expect(
      preview.items.some(
        (i) => i.category === 'registry' && i.target.includes('0684FBCC-C600-4C95-9EA7-74CE22ECED4E')
      )
    ).toBe(true);
    expect(
      preview.items.some((i) => i.target.includes('99999999-9999-9999-9999-999999999999'))
    ).toBe(false);
    expect(preview.protectedNotes.some((n) => n.includes('credentials.env'))).toBe(true);

    const res = await executeUninstallCleanup(ctx);
    expect(res.ok).toBe(true);
    expect(res.willQuit).toBe(true);
    expect(res.irreversible).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.scheduledDeferredUserDataCleanup).toBe(true);
    expect(callOrder).toEqual(['beforeExternalCleanup', 'beforeDatabaseRemoval']);
    expect(onExternalCleanupAborted).not.toHaveBeenCalled();
    expect(disableAutoLaunch).toHaveBeenCalledTimes(1);

    expect(virtualFiles.has(shortcutPath)).toBe(false);
    expect(virtualFiles.has(dbPath)).toBe(false);
    expect(virtualFiles.has(`${dbPath}-wal`)).toBe(false);
    expect(virtualFiles.has(`${dbPath}-shm`)).toBe(false);
    expect(virtualFiles.has(keyPath)).toBe(false);
    expect(deletedKeys).toContain('HKCU\\Software\\Classes\\CLSID\\{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}');
    expect(deletedKeys).toContain(`HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`);
    expect(deletedKeys).not.toContain('HKCU\\Software\\Classes\\CLSID\\{99999999-9999-9999-9999-999999999999}');
    // 仅删除了 disableAutoLaunch 之后仍残留的 Run 项，不会重复删已被 Electron 清掉的项
    expect(deletedRunValues).toEqual(['A股能量看板']);
    expect(runs.map((r) => r.name)).toEqual(['SomeOtherApp']);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].command).toBe('powershell.exe');

    // 全局 credentials.env 与未纳管的旧目录完好无损
    expect(virtualFiles.has(globalCredPath)).toBe(true);
    expect(virtualFiles.has(legacyDbPath)).toBe(true);
  });

  it('supports macOS full cleanup (disables login item, deletes SQLite/key, schedules /bin/sh userData removal) and exposes isDev flag', async () => {
    const userDataDir = '/Users/alice/Library/Application Support/ashare-volpulse';
    const dbPath = `${userDataDir}/${DATABASE_FILENAME}`;
    const walPath = `${dbPath}-wal`;
    const keyPath = `${userDataDir}/${ENCRYPTED_KEY_FILENAME}`;
    const globalCredPath = '/Users/alice/Library/Application Support/hithink-finance/credentials.env';

    const { store: virtualFiles, fsOps } = createVirtualFs([
      [userDataDir, Buffer.alloc(0)],
      [dbPath, 'mac-sqlite'],
      [walPath, 'mac-wal'],
      [keyPath, 'mac-key'],
      [globalCredPath, 'keep-cred'],
    ]);

    const disableAutoLaunch = vi.fn(() => true);
    const spawned: DeferredRemoveCommand[] = [];

    const ctx = {
      platform: 'darwin' as const,
      isPackaged: false,
      userDataDir,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      pid: 6789,
      homeDir: '/Users/alice',
      autoLaunchEnabled: true,
      fsOps,
      disableAutoLaunch,
      beforeExternalCleanup: vi.fn(),
      beforeDatabaseRemoval: vi.fn(),
      spawnDeferred: (cmd: DeferredRemoveCommand) => spawned.push(cmd),
    };

    const preview = await buildUninstallCleanupPreview(ctx);
    expect(preview.isDev).toBe(true);
    expect(preview.items.some((i) => i.category === 'shortcut')).toBe(false);
    expect(preview.items.some((i) => i.category === 'autoLaunch')).toBe(true);
    expect(preview.items.some((i) => i.category === 'database' && i.exists)).toBe(true);
    expect(preview.protectedNotes.some((n) => n.includes('废纸篓'))).toBe(true);

    const res = await executeUninstallCleanup(ctx);
    expect(res.ok).toBe(true);
    expect(res.willQuit).toBe(true);
    expect(disableAutoLaunch).toHaveBeenCalledTimes(1);
    expect(virtualFiles.has(dbPath)).toBe(false);
    expect(virtualFiles.has(walPath)).toBe(false);
    expect(virtualFiles.has(keyPath)).toBe(false);
    expect(virtualFiles.has(globalCredPath)).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].command).toBe('/bin/sh');
    expect(spawned[0].args[4]).toBe(userDataDir);
  });

  it('aborts safely before closing DB or spawning deferred deletion when stage-1 registry cleanup fails', async () => {
    const homeDir = 'C:\\Users\\alice';
    const appDataDir = 'C:\\Users\\alice\\AppData\\Roaming';
    const userDataDir = `${appDataDir}\\ashare-volpulse`;
    const dbPath = `${userDataDir}\\${DATABASE_FILENAME}`;
    const { store: virtualFiles, fsOps } = createVirtualFs([
      [userDataDir, Buffer.alloc(0)],
      [dbPath, 'must-survive-stage1-error'],
    ]);

    const targetClsidKey = 'HKCU\\Software\\Classes\\CLSID\\{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}';
    const { adapter } = createFakeRegistry({
      activators: [
        {
          clsid: '{0684FBCC-C600-4C95-9EA7-74CE22ECED4E}',
          defaultValue: 'Electron Notification Activator',
          customActivator: 1,
          localServer32: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
        },
      ],
      failOnDeleteKey: targetClsidKey,
    });

    const beforeDatabaseRemoval = vi.fn();
    const onExternalCleanupAborted = vi.fn();
    const spawnDeferred = vi.fn();

    const res = await executeUninstallCleanup({
      platform: 'win32',
      isPackaged: true,
      userDataDir,
      execPath: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
      pid: 2222,
      appDataDir,
      homeDir,
      registry: adapter,
      fsOps,
      disableAutoLaunch: vi.fn(() => true),
      beforeExternalCleanup: vi.fn(),
      onExternalCleanupAborted,
      beforeDatabaseRemoval,
      spawnDeferred,
    });

    expect(res.ok).toBe(false);
    expect(res.willQuit).toBe(false);
    expect(res.irreversible).toBe(false);
    expect(res.scheduledDeferredUserDataCleanup).toBe(false);
    expect(res.errors.some((e) => e.includes('Registry access denied'))).toBe(true);
    // 关键保障：阶段 1 失败绝不关库、绝不删 SQLite、绝不拉起后台延迟删目录，并触发回滚恢复服务
    expect(beforeDatabaseRemoval).not.toHaveBeenCalled();
    expect(spawnDeferred).not.toHaveBeenCalled();
    expect(onExternalCleanupAborted).toHaveBeenCalledTimes(1);
    expect(virtualFiles.has(dbPath)).toBe(true);
  });

  it('surfaces registry scan errors in preview instead of silently pretending nothing exists', async () => {
    const appDataDir = 'C:\\Users\\alice\\AppData\\Roaming';
    const userDataDir = `${appDataDir}\\ashare-volpulse`;
    const { fsOps } = createVirtualFs([[userDataDir, Buffer.alloc(0)]]);

    const { adapter } = createFakeRegistry({ failOnScan: true });
    await expect(
      buildUninstallCleanupPreview({
        platform: 'win32',
        isPackaged: true,
        userDataDir,
        execPath: `D:\\Release\\${APP_WINDOWS_EXE_NAME}`,
        pid: 3333,
        appDataDir,
        homeDir: 'C:\\Users\\alice',
        registry: adapter,
        fsOps,
      })
    ).rejects.toThrow('PowerShell registry scan failed');
  });

  it('removes real SQLite/WAL/SHM and encrypted key files on the host filesystem using default fsOps', async () => {
    const sandboxRoot = makeTempDir('volpulse-host-fs-');
    const appDataDir = path.join(sandboxRoot, 'AppData');
    const userDataDir = path.join(appDataDir, 'ashare-volpulse');
    const hithinkDir = path.join(appDataDir, 'hithink-finance');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(hithinkDir, { recursive: true });

    const dbPath = path.join(userDataDir, DATABASE_FILENAME);
    fs.writeFileSync(dbPath, 'real-sqlite');
    fs.writeFileSync(`${dbPath}-wal`, 'real-wal');
    fs.writeFileSync(`${dbPath}-shm`, 'real-shm');
    const keyPath = path.join(userDataDir, ENCRYPTED_KEY_FILENAME);
    fs.writeFileSync(keyPath, 'real-enc-key');
    const customTokenPath = path.join(userDataDir, ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME);
    fs.writeFileSync(customTokenPath, 'real-custom-token');
    const globalCredPath = path.join(hithinkDir, 'credentials.env');
    fs.writeFileSync(globalCredPath, 'KEEP=1');

    const { adapter } = createFakeRegistry();
    const spawned: DeferredRemoveCommand[] = [];
    const res = await executeUninstallCleanup({
      platform: process.platform,
      isPackaged: true,
      userDataDir,
      execPath:
        process.platform === 'win32'
          ? `D:\\Release\\${APP_WINDOWS_EXE_NAME}`
          : '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      pid: process.pid,
      appDataDir,
      homeDir: sandboxRoot,
      registry: adapter,
      disableAutoLaunch: vi.fn(() => true),
      beforeExternalCleanup: vi.fn(),
      beforeDatabaseRemoval: vi.fn(),
      spawnDeferred: (cmd) => spawned.push(cmd),
    });

    expect(res.ok).toBe(true);
    expect(res.willQuit).toBe(true);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
    expect(fs.existsSync(keyPath)).toBe(false);
    expect(fs.existsSync(customTokenPath)).toBe(false);
    expect(fs.existsSync(globalCredPath)).toBe(true);
    expect(spawned).toHaveLength(1);
  });

  it('lists and cleans plugins/, plugin-data/, and plugin-secrets.enc during uninstall cleanup', async () => {
    const sandboxRoot = makeTempDir('volpulse-plugin-cleanup-');
    const appDataDir = path.join(sandboxRoot, 'AppData');
    const userDataDir = path.join(appDataDir, 'ashare-volpulse');
    const pluginsDir = path.join(userDataDir, PLUGINS_DIR_NAME);
    const pluginDataDir = path.join(userDataDir, PLUGIN_DATA_DIR_NAME);
    const pluginSecretsPath = path.join(userDataDir, ENCRYPTED_PLUGIN_SECRETS_FILENAME);
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(path.join(pluginDataDir, 'community.demo'), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'community.demo.mjs'), 'export default {};');
    fs.writeFileSync(path.join(pluginDataDir, 'community.demo', 'state.json'), '{}');
    fs.writeFileSync(pluginSecretsPath, 'enc-plugin-secrets');

    const { adapter } = createFakeRegistry();
    const preview = await buildUninstallCleanupPreview({
      platform: process.platform,
      isPackaged: true,
      userDataDir,
      execPath:
        process.platform === 'win32'
          ? `D:\\Release\\${APP_WINDOWS_EXE_NAME}`
          : '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      pid: process.pid,
      appDataDir,
      homeDir: sandboxRoot,
      registry: adapter,
    });

    expect(preview.items.some((i) => i.target === pluginsDir && i.exists)).toBe(true);
    expect(preview.items.some((i) => i.target === pluginDataDir && i.exists)).toBe(true);
    expect(preview.items.some((i) => i.target === pluginSecretsPath && i.exists)).toBe(true);

    const spawned: DeferredRemoveCommand[] = [];
    const res = await executeUninstallCleanup({
      platform: process.platform,
      isPackaged: true,
      userDataDir,
      execPath:
        process.platform === 'win32'
          ? `D:\\Release\\${APP_WINDOWS_EXE_NAME}`
          : '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      pid: process.pid,
      appDataDir,
      homeDir: sandboxRoot,
      registry: adapter,
      disableAutoLaunch: vi.fn(() => true),
      beforeExternalCleanup: vi.fn(),
      beforeDatabaseRemoval: vi.fn(),
      spawnDeferred: (cmd) => spawned.push(cmd),
    });

    expect(res.ok).toBe(true);
    expect(fs.existsSync(pluginsDir)).toBe(false);
    expect(fs.existsSync(pluginDataDir)).toBe(false);
    expect(fs.existsSync(pluginSecretsPath)).toBe(false);
    expect(spawned).toHaveLength(1);
  });
});
