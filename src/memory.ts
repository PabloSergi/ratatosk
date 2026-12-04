import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * What a robot has already seen.
 *
 * The same posting is written once and then reposted for weeks: a bot pushes it every ten minutes, a
 * job board keeps it at the top of page one, a channel bumps it every night. A robot without a memory
 * returns it every single time, and by the end of a week the table is a thousand copies of the same
 * eleven vacancies with nothing to tell them apart.
 *
 * So a robot may remember. Each row gets an identity — its link, or a fingerprint of its text when
 * there is no link — and a row already known is not returned again: its last-seen time is moved
 * forward and how many times it has appeared goes up. What comes back from a run is what is new,
 * which is what anybody downstream actually wanted.
 *
 * The memory is a file per robot, and it forgets: a key nobody has seen for a long time is dropped,
 * because a posting that vanished for two months and came back is news again.
 */
export interface Remember {
  /** Which column identifies a row. Absent means "fingerprint the whole of it". */
  by?: string;
  /** How long a key is kept after it was last seen, in days. */
  days?: number;
  /**
   * Hand the same thing over again after this many days, even though it never went away.
   *
   * `days` cannot do this and it is worth being clear why: it counts from the last sighting, and a
   * posting that is reposted every morning is sighted every morning, so its key never ages out — not
   * in thirty days, not in seven. That is right for a board, where a listing that is still up is the
   * same listing and nobody wants it twice.
   *
   * It is wrong wherever what we feed strips a posting out after a few days of its own: the advert is
   * still there, the reposter is still reposting it, and our side quietly has nothing. So this is the
   * other clock — not "when did we last see it" but "when did we last pass it on".
   */
  again?: number;
  /**
   * Hand a known row over again when one of these columns has changed.
   *
   * The identity says which posting this is; it says nothing about what the posting says now. A flat
   * keeps its id while the owner drops the price, corrects three bedrooms to two and photographs it
   * again — and a memory that only asks "have I seen this id" hands over the first version and then
   * stays quiet for as long as the advert is up, so whatever we feed goes on showing the old price for
   * months. Naming the columns that matter makes a change news, and only a change: a column that moves
   * on its own (a bump time, a view count) does not belong here, or every run would be news.
   *
   * On a walk into rows, name columns the list itself carries: whether a row is worth opening again is
   * decided before it is opened.
   */
  watch?: string[];
  /**
   * What a run returns. "new" is the point of remembering at all; "all" keeps every row and only
   * counts the repeats, for somebody who wants the whole picture every time.
   */
  mode?: 'new' | 'all';
  /**
   * Hand over WITH these other scrapers: a name they all share.
   *
   * For several scrapers deliberately pointed at one pool of postings from different angles — a
   * subreddit read directly, and the same subreddit caught again by a search across all of Reddit.
   * The first of them to meet a posting passes it on; the rest see it is spoken for. Each still
   * keeps its own memory: "have I seen this" and "has anybody handed this on" are different
   * questions. See together.ts.
   */
  with?: string;
}

export interface Seen {
  firstSeen: string;
  lastSeen: string;
  times: number;
  /** When it was last handed over. Absent on rows remembered before this was kept: they were handed
   *  over when they were first seen, which is what firstSeen says. */
  handedAt?: string;
  /** A fingerprint of the watched columns as they were last met. See `Remember.watch`. */
  sum?: string;
}

export type Row = Record<string, string | null>;

const DEFAULT_DAYS = 30;

/** Column names that mean "the address of this thing", in the languages people build scrapers in. */
const LINK_NAMES = ['link', 'url', 'href', 'ссылка', 'enlace', 'lien', 'länk', 'odkaz'];

/**
 * How much text has to be left after dropping a trailing scrap for the drop to be safe. Below this,
 * the last word is not a bump — it is what distinguishes one row from the next.
 */
const ENOUGH_WITHOUT_THE_TAIL = 40;

/** …and the ones that mean "when", which change on their own and so cannot identify anything. */
const WHEN_NAMES = /date|time|seen|дата|время|fecha|hora|datum|zeit/i;

/**
 * How much of a message its identity is taken from. Long enough that two different postings rarely
 * share it, short enough that a bump appended to the end changes nothing.
 */
const HEAD = Number(process.env['RATATOSK_IDENTITY_HEAD'] ?? 200);

export function memoryFileFor(userId: string, robot: string): string {
  const safe = robot.replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
  return join(process.env['RATATOSK_MEMORY'] ?? 'memory', userId, `${safe}.json`);
}

/**
 * The identity of a row.
 *
 * A link is the honest key when there is one: the same posting keeps its address. Without one, the
 * text is fingerprinted — but normalised first, because a reposted advertisement is never quite
 * identical: emoji get swapped, spacing changes, someone appends "UP" or "still open" to bump it.
 *
 * So the fingerprint is taken from the BEGINNING of the normalised text, not the whole of it. A bump
 * is appended, an edit is usually appended, and what somebody wrote first is what identifies their
 * posting. The cost of this is honest and worth saying: two different postings that open with the same
 * long template — the same agency's boilerplate, say — are read as one. A source like that wants an
 * explicit column as its identity instead.
 */
