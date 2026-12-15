// Telegram takes about one message a second in a chat: every message the app sends goes out through this one
// queue, in order, a little over a second apart — a burst (a generation's bots confirmed, a day's cards) no
// longer runs into Telegram's flood limit.

export class Outbox {
  constructor({ gapMs = 1100, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.gapMs = gapMs;
    this.now = now;
    this.sleep = sleep;
    this.tail = Promise.resolve();
    this.at = -Infinity;
    this.waiting = 0;
  }

  /** `fn` sends one message; its result (or error) comes back to the caller */
  send(fn) {
    this.waiting++;
    const run = this.tail.then(async () => {
      const wait = this.at + this.gapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        return await fn();
      } finally {
        this.at = this.now();
        this.waiting--;
      }
    });
    // the queue carries on after a failed message
    this.tail = run.catch(() => undefined);
    return run;
  }
}
