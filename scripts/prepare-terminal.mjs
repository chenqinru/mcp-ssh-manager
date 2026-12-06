// node-pty's macOS npm prebuild ships spawn-helper without an executable bit.
// Only repair the installed optional dependency; ordinary MCP commands need no PTY.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

if (process.platform === 'darwin') {
  let root;
  try { root = path.dirname(require.resolve('node-pty/package.json')); } catch { /* optional */ }
  if (root) {
    for (const directory of ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`]) {
      const file = path.join(root, directory, 'spawn-helper');
      try {
        const stats = fs.statSync(file);
        if (!(stats.mode & 0o111)) fs.chmodSync(file, stats.mode | 0o111);
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`Could not prepare terminal helper: ${error.message}`);
      }
    }
  }
}
