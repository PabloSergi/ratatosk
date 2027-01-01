import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

import { chromium } from 'patchright';

import { BrowserPool } from '../src/browsers.js';
import { openBrowser } from '../src/drivers/patchright.js';

/**
 * The browser outliving the code.
 *
 * This is the whole reason the host exists: a check passed by a person lives in the running browser,
 * and a deploy must not cost it. So a run joins a browser that is already there and leaves it running
 * — and the test for that is that the second run finds the browser the first one used, started at the
 * same moment, rather than a fresh one.
 */
const PORT = 5714;

test('a run borrows the browser and gives it back still running', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'ratatosk-host-'));
  const host = spawn(process.execPath, [resolve('dist/browser-host.js')], {
    env: { ...process.env, RATATOSK_BROWSER_HOST_PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const where = `http://127.0.0.1:${PORT}`;
  type Listed = { profileDir: string; since: string; pages: number; port: number };
  const browsers = async (): Promise<Listed[]> =>
    ((await (await fetch(`${where}/browsers`)).json()) as { browsers: Listed[] }).browsers;

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const up = await fetch(`${where}/browsers`).then(() => true).catch(() => false);
      if (up) break;
      await new Promise((ready) => setTimeout(ready, 100));
    }

    process.env['RATATOSK_BROWSER_HOST'] = where;

    const first = await openBrowser({ profileDir: profile });
    await first.page.goto('data:text/html,<title>one</title>');
    expect(await first.page.evaluate<string>('() => document.title')).toBe('one');

    const started = (await browsers())[0]!;
    expect(started.profileDir).toBe(profile);

    await first.close();

    // Still up, and still the same browser: the whole point is that nothing about it restarted.
    const between = await browsers();
    expect(between).toHaveLength(1);
    expect(between[0]!.since).toBe(started.since);

    const second = await openBrowser({ profileDir: profile });
    await second.page.goto('data:text/html,<title>two</title>');
    expect(await second.page.evaluate<string>('() => document.title')).toBe('two');
    expect((await browsers())[0]!.since).toBe(started.since);
    await second.close();

    // The callers are in another container, and a debugging port on loopback is a port they cannot
    // reach — which cost nothing visible: every run simply started a browser of its own and the
    // service sat there looking healthy. So the port is checked from an address that is not loopback.
    const outside = Object.values(networkInterfaces())
      .flat()
      .find((card) => card && card.family === 'IPv4' && !card.internal)?.address;
    if (outside) {
      const version = await fetch(`http://${outside}:${started.port}/json/version`).then(
        (answer) => answer.ok,
        () => false,
      );
      expect(version, 'the browser answers the devtools protocol from off the loopback').toBe(true);
    }

    await fetch(`${where}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileDir: profile }),
    });
    expect(await browsers()).toHaveLength(0);
  } finally {
    delete process.env['RATATOSK_BROWSER_HOST'];
    host.kill();
    rmSync(profile, { recursive: true, force: true });
  }
});

type Listed = { profileDir: string; since: string; pages: number; port: number };

/** A host of its own for one test, and everything put away afterwards whatever happened. */
async function withHost(port: number, work: (profile: string, listed: () => Promise<Listed>) => Promise<void>): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'ratatosk-host-'));
  const where = `http://127.0.0.1:${port}`;
  const host = spawn(process.execPath, [resolve('dist/browser-host.js')], {
    env: { ...process.env, RATATOSK_BROWSER_HOST_PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  const listed = async (): Promise<Listed> =>
    ((await (await fetch(`${where}/browsers`)).json()) as { browsers: Listed[] }).browsers[0]!;
  try {
    await expect.poll(() => fetch(`${where}/browsers`).then(() => true, () => false)).toBe(true);
    process.env['RATATOSK_BROWSER_HOST'] = where;
    await work(profile, listed);
  } finally {
    delete process.env['RATATOSK_BROWSER_HOST'];
    const gone = new Promise((exited) => host.once('exit', exited));
    host.kill();
    await gone;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('a page closed from outside between two runs does not break the hand', async () => {
  await withHost(5715, async (profile, listed) => {
    const pool = new BrowserPool({ max: 1, profileDir: () => profile, open: (profileDir) => openBrowser({ profileDir }) });
    // The way a run ends when its page will not open: with a verdict, not with an exception.
    const run = (title: string): Promise<string> =>
      pool.use('hand', async ({ page }) => {
        try {
          await page.goto(`data:text/html,<title>${title}</title>`);
          return await page.evaluate<string>('() => document.title');
        } catch (error) {
          return `broken: ${(error as Error).message.split('\n')[0]}`;
        }
      });

    expect(await run('one')).toBe('one');

    const outsider = await chromium.connectOverCDP(`http://127.0.0.1:${(await listed()).port}`);
    const victim = outsider.contexts()[0]!.pages().find((page) => page.url().includes('one'))!;
    await victim.close();
    await outsider.close();

    expect(await run('two')).toBe('two');
    await pool.closeAll();
  });
});

test('pages being driven survive any number of newcomers', async () => {
  await withHost(5716, async (profile, listed) => {
    const sessions = [];
    for (let n = 0; n < 7; n += 1) {
      const session = await openBrowser({ profileDir: profile });
      await session.page.goto(`data:text/html,<title>${n}</title>`);
      sessions.push(session);
    }
    for (const [n, session] of sessions.entries()) {
      expect(await session.page.evaluate<string>('() => document.title')).toBe(String(n));
    }
    const { since } = await listed();
    for (const session of sessions) await session.close();
    // And the browser is still there once they have all gone.
    expect((await listed()).since).toBe(since);
    expect((await listed()).pages).toBe(1);
  });
});

test('a page whose driver was killed is closed without waiting for anyone', async () => {
  await withHost(5717, async (profile, listed) => {
    const driver = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { openBrowser } = await import(${JSON.stringify(pathToFileURL(resolve('dist/drivers/patchright.js')).href)});
         await openBrowser({ profileDir: ${JSON.stringify(profile)} });
         console.log('open');
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      await new Promise((opened, failed) => {
        driver.stdout.once('data', opened);
        driver.once('exit', (code) => failed(new Error(`the driver ended with ${code} before opening a page`)));
      });
      expect((await listed()).pages).toBe(2);
      driver.kill('SIGKILL');
      await expect.poll(async () => (await listed()).pages).toBe(1);
    } finally {
      driver.kill('SIGKILL');
    }
  });
});
