import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * What each robot did, kept.
 *
 * The product's whole claim is that a robot says when it breaks — and a claim like that is worth
 * nothing without a memory. One run returning eleven rows means nothing; eleven where yesterday there
 * were four hundred means the site changed under it. So every run leaves a line, and the interface can
 * show a robot's life rather than its last second.
 *
 * A file of JSON lines per account: appending is one syscall, reading is a tail, and there is no
 * database to run, back up or migrate for what is essentially a logbook.
 */
export interface Run {
  at: string;
  robot: string;
  kind: 'run' | 'build' | 'repair';
  status: 'ok' | 'empty' | 'broken';
  rows: number;
  pages?: number;
  ms: number;
  why?: string;
  proxy?: string;
  /** A door meant for a person, not a broken selector — the two need different answers. */
  door?: boolean;
  /** Nothing new, rather than nothing at all: the scraper worked and had already handed it over. */
  quiet?: boolean;
  /** A look at the first page or two between full walks, so "two rows" is not read as a collapse. */
  quick?: boolean;
}

/** How many lines a file keeps. Old enough to show a trend, small enough to read in one gulp. */
const KEEP = Number(process.env['RATATOSK_HISTORY_KEEP'] ?? 2000);

/**
 * …and how many of them belong to one robot, which is the number that actually matters.
 *
 * One file holds every robot in the account, so a flat cap is shared out by how often each one runs:
 * two hundred robots on ten-minute schedules fill two thousand lines in an hour, and "every run this
 * scraper has had" becomes the last six. Worse, a robot that ran this morning drops out of the file
 * entirely and the page says it has never run at all. So the cap is per robot — the file grows with
 * the account instead of eating it.
 */
const KEEP_PER_ROBOT = Number(process.env['RATATOSK_HISTORY_PER_ROBOT'] ?? 60);

/**
 * How long a source may hand over nothing before that is worth a person's attention.
 *
 * A run that reached the source and found nothing for us is not a failure: a channel posts four
 * messages and none is a vacancy, a board has the same twenty topics it had an hour ago. Counting
 * each of those as "needs looking at" is how a page of two hundred healthy sources turns into a wall
 * of red, and how a person learns to ignore the colour. Silence only means something when it lasts.
 *
 * Two weeks, because that is what the sources measure: across ten Telegram channels watched for this,
 * a vacancy appears every few weeks and the chatter in between is not one. Three days called every
 * one of them broken.
 */
const SILENCE_MS = Number(process.env['RATATOSK_SILENCE_DAYS'] ?? 14) * 24 * 60 * 60 * 1000;

export function historyFileFor(userId: string): string {
  return join(process.env['RATATOSK_HISTORY'] ?? 'history', `${userId}.jsonl`);
}

/**
 * Carry a scraper's past over to its new name.
 *
 * History is a log of lines, each naming the scraper it belongs to, so a rename that ignores it leaves
 * the story behind under a name nothing points at any more. The file is rewritten once, in place.
 */
export function renameInHistory(file: string, from: string, to: string): Promise<number> {
  // Read and rewrite in one turn, so a run finishing meanwhile does not lose its line.
  return inTurn(file, () => renameNow(file, from, to));
}

async function renameNow(file: string, from: string, to: string): Promise<number> {
  let lines: string[];
  try {
    lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return 0;
  }

  let moved = 0;
  const next = lines.map((line) => {
    const run = parse(line);
    if (!run || run.robot !== from) return line;
    moved++;
    return JSON.stringify({ ...run, robot: to });
  });

  if (moved > 0) {
    const temporary = `${file}.${process.pid}.${Date.now()}.writing`;
    await writeFile(temporary, `${next.join('\n')}\n`, 'utf8');
    await rename(temporary, file);
  }
  return moved;
}

export async function remember(file: string, run: Run): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await inTurn(file, () => appendFile(file, `${JSON.stringify(run)}\n`, 'utf8'));
  // Keeping the logbook short is housekeeping: a run that scraped its rows must not be lost because
  // the tidying after it stumbled. It used to throw here, and the rows of that run were not kept.
  await inTurn(file, () => trimIfDue(file)).catch(() => undefined);
}

/**
 * Writes to one file go one at a time.
 *
 * Several hands run at once and every run ends in remember(). With the file past its cap (it always
 * is: the cap is per robot) each of them rewrote the whole file through the same temporary name; when
 * two met, the second rename found nothing to rename and the run failed — one in eight Telegram runs
 * on 4.12, and every failed run is ten minutes in which a busy group's messages scroll past the last
 * hundred. A line appended while another hand was rewriting was lost as well. So: appends and
 * rewrites queue per file, and the rewrite happens at most every few minutes.
 */
const turns = new Map<string, Promise<unknown>>();

function inTurn<T>(file: string, job: () => Promise<T>): Promise<T> {
  const mine = (turns.get(file) ?? Promise.resolve()).catch(() => undefined).then(job);
  turns.set(file, mine.catch(() => undefined));
  return mine;
}

const TRIM_EVERY_MS = Number(process.env['RATATOSK_HISTORY_TRIM_EVERY_MS'] ?? 5 * 60 * 1000);
const trimmedAt = new Map<string, number>();

