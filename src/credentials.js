import { readFile } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { FeishuError } from './errors.js';

export async function loadCookie({ file, env = process.env, home = homedir() } = {}) {
  let cookie = !file && env.LARKMATE_COOKIE;
  if (!cookie) {
    const path = file || join(env.LARKMATE_HOME || join(home, '.larkmate'), 'credentials.json');
    let contents;
    try { contents = await readFile(path, 'utf8'); }
    catch (error) { throw new FeishuError('CREDENTIALS_UNAVAILABLE', 'Cannot read LarkMate credentials.', error.code === 'ENOENT' ? { reason: 'not_configured' } : {}); }
    try { cookie = JSON.parse(contents).cookie; }
    catch { throw new FeishuError('CREDENTIALS_INVALID', 'Credentials must be JSON with a cookie field.'); }
  }
  if (typeof cookie !== 'string' || !cookie.trim() || cookie === 'SETUP_NEEDED') {
    throw new FeishuError('CREDENTIALS_UNAVAILABLE', 'No usable user Cookie is configured.', { reason: 'not_configured' });
  }
  if (/[^\x00-\xff]/.test(cookie) || /[\r\n]/.test(cookie)) {
    throw new FeishuError('CREDENTIALS_INVALID', 'The Cookie contains invalid header characters.');
  }
  return cookie.trim();
}

// Privileged account bindings must not be replaceable or readable by delegates.
export async function loadProtectedCookie(file) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await handle.stat();
    if (!st.isFile() || ![0, process.getuid?.()].includes(st.uid) || (st.mode & 0o077) || st.size > 1048576) throw new Error();
    const contents = JSON.parse(await handle.readFile('utf8'));
    return await loadCookie({env:{LARKMATE_COOKIE:contents.cookie || 'SETUP_NEEDED'}});
  } catch { throw new FeishuError('CREDENTIALS_UNAVAILABLE', 'Cannot read the protected account credentials.'); }
  finally { await handle?.close(); }
}
