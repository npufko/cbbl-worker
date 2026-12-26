// Premier / Matchmaking discovery. Runs on a schedule in the worker repo, never on Vercel:
// it needs a logged-in Steam session for the Game Coordinator, and STEAM_REFRESH_TOKEN must never
// reach Vercel. Vercel Hobby also allows one cron a day, which is far too slow for this.
//
// Walk: cbbl says where each player's share-code cursor is -> GetNextMatchSharingCode gives the
// next code -> the GC turns it into a public replay URL -> download, parse, hand both halves to
// cbbl, which builds the match and advances the cursor.
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import SteamUser from 'steam-user';
import GlobalOffensive from 'globaloffensive';
import { eventPayload, mask as hide, safeError } from './log-safety.mjs';
import { authCodeFor, nextShareCode, trackedPlayers } from './share-codes.mjs';

const run = promisify(execFile);
const { CBBL_URL, WORKER_SECRET, STEAM_API_KEY, STEAM_REFRESH_TOKEN, VALVE_SEED_CODE } = process.env;
for (const [k, v] of Object.entries({ CBBL_URL, WORKER_SECRET, STEAM_API_KEY, STEAM_REFRESH_TOKEN })) {
  if (!v) throw new Error(`missing env ${k}`);
}

const MAX_PER_RUN = Number(process.env.MAX_MATCHES_PER_RUN ?? 3); // polite to Valve, and keeps a run short
const auth = { Authorization: `Bearer ${WORKER_SECRET}`, 'Content-Type': 'application/json' };

// This repo is public, so its Actions logs are world-readable. A share code is not a credential,
// but it is actionable: it encodes the match id, reservation id and TV port, which is everything
// needed to ask the Game Coordinator for the match and download the player's demo. Over time the
// log would also be a public record of who played what and when.
//
// `::add-mask::` makes Actions redact the value anywhere it appears afterwards — including inside
// cbbl's JSON response, which echoes the cursor back. Mask first, then log. SteamIDs are masked and
// logged as "player N" for the same reason: no public record of who played when.
const short = (code) => `${code.slice(0, 9)}…${code.slice(-5)}`; // CSGO-wnDur…KtcZH

// A workflow_dispatch input is read from the event file: through `env:` it would be printed in the
// step's log header before this line could mask it.
const FORCE_SHARE_CODE = hide(String(eventPayload().share_code ?? '').trim());
hide(VALVE_SEED_CODE);

// Valve replays are plain http on replay<N>.valve.net. That exact pattern is allowed and nothing
// else is: a blanket http allowance would turn this job into an open proxy over cleartext.
function assertValveReplay(url) {
  const u = new URL(url);
  const ok = (u.protocol === 'http:' || u.protocol === 'https:') && /^replay\d+\.valve\.net$/.test(u.hostname);
  if (!ok) throw new Error(`refusing non-Valve replay host: ${u.protocol}//${u.hostname}`);
}

const report = async (body) => {
  const res = await fetch(`${CBBL_URL}/api/ingest/valve`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  const text = await res.text();
  console.log(`  cbbl ${res.status} ${text.slice(0, 200)}`);
  let answer = {};
  try { answer = JSON.parse(text); } catch { /* an error page */ }
  return { ok: res.ok, held: !res.ok || answer.retry === true }; // held: cbbl kept its place at this code
};

// ---- Steam / GC session, opened once and reused for every code this run ----
const user = new SteamUser();
const cs = new GlobalOffensive(user);
const gcReady = new Promise((resolve, reject) => {
  user.on('error', reject);
  user.on('loggedOn', () => user.gamesPlayed([730]));
  cs.on('connectedToGC', resolve);
  setTimeout(() => reject(new Error('GC did not connect within 90s')), 90_000).unref();
});

/** requestGame is fire-and-forget; matchList is the answer. */
function requestMatch(shareCode) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cs.off('matchList', onList); reject(new Error('GC timed out')); }, 30_000);
    const onList = (matches) => { clearTimeout(t); cs.off('matchList', onList); const m = matches?.[0] ?? null; console.log(`party ids: ${m?.roundstatsall?.at(-1)?.reservation?.party_ids?.length ?? 0}`); resolve(m); }; // whether Valve says who queued together
    cs.on('matchList', onList);
    cs.requestGame(shareCode);
  });
}

user.logOn({ refreshToken: STEAM_REFRESH_TOKEN });
await gcReady.catch((e) => { console.error(`failed: ${safeError(e)}`); process.exit(1); });
console.log('GC connected');

let players = await trackedPlayers();
console.log(`${players.length} tracked player(s)`);

// One named share code, for testing and for backfilling a match the walk has already passed.
// It does not move the cursor backwards: the code is processed, then the cursor is set to it.
const forced = FORCE_SHARE_CODE;
if (forced) {
  console.log(`forced share code: ${short(forced)}`);
  players = players.slice(0, 1).map((p) => ({ ...p, forced }));
}

let ingested = 0;
for (const [pi, { steamId, lastCode, sealedAuth, forced: forcedCode }] of players.entries()) {
  const who = `player ${pi + 1}`;
  let cursor = lastCode ?? VALVE_SEED_CODE;
  if (!cursor && !forcedCode) { console.log(`${who}: no cursor and no VALVE_SEED_CODE — skipping`); continue; }
  let authCode;
  try { authCode = authCodeFor(sealedAuth); } catch (e) { console.error(`${who}: ${e.message}`); continue; }
  if (!authCode && !forcedCode) { console.log(`${who}: no auth code — skipping`); continue; }

  for (let n = 0; n < MAX_PER_RUN; n++) {
    const code = forcedCode && n === 0
      ? forcedCode
      : forcedCode
        ? null
        : await nextShareCode(steamId, authCode, cursor).catch(async (e) => {
            console.error(`  ${e.message}`);
            if (e.rejected) await report({ steamId, authRejected: true }).catch(() => {}); // cbbl tells the owner
            return null;
          });
    if (!code) break;
    hide(code);
    console.log(`${who}: ${short(code)}`);
    cursor = code;

    // Anything but "it is gone" may work on a later run, so cbbl holds its place at this code and the walk
    // of this player stops here: going on would move it past a match nobody has.
    let sent;
    try {
      const m = await requestMatch(code);
      const url = m?.roundstatsall?.at(-1)?.map;
      if (!m || !url) { sent = await report({ steamId, shareCode: code, skip: 'GC returned no match or no replay URL' }); }
      else {
        assertValveReplay(url);
        const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
        if (res.status === 404 || res.status === 410) sent = await report({ steamId, shareCode: code, skip: `replay download ${res.status} (expired?)` });
        else {
          if (!res.ok || !res.body) throw new Error(`replay download ${res.status}`);
          await pipeline(Readable.fromWeb(res.body), createWriteStream('demo.bin'));

          await run('./cbbl-parse', ['--in', 'demo.bin', '--out', 'map.json'], { maxBuffer: 64 << 20 });
          const map = JSON.parse(await readFile('map.json', 'utf8'));
          console.log(`  parsed ${map.map}: ${map.rounds?.length} rounds, restarts ${map.restarts ?? '?'}`);
          sent = await report({ steamId, shareCode: code, gc: m, map, demoUrl: url });
          if (sent.ok) ingested++;
        }
      }
    } catch (e) {
      const why = safeError(e).slice(0, 280);
      console.error(`  not this time: ${why}`);
      sent = await report({ steamId, shareCode: code, retry: why }).catch(() => ({ held: true }));
    }
    if (sent.held) break;
  }
}

console.log(`done: ${ingested} match(es) ingested`);
user.logOff();
process.exit(0);