async function trimIfDue(file: string): Promise<void> {
  if (Date.now() - (trimmedAt.get(file) ?? 0) < TRIM_EVERY_MS) return;
  if (await trim(file)) trimmedAt.set(file, Date.now());
}

/**
 * The most recent runs, newest first. A robot name narrows it to one robot's own story.
 */
export async function recent(
  file: string,
  options: { robot?: string; robots?: ReadonlySet<string>; limit?: number } = {},
): Promise<Run[]> {
  const limit = options.limit ?? 100;
  let lines: string[];
  try {
    lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }

  const runs: Run[] = [];
  for (let index = lines.length - 1; index >= 0 && runs.length < limit; index--) {
    const run = parse(lines[index]!);
    if (!run) continue;
    if (options.robot && run.robot !== options.robot) continue;
    if (options.robots && !options.robots.has(run.robot)) continue;
    runs.push(run);
  }
  return runs;
}

/**
 * A one-line verdict per robot: how it is now, and whether that is new.
 *
 * This is what an operator actually asks — not "what happened at 04:12" but "which of my fourteen
 * robots is in trouble, and since when".
 */
export interface Standing {
  robot: string;
  /**
   * How it is. A quiet run — one that found rows and had handed them all over before — counts as ok:
   * it is what a scraper with a memory does most days, and calling it empty makes a person start
   * every morning by dismissing fifteen false alarms.
   */
  status: Run['status'];
  at: string;
  rows: number;
  /** How many runs in a row have ended this way. A single bad run is noise; five are a verdict. */
  inARow: number;
  why?: string;
  door?: boolean;
  /** It is ok because nothing new came, not because rows came. Worth saying on the card. */
  quiet?: boolean;
}

/**
 * @param gaveAt When each robot last handed something over, for whoever knows it better than this
 * file does — the kept results outlive the journal, and a source that delivered yesterday must not
 * read as silent just because the journal no longer goes back that far.
 */
export async function standing(file: string, gaveAt?: ReadonlyMap<string, string>): Promise<Standing[]> {
  const runs = await recent(file, { limit: KEEP });
  const byRobot = new Map<string, { now: Standing; streak: boolean }>();
  /** When each robot last handed something over — the measure of whether its silence means anything. */
  const lastGave = new Map<string, string>();

  // Newest first: the first line for a robot is how it is now, and the ones after it extend the streak
  // until one of them disagrees. After that the older runs are history, not the present state.
  for (const run of runs) {
    if (run.kind === 'build') continue; // a build is not how the scraper is doing

    // A quiet run is a working scraper with nothing new to say. Judged as itself it would read as
    // empty, and a streak of them as broken — which is what happens to every scraper that remembers,
    // every day, until nobody reads the warnings any more.
    const status = run.quiet ? 'ok' : run.status;
    const seen = byRobot.get(run.robot);
    // Newest first, so the first run that handed something over is the last time it did.
    if (run.rows > 0 && !lastGave.has(run.robot)) lastGave.set(run.robot, run.at);
    if (!seen) {
      byRobot.set(run.robot, {
        now: {
          robot: run.robot,
          status,
          at: run.at,
          rows: run.rows,
          inARow: 1,
          ...(run.why ? { why: run.why } : {}),
          ...(run.door ? { door: true } : {}),
          ...(run.quiet ? { quiet: true } : {}),
        },
        streak: true,
      });
      continue;
    }
    if (!seen.streak) continue;
    if (status === seen.now.status) seen.now.inARow++;
    else seen.streak = false;
  }

  // A source that found nothing for us is only worth a person's attention once it has been finding
  // nothing for days. Until then it reads as what it is: working, with nothing to say.
  for (const entry of byRobot.values()) {
    const gave = lastGave.get(entry.now.robot) ?? gaveAt?.get(entry.now.robot);
    if (entry.now.status !== 'empty' || !gave) continue;
    if (Date.parse(entry.now.at) - Date.parse(gave) < SILENCE_MS) {
      entry.now.status = 'ok';
      entry.now.quiet = true;
    }
  }

  return [...byRobot.values()].map((entry) => entry.now).sort((left, right) => right.at.localeCompare(left.at));
}

function parse(line: string): Run | undefined {
  try {
    return JSON.parse(line) as Run;
  } catch {
    return undefined;
  }
}

/**
 * Keep the file from growing forever. Rewriting the tail is cheap at this size and needs no rotation
 * scheme, no cron and nothing to configure.
 */
async function trim(file: string): Promise<boolean> {
  const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  if (lines.length <= KEEP * 1.5) return false;

  // Each robot keeps its own last runs, so a busy one cannot push a quiet one out of the file.
  const perRobot = new Map<string, number>();
  const keep = new Set<number>();
  for (let index = lines.length - 1; index >= 0; index--) {
    const run = parse(lines[index]!);
    const robot = run?.robot ?? '';
    const had = perRobot.get(robot) ?? 0;
    if (had >= KEEP_PER_ROBOT) continue;
    perRobot.set(robot, had + 1);
    keep.add(index);
  }

  const next = lines.filter((_, index) => keep.has(index));
  if (next.length === lines.length) return false;
  // A name of its own: the web service writes this file too, and two writers must not share a name.
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.trimming`;
  await writeFile(temporary, `${next.join('\n')}\n`, 'utf8');
  await rename(temporary, file);
  return true;
}
