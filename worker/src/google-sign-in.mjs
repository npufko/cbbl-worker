// A sign-in to Google Drive as the project's own read-only service account, in plain Node (no dependency). Only used
// while a folder owner's public downloads are locked. The key is the GOOGLE_SERVICE_ACCOUNT secret: the JSON file
// Google gives, whole. Nothing of it, nor the token, may reach a log (SECURITY.md): masked before use.
import { createSign } from 'node:crypto';
import { mask } from './log-safety.mjs';

const TOKEN_URL = 'https://oauth2.googleapis.com/token'; // never taken from the key file
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const part = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');

/** The signed request for a token, good for an hour. */
export function assertion({ client_email, private_key }, now = Math.floor(Date.now() / 1000)) {
  const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(private_key, 'base64url')}`;
}

/** An access token, or null when no account is set up. */
export async function googleToken(json = process.env.GOOGLE_SERVICE_ACCOUNT) {
  if (!json?.trim()) return null;
  let key;
  try { key = JSON.parse(json); } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT is not the JSON file Google gave'); } // JSON.parse quotes its input
  if (!key?.client_email || !key.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT has no client_email or private_key');
  for (const v of [key.client_email, key.private_key_id, key.project_id, key.client_id, ...String(key.private_key).split('\n')]) mask(v);
  const jwt = mask(assertion(key));
  const res = await fetch(TOKEN_URL, {
    method: 'POST', signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!res.ok) throw new Error(`Google refused the sign-in (${res.status})`);
  const { access_token } = await res.json();
  if (!access_token) throw new Error('Google gave no token');
  return mask(access_token);
}
