import { fork as forkChildProcess, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HITHINK_API_KEY_ENV } from '../../shared/constants';

export interface PluginWorkerSpawnOptions {
  readonly modulePath: string;
  readonly args?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly serviceName?: string;
}

/**
 * 传输层抽象：解耦 Electron utilityProcess 与纯 Node child_process，
 * 使 vitest 能在无 Electron 窗口环境下运行真实子进程与看门狗 kill() 测试。
 */
export interface PluginWorkerTransport {
  readonly pid: number | null;
  postMessage(message: unknown): void;
  onMessage(handler: (message: unknown) => void): () => void;
  onExit(handler: (code: number | null) => void): () => void;
  onStderr?(handler: (chunk: string) => void): () => void;
  kill(): void;
}

export type PluginWorkerTransportFactory = (
  options: PluginWorkerSpawnOptions
) => PluginWorkerTransport;

/**
 * 卫生措施：克隆环境变量并彻底剔除主程序同花顺 API Key（大小写不敏感以适配 Windows），
 * 防止无意间通过 process.env 泄露给插件子进程（不作为安全沙箱论据）。
 */
export function createSanitizedWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  const forbiddenLower = HITHINK_API_KEY_ENV.toLowerCase();
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() === forbiddenLower) continue;
    if (value !== undefined) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export interface ElectronUtilityProcessLike {
  readonly pid?: number;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  off?(event: 'message' | 'exit', listener: (...args: unknown[]) => void): this;
  removeListener?(event: 'message' | 'exit', listener: (...args: unknown[]) => void): this;
  kill(): boolean;
}

export interface ElectronUtilityProcessModuleLike {
  fork(
    modulePath: string,
    args?: string[],
    options?: {
      env?: NodeJS.ProcessEnv;
      serviceName?: string;
      stdio?: 'inherit' | 'pipe' | 'ignore';
    }
  ): ElectronUtilityProcessLike;
}

/**
 * Electron 生产/开发态传输适配器：封装 utilityProcess.fork
 */
export function createElectronUtilityProcessTransportFactory(
  utilityProcessModule: ElectronUtilityProcessModuleLike
): PluginWorkerTransportFactory {
  return (options) => {
    const proc = utilityProcessModule.fork(options.modulePath, [...(options.args ?? [])], {
      env: createSanitizedWorkerEnv(options.env),
      serviceName: options.serviceName ?? 'ashare-volpulse-plugin-worker',
      stdio: 'pipe',
    });
    // 消费 stdout 防止 pipe 缓冲区阻塞子进程
    proc.stdout?.resume();

    return {
      get pid() {
        return typeof proc.pid === 'number' ? proc.pid : null;
      },
      postMessage(message: unknown) {
        try {
          proc.postMessage(message);
        } catch {
          // 忽略进程已退出时的发送异常
        }
      },
      onMessage(handler: (message: unknown) => void) {
        proc.on('message', handler);
        return () => {
          proc.off?.('message', handler);
          proc.removeListener?.('message', handler);
        };
      },
      onExit(handler: (code: number | null) => void) {
        const wrapped = (code: number) => handler(Number.isFinite(code) ? code : null);
        proc.on('exit', wrapped);
        return () => {
          proc.off?.('exit', wrapped as (...args: unknown[]) => void);
          proc.removeListener?.('exit', wrapped as (...args: unknown[]) => void);
        };
      },
      onStderr(handler: (chunk: string) => void) {
        const stream = proc.stderr;
        if (!stream) return () => {};
        const wrapped = (data: Buffer | string) => {
          handler(typeof data === 'string' ? data : data.toString('utf8'));
        };
        stream.on('data', wrapped);
        return () => {
          stream.off?.('data', wrapped);
          stream.removeListener?.('data', wrapped);
        };
      },
      kill() {
        try {
          proc.kill();
        } catch {
          // 忽略已退出进程的 kill 异常
        }
      },
    };
  };
}

let cachedTsHookUrl: string | null = null;

/**
 * 仅为纯 Node 测试态运行 `.ts` Worker 入口准备极简 extensionless TS 解析钩子（基于 Node 内置 module.registerHooks）。
 */
function ensureNodeTsRegisterHookUrl(): string {
  if (cachedTsHookUrl) return cachedTsHookUrl;
  const hookPath = path.join(os.tmpdir(), `volpulse-ts-resolve-hook-${process.pid}.mjs`);
  const hookCode = `
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\\.(?:[cm]?js|[cm]?ts|json|node)$/.test(specifier) &&
      context.parentURL &&
      context.parentURL.startsWith('file:')
    ) {
      const baseDir = path.dirname(fileURLToPath(context.parentURL));
      const tsCandidate = path.resolve(baseDir, specifier + '.ts');
      if (fs.existsSync(tsCandidate)) {
        return { url: pathToFileURL(tsCandidate).href, shortCircuit: true };
      }
      const indexTsCandidate = path.resolve(baseDir, specifier, 'index.ts');
      if (fs.existsSync(indexTsCandidate)) {
        return { url: pathToFileURL(indexTsCandidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
`;
  fs.writeFileSync(hookPath, hookCode, 'utf8');
  cachedTsHookUrl = pathToFileURL(hookPath).href;
  return cachedTsHookUrl;
}

/**
 * 纯 Node 测试态传输适配器：封装 child_process.fork，支持直接运行 .js 或 .ts Worker 入口。
 */
export function createNodeChildProcessTransportFactory(
  extraExecArgv: readonly string[] = []
): PluginWorkerTransportFactory {
  return (options) => {
    const execArgv = [...extraExecArgv];
    if (options.modulePath.endsWith('.ts')) {
      execArgv.push('--import', ensureNodeTsRegisterHookUrl());
    }

    const child: ChildProcess = forkChildProcess(
      options.modulePath,
      [...(options.args ?? [])],
      {
        env: createSanitizedWorkerEnv(options.env),
        execArgv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }
    );
    // 防止看门狗强杀瞬间 IPC 管道触发未捕获的 EPIPE / ERR_IPC_CHANNEL_CLOSED
    child.on('error', () => {});
    child.stdout?.resume();

    return {
      get pid() {
        return typeof child.pid === 'number' ? child.pid : null;
      },
      postMessage(message: unknown) {
        if (child.connected && !child.killed) {
          try {
            child.send(message as Record<string, unknown>, () => {
              // 忽略已断开管道的异步写错误
            });
          } catch {
            // 忽略同步通道关闭错误
          }
        }
      },
      onMessage(handler: (message: unknown) => void) {
        child.on('message', handler);
        return () => {
          child.off('message', handler);
        };
      },
      onExit(handler: (code: number | null) => void) {
        const wrapped = (code: number | null) => handler(code);
        child.on('exit', wrapped);
        return () => {
          child.off('exit', wrapped);
        };
      },
      onStderr(handler: (chunk: string) => void) {
        const stream = child.stderr;
        if (!stream) return () => {};
        const wrapped = (data: Buffer | string) => {
          handler(typeof data === 'string' ? data : data.toString('utf8'));
        };
        stream.on('data', wrapped);
        return () => {
          stream.off('data', wrapped);
        };
      },
      kill() {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出进程
        }
      },
    };
  };
}
