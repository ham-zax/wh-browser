import { accessSync, constants } from 'node:fs';
import path from 'node:path';

let resolved;

// Runs the installed agent-browser binary directly. Its Node launcher costs far more than
// the command itself, so use the launcher only when it still has something to repair.
export async function agentBrowserCommand(packageRoot) {
  resolved ??= (async () => {
    const launcher = [process.execPath, path.join(packageRoot, 'bin', 'agent-browser.js')];
    try {
      const { findNativeBinary, nativeTarget } = await import(path.join(packageRoot, 'scripts', 'native.js'));
      const binary = findNativeBinary(packageRoot, nativeTarget());
      accessSync(binary, constants.X_OK);
      return [binary];
    } catch {
      return launcher;
    }
  })();
  return resolved;
}
