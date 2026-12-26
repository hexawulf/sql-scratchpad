interface Client {
  running: number;
  waiting: Array<() => void>;
}

/** Limits what one visitor runs at the same time. Who comes later waits, in order, but not for long. */
export class ClientSlots {
  private readonly clients = new Map<string, Client>();

  constructor(
    private readonly max: number,
    private readonly maxWaitMs: number,
    private readonly busy: () => Error,
  ) {}

  /** The number of visitors that have a slot. */
  get size(): number {
    return this.clients.size;
  }

  /** Resolves with the function that gives the slot back. Without a client there is no limit. */
  async take(id: string | undefined): Promise<() => void> {
    if (id === undefined) return () => {};
    const client = this.clients.get(id) ?? { running: 0, waiting: [] };
    this.clients.set(id, client);
    if (client.running < this.max) client.running += 1;
    else await this.wait(client);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = client.waiting.shift();
      if (next) return next(); // takes over the slot
      client.running -= 1;
      if (client.running === 0) this.clients.delete(id);
    };
  }

  private wait(client: Client): Promise<void> {
    return new Promise((resolve, reject) => {
      const next = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        client.waiting.splice(client.waiting.indexOf(next), 1);
        reject(this.busy());
      }, this.maxWaitMs);
      client.waiting.push(next);
    });
  }
}
