export type RuntimeMode = 'LIVE' | 'REPLAY';

export interface RuntimeWorker {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

export class RuntimeModeController {
  private mode: RuntimeMode = 'LIVE';
  private live: RuntimeWorker | null = null;
  private replay: RuntimeWorker | null = null;

  registerLive(worker: RuntimeWorker): void { this.live = worker; }
  registerReplay(worker: RuntimeWorker): void { this.replay = worker; }
  getMode(): RuntimeMode { return this.mode; }

  async enterLive(): Promise<void> {
    await this.replay?.stop();
    await this.live?.start();
    this.mode = 'LIVE';
  }

  async enterReplay(): Promise<void> {
    await this.live?.stop();
    await this.replay?.start();
    this.mode = 'REPLAY';
  }

  async stop(): Promise<void> {
    await this.live?.stop();
    await this.replay?.stop();
  }
}
