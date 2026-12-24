// Where each player's walk of Valve share codes is, and what comes next. Shared by valve-check (is there
// anything new?) and valve-discover (fetch it). Node only: valve-check runs before any npm install.
import { constants, privateDecrypt } from 'node:crypto';
import { mask as hide } from './log-safety.mjs';

const { CBBL_URL, WORKER_SECRET, STEAM_API_KEY, MATCH_AUTH_CODE, VALVE_AUTH_PRIVATE_KEY } = process.env;

/** Whose history to walk, from cbbl; ids and codes masked before anything can print them. */
export async function trackedPlayers() {
  const res = await fetch(`${CBBL_URL}/api/ingest/valve`, { headers: { Authorization: `Bearer ${WORKER_SECRET}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`cbbl ${res.status}`);
  const { players } = await res.json();
  for (const p of players) { hide(p.steamId); hide(p.lastCode); }
  return players;
}

// Auth codes. A player who set up on /setup comes with their own code, sealed by cbbl with the
// public key (packages/core/src/steam/authcode.ts: RSA-OAEP, SHA-256); only this job holds the
// private key (base64 of the PEM, one line, so Actions masks it whole). Tracked players who have not
// set up fall back to MATCH_AUTH_CODE, as before. Every opened code is masked before use.
export function authCodeFor(sealed) {
  if (!sealed) return MATCH_AUTH_CODE || null;
  if (!VALVE_AUTH_PRIVATE_KEY) throw new Error('a player set up, but VALVE_AUTH_PRIVATE_KEY is missing');
  const key = Buffer.from(VALVE_AUTH_PRIVATE_KEY, 'base64').toString('utf8');
  const code = privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed, 'base64')).toString('utf8');
  return hide(code);
}

export async function nextShareCode(steamId, authCode, knownCode) {
  const q = new URLSearchParams({ key: STEAM_API_KEY, steamid: steamId, steamidkey: authCode, knowncode: knownCode });
  const res = await fetch(`https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1?${q}`, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 202) return null; // caught up
  if (res.status === 403) throw Object.assign(new Error('GetNextMatchSharingCode 403: auth code rejected (reset on Steam?)'), { rejected: true });
  if (!res.ok) throw new Error(`GetNextMatchSharingCode ${res.status}`);
  const next = (await res.json())?.result?.nextcode;
  return next && next !== 'n/a' ? next : null;
}
