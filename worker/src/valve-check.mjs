// Runs before valve-discover's build and install: is there any match to fetch? Writes `new=true` for the
// workflow when a player has a next share code, when a code was given by hand, or when one could not be
// asked about (valve-discover then reports why). Logs are public: counts only (SECURITY.md).
import { appendFileSync } from 'node:fs';
import { eventPayload, main, mask } from './log-safety.mjs';
import { authCodeFor, nextShareCode, trackedPlayers } from './share-codes.mjs';

mask(process.env.VALVE_SEED_CODE);
const forced = mask(String(eventPayload().share_code ?? '').trim());

async function anyNew() {
  if (forced) return true;
  for (const { steamId, lastCode, sealedAuth } of await trackedPlayers()) {
    const cursor = lastCode ?? process.env.VALVE_SEED_CODE;
    try {
      const auth = authCodeFor(sealedAuth);
      if (!cursor || !auth) continue;
      const next = await nextShareCode(steamId, auth, cursor);
      if (next) { mask(next); return true; }
    } catch { return true; }
  }
  return false;
}

main(async () => {
  const found = await anyNew();
  console.log(found ? 'something to fetch' : 'nothing new');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `new=${found}\n`);
});
