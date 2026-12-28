// Runs on GitHub Actions (public worker repo), dispatched by cbbl's LAN sync with the Drive files of one map: download
// them, parse them together, POST the result to /api/ingest/lan. A download costs the organiser's quota, so a demo that
// was not read well is kept in this repo's Actions cache (a week at most, see lan-parse.yml) and the next try starts from it.
import { execFile } from 'node:child_process';
import { appendFileSync, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { googleToken } from './google-sign-in.mjs';
import { eventPayload, safeError } from './log-safety.mjs';

const run = promisify(execFile);
const { CBBL_URL, WORKER_SECRET, GOOGLE_DRIVE_API_KEY } = process.env;
const { eventId: EVENT_ID, files: FILES, signedIn = false } = eventPayload(); // event file, not env: see log-safety.mjs
if (!EVENT_ID || !Array.isArray(FILES) || !CBBL_URL || !WORKER_SECRET || !GOOGLE_DRIVE_API_KEY) throw new Error('missing env');

// The dispatch payload only ever names Drive file ids; the URL is built here, so this job can never
// be pointed at another host.
const files = FILES.filter((f) => /^[A-Za-z0-9_-]{10,100}$/.test(f?.fileId ?? ''));

/** Up to three goes: a result lost here means the same demo again, 45 minutes later. */
async function report(fileId, body) {
  for (const wait of [5, 20, 0]) {
    try { return await send(fileId, body); } catch (e) {
      if (!wait) throw e;
      console.error(`  ${safeError(e)}; again in ${wait}s`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

async function send(fileId, body) {
  const res = await fetch(`${CBBL_URL}/api/ingest/lan`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId: EVENT_ID, fileId, ...(signedIn === true ? { signedIn: true } : {}), ...body }),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  console.log(`  cbbl ${res.status} ${text.slice(0, 240)}`);
  if (res.status >= 500) throw new Error(`cbbl ${res.status}`);
  return res.ok;
}

/**
 * Drive turning downloads away is not the demo's fault: cbbl queues it again. 'quota': the file
 * OWNER's download quota is used up (every file of theirs is refused, to anyone, for about a day), so
 * cbbl pauses that owner. 'busy': a short block ("automated queries", a rate limit, 429 or 5xx).
 * null: a real failure (a file no longer shared, say).
 */
async function driveRefusal(res) {
  if (res.status === 429 || res.status >= 500) return 'busy';
  if (res.status !== 403) return null;
  const text = (await res.text().catch(() => '')).slice(0, 4000);
  if (/downloadQuotaExceeded|quotaExceeded/i.test(text)) return 'quota';
  return /automated queries|rateLimitExceeded|userRateLimitExceeded/i.test(text) ? 'busy' : null;
}

// One map per group: its recording segments (FRAG: <map>_<id>.dem, then _1 …), in the order sent,
// parsed together in one cbbl-parse run and reported once, on the last file. Up to a few segments
// of ~300 MB each are on disk at once, deleted before the next map.
const groups = [];
for (const f of files) {
  const key = f.group ?? f.fileId;
  const last = groups.at(-1);
  if (last && last.key === key) last.files.push(f);
  else groups.push({ key, files: [f] });
}

/** Whole files only, so a download cut short never passes for a demo. */
const have = async (path, size) => { const s = await stat(path).catch(() => null); return !!s && s.size > 0 && (!size || s.size === size); };
const keep = () => { if (process.env.GITHUB_OUTPUT && groups.length === 1) appendFileSync(process.env.GITHUB_OUTPUT, 'keep=true\n'); };

await mkdir('demos', { recursive: true });
let token = null;
let failures = 0;
let reported = 0;
for (const [gi, g] of groups.entries()) {
  const target = g.files.at(-1);
  const merged = g.files.slice(0, -1).map((f) => f.fileId);
  const paths = g.files.map((f) => `demos/${f.fileId}.dem`);
  console.log(g.files.map((f) => f.name ?? f.fileId).join(' + '));
  let kept = false, downloaded = 0;
  try {
    let refused = null, kind = null;
    for (const [i, { fileId, size }] of g.files.entries()) {
      if (await have(paths[i], size)) { console.log('  kept from an earlier run: not downloaded'); continue; }
      if (signedIn === true) token ??= await googleToken().catch((e) => { console.error(`  ${safeError(e)}`); return null; });
      if (signedIn === true && !token) { refused = 'could not sign in to Google'; kind = 'quota'; break; } // cbbl waits the lockout out
      const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media${token ? '' : `&key=${encodeURIComponent(GOOGLE_DRIVE_API_KEY)}`}`;
      const res = await fetch(url, { ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}), signal: AbortSignal.timeout(15 * 60_000) });
      if (!res.ok && (kind = await driveRefusal(res))) { refused = res.status; break; }
      if (!res.ok || !res.body) throw new Error(`Drive download ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(`${paths[i]}.part`));
      await rename(`${paths[i]}.part`, paths[i]);
      downloaded++;
      console.log(`  downloaded ${(await stat(paths[i])).size} bytes`);
    }
    if (refused !== null) {
      // Stop here rather than hammer Drive: this map and the rest of the batch go back in the queue.
      const why = kind === 'quota' ? `Drive download quota used up (${refused}); queued again` : `Drive refused the download (${refused}); queued again`;
      const rest = groups.slice(gi);
      console.error(`  ${why}: handing back ${rest.length} map(s)`);
      for (const r of rest) {
        await report(r.files.at(-1).fileId, { error: why, retry: true, quota: kind === 'quota', merged: r.files.slice(0, -1).map((f) => f.fileId) }).catch(() => {});
      }
      break;
    }

    kept = true; // until it has been read well and cbbl has the result
    const cached = downloaded ? {} : { cached: true };
    const { stderr } = await run('./cbbl-parse', [...paths.flatMap((x) => ['--in', x]), '--out', 'lan.json'], { maxBuffer: 64 << 20 });
    if (/parse ended early/.test(stderr)) console.error('  the demo ends early: only the rounds before that were read');
    const map = JSON.parse(await readFile('lan.json', 'utf8'));
    const teams = (map.teams ?? []).map((t) => `${t.name || '?'} ${t.score}`).join(' vs ');
    console.log(`  parsed ${map.map}: ${teams}, ${map.rounds?.length} rounds, restarts ${map.restarts}, restores ${map.restores}, log v${map.logVersion}`);
    if (await report(target.fileId, { map, merged, ...cached })) { reported++; kept = map.selfCheck?.ok === false; }
    else failures++;
  } catch (e) {
    failures++;
    // Never echo the URL (it carries the API key) or the parser's self-check lines.
    const why = safeError(e);
    console.error(`  failed: ${why}`);
    await report(target.fileId, { error: why, merged, ...(kept && !downloaded ? { cached: true } : {}) }).catch(() => {});
  } finally {
    if (kept) keep();
    if (!kept || groups.length > 1) for (const x of paths) await rm(x, { force: true });
    for (const x of paths) await rm(`${x}.part`, { force: true });
    await rm('lan.json', { force: true });
  }
}
console.log(`done: ${reported}/${groups.length} maps reported`);
if (failures) process.exit(1);
