import type { DatabaseProbe } from './database.js';

export type WorkerEvent = {
  event: 'worker.started' | 'worker.database' | 'worker.stopped';
  status?: 'ok' | 'unavailable';
};

export class WorkerLifecycle {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly database: DatabaseProbe,
    private readonly interval: number,
    private readonly log: (event: WorkerEvent) => void,
  ) {}

  async start() {
    this.log({ event: 'worker.started' });
    await this.tick();
  }

  private async tick() {
    this.inFlight = (async () => {
      const healthy = await this.database.check();
      this.log({
        event: 'worker.database',
        status: healthy ? 'ok' : 'unavailable',
      });
    })();
    await this.inFlight;
    if (!this.stopping)
      this.timer = setTimeout(() => {
        void this.tick();
      }, this.interval);
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.inFlight;
    await this.database.close();
    this.log({ event: 'worker.stopped' });
  }
}
