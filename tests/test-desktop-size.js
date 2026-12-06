import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { byteSize, trimNodePty } from '../desktop/electron/trim-node-pty.cjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-desktop-size-'));
const write = (root, name) => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, name);
};

try {
  for (const [platform, arch, expected] of [
    ['darwin', 'arm64', ['darwin-arm64']],
    ['darwin', 'x64', ['darwin-x64']],
    ['darwin', 'universal', ['darwin-arm64', 'darwin-x64']],
    ['win32', 'arm64', ['win32-arm64']],
    ['linux', 'x64', []],
  ]) {
    const root = path.join(scratch, `${platform}-${arch}`);
    for (const target of ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']) {
      for (const file of ['pty.node', 'pty.pdb', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']) {
        write(root, `prebuilds/${target}/${file}`);
      }
    }
    for (const file of ['lib/index.js', 'lib/index.js.map', 'lib/terminal.test.js',
      'build/Release/pty.node', 'build/Release/pty.pdb', 'src/unix/pty.cc',
      'third_party/winpty/src/debug.cc', 'deps/winpty/LICENSE', 'LICENSE']) write(root, file);
    const before = byteSize(root);
    const removed = trimNodePty(root, platform, arch);
    assert.equal(before - byteSize(root), removed);
    assert.deepEqual(fs.readdirSync(path.join(root, 'prebuilds')).sort(), expected.sort());
    for (const target of expected) {
      assert.ok(fs.existsSync(path.join(root, 'prebuilds', target, 'conpty/OpenConsole.exe')));
      assert.ok(fs.existsSync(path.join(root, 'prebuilds', target, 'conpty/conpty.dll')));
      assert.ok(!fs.existsSync(path.join(root, 'prebuilds', target, 'pty.pdb')));
    }
    for (const file of ['lib/index.js', 'build/Release/pty.node', 'deps/winpty/LICENSE', 'LICENSE']) {
      assert.ok(fs.existsSync(path.join(root, file)), `${platform}/${arch}: preserve ${file}`);
    }
    assert.ok(!fs.existsSync(path.join(root, 'src')));
    assert.ok(!fs.existsSync(path.join(root, 'lib/terminal.test.js')));
    assert.equal(trimNodePty(root, platform, arch), 0, 'repeat pruning is harmless');
  }
  const untouched = path.join(scratch, 'untouched');
  write(untouched, 'prebuilds/darwin-arm64/pty.node');
  assert.throws(() => trimNodePty(untouched, 'unknown', 'arm64'), /Unsupported/);
  assert.ok(fs.existsSync(path.join(untouched, 'prebuilds/darwin-arm64/pty.node')));
  console.log('✓ architecture pruning preserves native binaries, Windows runtime helpers, Linux builds, universal macOS and licenses');

  // A real native PTY after pruning: fake directory checks cannot prove that
  // trimming hasn't removed a file needed when a terminal actually opens.
  const require = createRequire(import.meta.url);
  let installed;
  try { installed = path.dirname(require.resolve('node-pty/package.json')); } catch { /* optional */ }
  if (installed && process.platform === 'darwin') {
    const copy = path.join(scratch, 'real-node-pty');
    fs.cpSync(installed, copy, { recursive: true });
    const before = byteSize(copy);
    const removed = trimNodePty(copy, process.platform, process.arch);
    const pty = require(copy);
    const result = await new Promise((resolve, reject) => {
      const terminal = pty.spawn('/bin/sh', ['-c', 'printf pty-size-check'], { cols: 80, rows: 24 });
      let output = '';
      const timer = setTimeout(() => { terminal.kill(); reject(new Error('Pruned PTY timed out')); }, 5000);
      terminal.onData(chunk => { output += chunk; });
      terminal.onExit(({ exitCode }) => { clearTimeout(timer); resolve({ exitCode, output }); });
    });
    assert.deepEqual(result, { exitCode: 0, output: 'pty-size-check' });
    console.log(`✓ real pruned PTY works: ${(before / 1048576).toFixed(2)} → ${((before - removed) / 1048576).toFixed(2)} MiB`);
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
