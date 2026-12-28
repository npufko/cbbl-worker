// Started by hand: does the Google sign-in work? Signs in, and reads the start of one public Drive file when an id is given.
import { eventPayload, main } from './log-safety.mjs';
import { googleToken } from './google-sign-in.mjs';

main(async () => {
  const token = await googleToken();
  if (!token) throw new Error('GOOGLE_SERVICE_ACCOUNT is not set');
  console.log('signed in to Google');
  const id = String(eventPayload().file_id ?? '').trim();
  if (!id) return;
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(id)) throw new Error('that is not a Drive file id');
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-65535' }, signal: AbortSignal.timeout(60_000) });
  const got = res.ok ? (await res.arrayBuffer()).byteLength : 0;
  if (!got) throw new Error(`the file could not be read (${res.status})`);
  console.log(`read ${got} bytes of the file`);
});