export function identity(row: Row, by?: string): string | undefined {
  return key(row, by, true);
}

/**
 * The identity of a row within ONE run, where a bump cannot have happened.
 *
 * The difference matters and it is not a detail. Between runs, "…оплата 60% UP" and "…оплата 60%" are
 * one posting somebody pushed back to the top. Within a single walk, nobody bumped anything in the
 * three seconds between page one and page two — so two rows that differ by their last word are two
 * rows, and merging them loses one. "Room 1" and "Room 2" is the whole of the argument.
 *
 * `by` is the scraper's own word about what identifies its rows, and it is obeyed here for the same
 * reason it is obeyed between runs: a board may give several genuinely different openings one shared
 * address. One did — three roles all pointing at a page's "other roles" anchor — and the walk
 * collapsed them into one, leaving a count where two vacancies had been.
 */
export function sameRowInThisRun(row: Row, by?: string): string | undefined {
  return key(row, by, false);
}

function key(row: Row, by: string | undefined, stripBumps: boolean): string | undefined {
  if (by) {
    const value = row[by];
    return value ? `k:${value.trim().toLowerCase()}` : undefined;
  }

  // Column names are chosen by whoever built the scraper, in whatever language they think in. A link
  // is the honest identity of a row whether the column is called "link" or "enlace"; anything not
  // guessed here can be named outright with `by`.
  const link = LINK_NAMES.map((name) => row[name]).find((value) => typeof value === 'string' && value !== '');
  if (typeof link === 'string' && /^https?:\/\//.test(link)) return `k:${link.trim().toLowerCase()}`;

  const text = Object.entries(row)
    // Same reason: a timestamp is not part of what a posting IS, in any language.
    .filter(([name]) => !WHEN_NAMES.test(name))
    .map(([, value]) => (typeof value === 'string' ? value : ''))
    .join(' ')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

  // A bump is a scrap on the end — "up" in any language, a repeated emoji already stripped above. One
  // or two characters trailing the text carry no meaning on a real posting and must not make a repost
  // look like news.
  //
  // …but only on a real posting. On a short row the last word is most of what the row says: "Room 1"
  // and "Room 2" differ by exactly the scrap this would throw away, and throwing it away merges two
  // rows into one and loses one of them for good. So the tail is only ignored when there is a body
  // left that is worth identifying.
  const trimmed = text.replace(/(?:\s+\S{1,2})+$/u, '').trim();
  const body = stripBumps && trimmed.length >= ENOUGH_WITHOUT_THE_TAIL ? trimmed : text;

  if (body.length < 12) return undefined; // too little to be an identity; treat it as always new
  return `h:${createHash('sha256').update(body.slice(0, HEAD)).digest('hex').slice(0, 24)}`;
}

/**
 * The identity of a Telegram message.
 *
 * A message carries its own address — a link and a number — and both address the MESSAGE. The same
 * advert posted again tomorrow is a different message at a different address, so a memory keyed on one
 * lets a channel that reposts every morning through every morning, and by Friday the table holds the
 * same eleven jobs five times over. A link is the honest key on a job board, where a posting keeps its
 * address; in a channel it is the opposite of one.
 *
 * What a post IS, is what it says. So it is identified by its text, with the same normalising and the
 * same tolerance for a bump on the end as anywhere else, and by nothing else about it. A scraper that
 * names its own column with `by` is still obeyed: that is somebody saying they know better about their
 * own source, which they may well.
 */
export function identityOfMessage(row: Row, by?: string): string | undefined {
  if (by) return identity(row, by);
  const text = row['text'];
  return typeof text === 'string' && text !== '' ? key({ text }, undefined, true) : identity(row);
}

/**
 * What the scraper has stopped seeing.
 *
 * A board answers "here is everything that is up right now", and the interesting half of that is what
 * is NOT in it any more: a flat that has been let, an advert that was taken down. Nobody has to open
 * anything to know it — the memory already holds when each row was last met, so a row whose last
 * sighting is older than the last completed pass simply was not in that pass.
 *
 * Only rows identified by a named column can be reported this way. A row identified by a fingerprint
 * of its own text has no id to hand back, and inventing one would be worse than saying nothing.
 */
export function vanished(
  memory: Record<string, Seen>,
  since: string,
): Array<{ id: string; lastSeen: string; times: number }> {
  const boundary = Date.parse(since);
  const gone = [];
  for (const [key, seen] of Object.entries(memory)) {
    if (!key.startsWith('k:')) continue;
    if (Date.parse(seen.lastSeen) >= boundary) continue;
    gone.push({ id: key.slice(2), lastSeen: seen.lastSeen, times: seen.times });
  }
  return gone.sort((one, other) => one.lastSeen.localeCompare(other.lastSeen));
}

export async function readMemory(file: string): Promise<Record<string, Seen>> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Record<string, Seen>;
  } catch {
    return {};
  }
}

