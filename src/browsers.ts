import { withDeadline } from './deadline.js';
import type { BrowserSession } from './drivers/patchright.js';

/**
 * One browser per account, and not one more than the machine can hold.
 *
 * Sharing a browser between accounts shares its cookies, its storage and whatever a site left behind —
 * fine for one team, not fine for strangers. So every account gets its own profile. But a headed
 * Chromium costs hundreds of megabytes, so the pool keeps only the few most recently used and closes
 * the rest; a closed one simply starts again next time, a little slower.
 *
 * Work for one account is serialised: one browser, one page, one thing at a time. Different accounts
 * proceed in parallel.
 */
export interface PoolOptions {
  /** How many browsers may exist at once. */
  max: number;
  open: (profileDir: string, key: string) => Promise<BrowserSession>;
  profileDir: (key: string) => string;
  /** How long a kept page has to answer before it counts as gone. */
  answerWithinMs?: number;
}

const ANSWER_WITHIN_MS = 5_000;

interface Slot {
  session?: BrowserSession;
  queue: Promise<unknown>;
  lastUsed: number;
  busy: number;
}

/**
 * Whether the page is still there — asked of the page, not of the handle to it.
 *
 * The address will not do: it is remembered on this side, and a closed page gives it as readily as a
 * live one. That made this check say yes to everything, and since a run that cannot open its page
 * reports it rather than throwing, one page closed from outside left a hand failing every run until
 * the worker restarted. So something is evaluated in the page: a closed one refuses at once, and one
 * that is wedged runs out of time.
 */
async function alive(session: BrowserSession, withinMs: number): Promise<boolean> {
  return withDeadline('the page', withinMs, () => session.page.evaluate('() => 1')).then(
    () => true,
    () => false,
  );
}

export class BrowserPool {
  private readonly slots = new Map<string, Slot>();
  private clock = 0;

  constructor(private readonly options: PoolOptions) {}

  /** Run something with this account's page. Calls for the same account never overlap. */
  async use<T>(key: string, work: (session: BrowserSession) => Promise<T>): Promise<T> {
    const slot = this.slots.get(key) ?? { queue: Promise.resolve(), lastUsed: 0, busy: 0 };
    this.slots.set(key, slot);

    const run = slot.queue.then(
      () => this.runOne(key, slot, work),
      () => this.runOne(key, slot, work),
    );
    slot.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Drop this account's browser — after a crash, or when the account signs out. */
  async close(key: string): Promise<void> {
    const slot = this.slots.get(key);
    if (!slot?.session) return;
    const session = slot.session;
    slot.session = undefined;
    await session.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.slots.keys()].map((key) => this.close(key)));
  }

  get openCount(): number {
    return [...this.slots.values()].filter((slot) => slot.session).length;
  }

  private async runOne<T>(key: string, slot: Slot, work: (session: BrowserSession) => Promise<T>): Promise<T> {
    slot.busy++;
    try {
      // A kept session is only worth keeping while the browser behind it is still there. One that
      // went away — a restart of the container that holds the browsers, a crash, an eviction on the
      // far side — leaves a handle that answers everything with "target closed", and the first run to
      // pick it up fails for a reason that has nothing to do with the site it was pointed at. Asking
      // it one cheap question first is the difference between a lost run and a slower one.
      const withinMs = this.options.answerWithinMs ?? ANSWER_WITHIN_MS;
      if (slot.session && !(await alive(slot.session, withinMs))) {
        const dead = slot.session;
        slot.session = undefined;
        // Against the same clock: a page too stuck to answer may be too stuck to close.
        await withDeadline('closing a dead page', withinMs, () => dead.close()).catch(() => undefined);
      }
      if (!slot.session) {
        await this.evictIfNeeded();
        slot.session = await this.options.open(this.options.profileDir(key), key);
      }
      slot.lastUsed = ++this.clock;
      return await work(slot.session);
    } catch (error) {
      // A browser that threw may be broken beyond this call; the next use starts a fresh one.
      await this.close(key);
      throw error;
    } finally {
      slot.busy--;
      slot.lastUsed = ++this.clock;
    }
  }

  private async evictIfNeeded(): Promise<void> {
    const idle = [...this.slots.entries()]
      .filter(([, slot]) => slot.session && slot.busy === 0)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);

    while (this.openCount >= this.options.max && idle.length > 0) {
      const [key] = idle.shift()!;
      await this.close(key);
    }
  }
}
