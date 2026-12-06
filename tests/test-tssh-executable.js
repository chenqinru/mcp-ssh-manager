import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { resolveTSSHRuntime } from '../src/tssh-executable.js';
import { shellQuote } from '../src/shell-quote.js';

if (process.platform === 'win32') { console.log('SKIP: POSIX login-path fixtures'); process.exit(0); }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tssh-path-'));
try {
  const bin = path.join(scratch, 'custom tools');
  fs.mkdirSync(bin);
  const executable = path.join(bin, 'tssh');
  fs.writeFileSync(executable, '#!/bin/sh\nif [ "$1" = --list-hosts ]; then printf \'[{"Alias":"fixture"}]\'; else printf tssh-found; fi\n', { mode: 0o700 });
  const shell = fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: scratch, ZDOTDIR: scratch,
    SHELL: shell, ELECTRON_RUN_AS_NODE: '1' };
  fs.writeFileSync(path.join(scratch, '.zshrc'), `printf 'synthetic-profile-banner\\n'\nexport PATH=${shellQuote(bin)}:$PATH\n`);
  fs.writeFileSync(path.join(scratch, '.bashrc'), fs.readFileSync(path.join(scratch, '.zshrc')));
  fs.writeFileSync(path.join(scratch, '.bash_profile'), 'case $- in *i*) . "$HOME/.bashrc" ;; esac\n');
  const recovered = await resolveTSSHRuntime('tssh', { env, platform: 'linux' });
  assert.equal(recovered.executable, executable);
  assert.ok(recovered.env.PATH.split(path.delimiter).includes(bin));
  assert.equal(recovered.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  console.log('✓ login-shell PATH recovery handles interactive profiles, banners and directories with spaces without changing the parent environment');
  await assert.rejects(resolveTSSHRuntime(path.join(scratch, 'missing-tssh'), { env }), /Cannot start tssh.*missing-tssh/);
  await assert.rejects(resolveTSSHRuntime(bin, { env }), /Cannot start tssh/);
  const direct = await resolveTSSHRuntime(executable, { env });
  assert.equal(direct.executable, executable);
  const onPath = await resolveTSSHRuntime('tssh', { env: { ...env, PATH: bin } });
  assert.equal(onPath.executable, executable);
  console.log('✓ explicit paths remain authoritative and existing PATH entries take priority');

  if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/tssh')) {
    const brew = await resolveTSSHRuntime(undefined, { env });
    assert.equal(brew.executable, '/opt/homebrew/bin/tssh');
    assert.ok(brew.env.PATH.split(':').includes('/opt/homebrew/bin'));
    console.log('✓ bare Finder PATH resolves the installed Homebrew tssh and passes its directory to child processes');
  }
  const require = createRequire(import.meta.url);
  let pty = false;
  try { require('node-pty'); pty = true; } catch { /* optional native module */ }
  if (pty) {
    const entry = new URL('../src/tssh-channels.js', import.meta.url).href;
    const script = `import {openTSSHTerminal} from ${JSON.stringify(entry)};
      const channel=await openTSSHTerminal({host:'fixture',tsshPath:${JSON.stringify(executable)}});
      channel.on('data',data=>process.stdout.write(data));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: undefined }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /tssh-found/);
    console.log('✓ a real PTY launches tssh under a minimal Finder-style environment');
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
