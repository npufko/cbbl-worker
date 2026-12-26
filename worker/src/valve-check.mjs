// Runs before valve-discover's build and install: is there any match to fetch? Writes `new=true` for the
// workflow when a player has a next share code or a code was given by hand. A player who cannot be asked about
// is passed over, never a reason to start the whole job: a refused code goes to cbbl, which tells the owner. Logs are public: counts only (SECURITY.md).
import { appendFileSync } from 'node:fs';
import { eventPayload, main, mask, safeError } from './log-safety.mjs';
import { authCodeFor, nextShareCode, trackedPlayers } from './share-codes.mjs';

mask(process.env.VALVE_SEED_CODE);
const forced = mask(String(eventPayload().share_code ?? '').trim());

/** cbbl notes it once a month per player, however often it is told. */
const refused = (steamId) => fetch(`${process.env.CBBL_URL}/api/ingest/valve`, {
  method: 'POST', headers: { Authorization: `Bearer ${process.env.WORKER_SECRET}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ steamId, authRejected: true }), signal: AbortSignal.timeout(30_000),
}).catch((e) => console.error(`  could not tell cbbl: ${safeError(e)}`));

async function anyNew() {
  if (forced) return true;
  for (const [i, { steamId, lastCode, sealedAuth }] of (await trackedPlayers()).entries()) {
    const cursor = lastCode ?? process.env.VALVE_SEED_CODE;
    try {
      const auth = authCodeFor(sealedAuth);
      if (!cursor || !auth) continue;
      const next = await nextShareCode(steamId, auth, cursor);
      if (next) { mask(next); return true; }
    } catch (e) {
      console.error(`player ${i + 1}: ${safeError(e)}`);
      if (e.rejected) await refused(steamId);
    }
  }
  return false;
}

main(async () => {
  const found = await anyNew();
  console.log(found ? 'something to fetch' : 'nothing new');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `new=${found}\n`);
});
