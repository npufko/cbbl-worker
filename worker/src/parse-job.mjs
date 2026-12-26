// Runs on GitHub Actions (public worker repo): download demo from a presigned/public URL, parse, POST results.
// Demos stream to the runner's disk and are deleted with the runner — never stored anywhere else.
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { postClip } from './discord-clip.mjs';
import { eventPayload, main, mask, safeError } from './log-safety.mjs';

const run = promisify(execFile);
const { CBBL_URL, WORKER_SECRET, ALLOWED_HOSTS, DISCORD_MATCHES_WEBHOOK, TRACKED_STEAM_IDS } = process.env;
// From the event file, not env (see log-safety.mjs). The presigned URL is a short-lived bearer link.
const { docId: DOC_ID, url: DEMO_URL, demo: DEMO_NAME } = eventPayload();
mask(DEMO_URL);
const tracked = new Set((TRACKED_STEAM_IDS ?? '').split(',').map((x) => mask(x.trim())).filter(Boolean));
if (!DOC_ID || !DEMO_URL || !CBBL_URL || !WORKER_SECRET) throw new Error('missing env');

/** Up to three goes, 5 and 15 seconds apart. */
async function tries(go) {
  for (const wait of [5, 15, 0]) {
    try { return await go(); } catch (e) {
      if (e.final || !wait) throw e;
      console.error(`${safeError(e)}; again in ${wait}s`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

/** Tells cbbl why this demo was not read: /admin shows it, and the demo is offered again at the next check. */
const failed = (why) => fetch(`${CBBL_URL}/api/ingest/parsed`, {
  method: 'POST', headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ docId: DOC_ID, demo: DEMO_NAME || new URL(DEMO_URL).pathname.split('/').pop(), error: why.slice(0, 300) }), signal: AbortSignal.timeout(30_000),
}).then((r) => console.error(`told cbbl: ${r.status}`), (e) => console.error(`could not tell cbbl: ${safeError(e)}`));

main(() => job().catch(async (e) => { await failed(safeError(e)); throw e; }));

async function job() {
  // Defence in depth: the site already allowlists hosts, but the worker re-checks before fetching anything.
  const host = new URL(DEMO_URL).hostname;
  const allowed = (ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  if (!allowed.some((h) => host === h || host.endsWith(`.${h}`))) throw new Error(`host not allowed: ${host}`);

  // FACEIT presigned links are S3-style and short-lived (observed X-Amz-Expires=299). Starting the download
  // before expiry is enough; an expired link exits cleanly and the extension re-mints on its next poll.
  const q = new URL(DEMO_URL).searchParams;
  const signedAt = q.get('X-Amz-Date'), ttl = Number(q.get('X-Amz-Expires'));
  if (signedAt && ttl) {
    const t = Date.UTC(+signedAt.slice(0, 4), +signedAt.slice(4, 6) - 1, +signedAt.slice(6, 8), +signedAt.slice(9, 11), +signedAt.slice(11, 13), +signedAt.slice(13, 15));
    const left = Math.round((t + ttl * 1000 - Date.now()) / 1000);
    console.log(`link expires in ${left}s`);
    if (left <= 5) { throw new Error('the link ran out before the download started'); }
  }

  await tries(async () => {
    const res = await fetch(DEMO_URL, { signal: AbortSignal.timeout(5 * 60_000) });
    if (!res.ok || !res.body) throw Object.assign(new Error(`download ${res.status}`), { final: res.status >= 400 && res.status < 500 }); // refused or expired: asking again is no use
    await pipeline(Readable.fromWeb(res.body), createWriteStream('demo.bin'));
  });
  console.log(`downloaded ${(await stat('demo.bin')).size} bytes`);

  const { stderr } = await run('./cbbl-parse', ['--in', 'demo.bin', '--out', 'map.json'], { maxBuffer: 64 << 20 });
  if (/parse ended early/.test(stderr)) console.error('the demo ends early: only the rounds before that were read');
  const map = JSON.parse(await readFile('map.json', 'utf8'));

  // Round-count mismatches against the FACEIT score are the one cross-check failure that needs the
  // demo to explain it (knife round? a trailing post-match round?). Print enough to tell them apart.
  {
    const r = map.rounds ?? [];
    const tally = r.reduce((acc, x) => ((acc[x.winner ?? '?'] = (acc[x.winner ?? '?'] ?? 0) + 1), acc), {});
    const brief = (x) => `n=${x.n} ${x.winner ?? '?'} reason=${x.reason} kills=${(x.kills ?? []).length} equip=[${x.equip ?? ''}]`;
    console.log(`parsed ${map.map}: ${r.length} rounds, winners ${JSON.stringify(tally)}, tickrate ${map.tickrate}, restarts ${map.restarts ?? '?'}`);
    for (const x of r.slice(0, 2)) console.log(`  first  ${brief(x)}`);
    for (const x of r.slice(-2)) console.log(`  last   ${brief(x)}`);
  }

  // Safe to send twice: cbbl stores a parsed map by its match and demo.
  const post = await tries(async () => {
    const r = await fetch(`${CBBL_URL}/api/ingest/parsed`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
    // `demo` names which of the match's demos this was: a Bo3 has one per map.
    body: JSON.stringify({ docId: DOC_ID, maps: [map], demo: DEMO_NAME || new URL(DEMO_URL).pathname.split('/').pop() }),
    signal: AbortSignal.timeout(60_000),
    });
    if (r.status >= 500) throw new Error(`cbbl ${r.status}`);
    return r;
  });
  console.log(`cbbl responded ${post.status}`);
  if (!post.ok) process.exit(1);
  const { firstParse } = await post.json().catch(() => ({ firstParse: false }));

  // ---- Play of the match: best highlight among tracked players (falls back to the match's best) ----
  if (firstParse && DISCORD_MATCHES_WEBHOOK) {
    try {
      const { stdout } = await run('./cbbl-highlight', ['--in', 'demo.bin', '--list'], { maxBuffer: 16 << 20 });
      const all = JSON.parse(stdout);
      const pick = all.find((h) => tracked.has(h.steamId)) ?? all[0];
      if (pick) {
        // Only the clip needs ffmpeg, so it is installed here: the match is already on the site by now.
        await run('sh', ['-c', 'command -v ffmpeg || (sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg)'], { maxBuffer: 16 << 20 });
        await run('./cbbl-highlight', ['--in', 'demo.bin', '--steam', pick.steamId, '--out', 'highlight.mp4']);
        const secs = Math.round((pick.toTick - pick.fromTick) / (map.tickrate || 64));
        await postClip(DISCORD_MATCHES_WEBHOOK, 'highlight.mp4', `**${pick.name.replace(/[\\_*~`|>[\]]/g, '\\$&')}** · ${pick.label} · round ${pick.round} · ${secs}s`);
        console.log(`posted highlight: ${pick.label}`); // no player names in the public log
      }
    } catch (e) {
      // A clip is a bonus: never fail the parse job because of it.
      console.error(`highlight skipped: ${safeError(e)}`);
    }
  }
}
