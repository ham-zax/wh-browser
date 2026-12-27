import { accessSync, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function findBloodBrowser(env = process.env) {
  const candidates = env.BLOOD_BROWSER_BIN
    ? [env.BLOOD_BROWSER_BIN]
    : [
        path.join(os.homedir(), '.local', 'bin', 'blood-browser'),
        ...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'blood-browser'))
      ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  const error = new Error(
    'BLOODBROWSER_NOT_INSTALLED: blood-browser was not found; install it from https://bloodbrowser.context.dev/#install or set BLOOD_BROWSER_BIN'
  );
  error.code = 'BLOODBROWSER_NOT_INSTALLED';
  throw error;
}
