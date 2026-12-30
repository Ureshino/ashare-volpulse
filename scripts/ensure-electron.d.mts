export const DEFAULT_CN_ELECTRON_MIRROR: string;

export interface ElectronBinaryCheckResult {
  ready: boolean;
  reason: string | null;
  binaryPath?: string;
  version?: string;
}

export interface ElectronMirrorAttempt {
  label: string;
  mirror: string | null;
}

export interface EnsureElectronOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  runInstaller?: (attemptEnv: NodeJS.ProcessEnv) => {
    status: number | null;
    error?: Error;
  };
}

export interface EnsureElectronResult {
  ok: boolean;
  repaired: boolean;
  binaryPath?: string;
  reason?: string;
}

export function isElectronBinaryReady(
  electronDir: string,
  env?: NodeJS.ProcessEnv
): ElectronBinaryCheckResult;

export function resolveElectronInstallMirrors(
  env?: NodeJS.ProcessEnv
): ElectronMirrorAttempt[];

export function ensureElectronBinary(options?: EnsureElectronOptions): EnsureElectronResult;