export async function writeMemory(file: string, memory: Record<string, Seen>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.writing`;
  await writeFile(temporary, `${JSON.stringify(memory)}\n`, 'utf8');
  await rename(temporary, file);
}

/** The fingerprint of what a row says in the columns being watched, or nothing when none are. */
export function sumOf(row: Row, watch: string[] | undefined): string | undefined {
  if (!watch?.length) return undefined;
  const said = watch.map((name) => row[name]?.trim() ?? null);
  return createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 16);
}

/**
 * Whether a remembered row says something different now.
 *
 * A row remembered before anything was watched has no fingerprint to compare with, and it is not
 * called changed: turning `watch` on would otherwise hand a whole board over again in one run. Its
 * fingerprint is taken this time, and the next change is news.
 */
export function hasChanged(seen: Seen, row: Row, watch: string[] | undefined): boolean {
  const sum = sumOf(row, watch);
  return sum !== undefined && seen.sum !== undefined && seen.sum !== sum;
}

export interface Sighting {
  /** Rows that were not in the memory, or say something new. What a run should hand on. */
  fresh: Row[];
  /** Of those, the ones that were known and have changed. */
  changed: Row[];
  /** …and the ones that were known and had been missing: see `goneSince` on `meet`. */
  returned: Row[];
  /** …and the ones that never went away, whose turn to be handed over again came round: see `again`. */
  renewed: Row[];
  /** Rows that were, with how long ago each was first met. */
  repeated: Array<{ row: Row; firstSeen: string; times: number }>;
  memory: Record<string, Seen>;
  forgotten: number;
}

/**
 * Meet a run's rows against what the robot remembers, and move the memory forward.
 *
 * Nothing here decides what a run returns — that is the caller's business, because "only what is new"
 * and "everything, with the repeats marked" are both legitimate and different jobs.
 */
export function meet(
  rows: Row[],
  memory: Record<string, Seen>,
  rule: Remember = {},
  now = new Date(),
  /** What identifies a row here. A page walk is identified by its links; a channel, by what was said. */
  identify: (row: Row, by?: string) => string | undefined = identity,
  /**
   * Where the last finished pass began, for a scraper that says what has left its source.
   *
   * A row that pass did not meet has been reported gone, and whoever reads us has taken it down. If
   * it turns up again, it is news: a posting the walk missed once — the board shifted under the pager —
   * or one put back up. Without this it was "seen before" and never handed over again, and a catalogue
   * of flats lost half of what was still up, a few hundred a day for three weeks.
   */
  goneSince?: string,
): Sighting {
  const stamp = now.toISOString();
  const boundary = goneSince ? Date.parse(goneSince) : undefined;
  const fresh: Row[] = [];
  const changed: Row[] = [];
  const returned: Row[] = [];
  const renewed: Row[] = [];
  const repeated: Array<{ row: Row; firstSeen: string; times: number }> = [];
  const next: Record<string, Seen> = { ...memory };

  for (const row of rows) {
    const key = identify(row, rule.by);
    if (!key) {
      fresh.push(row); // nothing to remember it by, so it can only ever be new
      continue;
    }

    const sum = sumOf(row, rule.watch);
    const known = next[key];
    if (known) {
      const handedAt = known.handedAt ?? known.firstSeen;
      const dueAgain =
        rule.again !== undefined &&
        now.getTime() - new Date(handedAt).getTime() >= rule.again * 24 * 60 * 60 * 1000;
      const different = hasChanged(known, row, rule.watch);
      const back = boundary !== undefined && Date.parse(known.lastSeen) < boundary;
      const news = dueAgain || different || back;

      next[key] = {
        firstSeen: known.firstSeen,
        lastSeen: stamp,
        times: known.times + 1,
        handedAt: news ? stamp : handedAt,
        ...(sum ? { sum } : {}),
      };
      if (different) changed.push(row);
      else if (back) returned.push(row);
      else if (dueAgain) renewed.push(row);
      if (news) fresh.push(row);
      else repeated.push({ row, firstSeen: known.firstSeen, times: known.times + 1 });
      continue;
    }

    next[key] = { firstSeen: stamp, lastSeen: stamp, times: 1, handedAt: stamp, ...(sum ? { sum } : {}) };
    fresh.push(row);
  }

  // Forgetting matters as much as remembering: a posting that disappeared for two months and came
  // back is news, and a memory that only grows eventually costs more than the scraping.
  const keepAfter = now.getTime() - (rule.days ?? DEFAULT_DAYS) * 24 * 60 * 60 * 1000;
  let forgotten = 0;
  for (const [key, seen] of Object.entries(next)) {
    if (new Date(seen.lastSeen).getTime() < keepAfter) {
      delete next[key];
      forgotten++;
    }
  }

  return { fresh, changed, returned, renewed, repeated, memory: next, forgotten };
}
