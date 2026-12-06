import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (spawnSync(process.env.SSH_TEST_TSSH_PATH || 'tssh', ['-v'], { timeout: 5000 }).status !== 0) {
  console.log('SKIP: install tssh or set SSH_TEST_TSSH_PATH for the real terminal/files tests');
  process.exit(0);
}
for (const file of ['test-files.js', 'test-terminal.js']) {
  const result = spawnSync(process.execPath, [path.join(root, 'tests', file)], {
    cwd: root, stdio: 'inherit', timeout: 120000, env: { ...process.env, SSH_TEST_BACKEND: 'tssh' }
  });
  if (result.status !== 0) { console.error(result.error || `${file} failed`); process.exit(1); }
}
