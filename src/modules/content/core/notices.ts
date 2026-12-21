import type { Board } from "./board.js";

const RETRY_MS = 60_000;

/**
 * Delivers the board's notices to the owner (spec 014 FR-004, FR-010): from the space's agent in the owner's own chat with
 * it, or from the coordinator when that chat cannot be reached. A notice stays queued until sent, so it survives a restart
 * and a refused delivery; the core's dedup key makes a repeat a no-op. Delivery stops at the first refusal, so the two
 * messages about a comment never arrive out of order.
 */
export class Notices {
  private readonly board: Board;
  private readonly send: (agent: string | null, text: string, key: string) => boolean;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private again = false;

  constructor(board: Board, send: (agent: string | null, text: string, key: string) => boolean) {
    this.board = board;
    this.send = send;
  }

  start(run: (task: () => Promise<unknown>) => void): void {
    run(() => this.flush());
    this.timer = setInterval(() => run(() => this.flush()), RETRY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /** Sends what is queued; a call while sending runs once more after it. */
  flush(): Promise<void> {
    if (this.running !== undefined) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (const notice of await this.board.unsentNotices()) {
            let sent = false;
            try { sent = this.send(notice.agent, notice.text, notice.key); } catch { sent = false; }
            if (!sent) return;
            await this.board.noticeSent(notice.key);
          }
        } while (this.again);
      } finally { this.running = undefined; }
    })();
    return this.running;
  }
}
