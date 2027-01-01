/**
 * Which of a browser's pages nobody is driving.
 *
 * Age alone does not say. A worker's hand opens one page and keeps it for days, so the oldest page in
 * the browser is as likely to be the busiest as the most forgotten — and closing by age killed hands
 * that were working while the leaks behind them stayed. So a page is asked about, not guessed at:
 * whoever drives one holds a claim on it (see /claim in browser-host.ts), and only the unclaimed are
 * up for closing.
 */
export interface OpenPage<P> {
  page: P;
  /** Somebody on the other end of the wire says this one is theirs, and is still there to say it. */
  claimed: boolean;
  /** The page the browser came up with. Closing a browser's last page ends the browser. */
  home: boolean;
  openedAt: number;
}

/** A page is opened first and claimed a moment later; until then it is new, not abandoned. */
export const GRACE_MS = 30_000;

/** The pages to close to get back within the budget, oldest first. `pages` come in creation order. */
export function leftovers<P>(pages: Array<OpenPage<P>>, budget: number, now: number): P[] {
  const over = pages.length - budget;
  if (over <= 0) return [];
  return pages
    .filter((one) => !one.claimed && !one.home && now - one.openedAt > GRACE_MS)
    .slice(0, over)
    .map((one) => one.page);
}
