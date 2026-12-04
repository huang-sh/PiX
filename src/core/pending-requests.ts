interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/**
 * Open requests of one connection, whatever the transport: the caller sends
 * an envelope with the id it is given and settles that id when the reply
 * arrives. Timeouts, send failures and disconnects reject the promise here;
 * what crosses the wire, each protocol's error shape included, stays with it.
 */
export class PendingRequests {
  private waiting = new Map<string, Waiting>();
  private sequence = 0;

  /**
   * `id` names each new request. The counter suits a peer that can only echo
   * ids back; a peer that could forge a reply (a renderer) gets `randomUUID`.
   */
  constructor(private readonly id: (sequence: number) => string = (sequence) => String(sequence)) {}

  /** Registers the request before sending, so a reply or failure inside `send` always finds it. */
  request<T>(send: (id: string) => void, timeout?: { ms: number; message: string }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.id(++this.sequence);
      const timer = timeout && setTimeout(() => this.reject(id, new Error(timeout.message)), timeout.ms);
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        send(id);
      } catch (error) {
        this.reject(id, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** False when no such request is open: a late reply to one that timed out or lost its connection. */
  resolve(id: string, value: unknown) {
    return this.settle(id, value);
  }
  reject(id: string, error: Error) {
    return this.settle(id, undefined, error);
  }

  /** Nothing more can arrive on this connection: every open request fails together. */
  fail(error: Error) {
    for (const id of [...this.waiting.keys()]) this.reject(id, error);
  }

  private settle(id: string, value?: unknown, error?: Error) {
    const waiting = this.waiting.get(id);
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    this.waiting.delete(id);
    if (error) waiting.reject(error);
    else waiting.resolve(value);
    return true;
  }
}
