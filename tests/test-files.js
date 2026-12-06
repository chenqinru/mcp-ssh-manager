// Tests for the file operations behind the control plane's file browser.
//
// Driven against a real SFTP server — ssh2 can be one — because the failures
// worth catching here are protocol-shaped: a POSIX mode misread as a file type,
// a path joined wrongly at the root, a pooled connection that dies between two
// requests. A mock returning what the test expects would prove none of it.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
// ssh2 is CommonJS: named imports do not resolve through the ESM bridge.
import ssh2 from 'ssh2';
const { Server } = ssh2;
import { ControlPlane } from '../src/control-plane.js';
import { fixtureConnection } from './fixtures/tssh-config.js';
import { serveSFTP } from './fixtures/sftp-root.js';
import { serveLoginShell } from './fixtures/tssh-login-shell.js';
import { shellQuote } from '../src/shell-quote.js';
import { fileURLToPath } from 'node:url';
import { verifyMCPFiles } from './fixtures/tssh-mcp-files.js';

let passed = 0;
function ok(label) { console.log(`\x1b[32m✓\x1b[0m ${passed + 1}. ${label}`); passed++; }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
process.env.SSH_MANAGER_KEY_SOURCE = 'file';
process.env.SSH_MANAGER_HOME = scratch;

/** @type {any[]} */
const cleanup = [];

/** Wait for a condition, or give up. A transfer finishes when it finishes. */
async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

/**
 * An SFTP server backed by a real directory on disk, so readdir, stat, rename
 * and unlink go through ssh2's protocol layer and land on a real filesystem.
 */
function startSftpServer(root) {
  const keyPath = path.join(scratch, 'host_key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', keyPath, '-N', '', '-q']);
  const server = new Server({ hostKeys: [fs.readFileSync(keyPath)] }, client => {
    client.on('authentication', ctx => ctx.accept());
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        if (process.env.SSH_TEST_BACKEND === 'tssh') {
          const bin = path.join(scratch, 'bin'); fs.mkdirSync(bin, { recursive: true });
          const helper = fileURLToPath(new URL('./fixtures/sftp-root.js', import.meta.url));
          fs.writeFileSync(path.join(bin, 'sftp-server'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(helper)} ${shellQuote(root)}\n`, { mode: 0o700 });
          serveLoginShell(session, { cwd: scratch, env: { PATH: `${bin}:${process.env.PATH}` } });
        }
        session.on('sftp', accept2 => {
          const sftp = accept2();
          serveSFTP(sftp, root);
        });
      });
    });
    client.on('error', () => { /* the client hanging up is normal */ });
  });

  cleanup.push(() => server.close());
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function main() {
  try {
    // A small tree with the shapes that break naive listing code.
    const root = path.join(scratch, 'remote');
    fs.mkdirSync(path.join(root, 'apps'), { recursive: true });
    fs.mkdirSync(path.join(root, 'home', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home', 'demo', 'notes.txt'), 'in the home directory\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# hello\n');
    fs.writeFileSync(path.join(root, 'apps', 'server.log'), 'x'.repeat(4096));
    fs.symlinkSync(path.join(root, 'README.md'), path.join(root, 'link-to-readme'));

    const port = await startSftpServer(root);
    const plane = new ControlPlane({
      socketPath: path.join(scratch, 'cp.sock'),
      port: 0,
      vaultPath: path.join(scratch, 'vault.json'),
    });
    cleanup.push(() => plane.stop());
    const { url } = await plane.start();
    const base = url.split('/?')[0];
    const q = `token=${plane.token}`;
    plane.store.setServer('box', fixtureConnection(scratch, port, path.join(scratch, 'host_key'), { host: '127.0.0.1', port, user: 'x', password: 'y' }));
    if (process.env.SSH_TEST_BACKEND === 'tssh') {
      const config = plane.store.getAllDecrypted().box;
      fs.appendFileSync(config.tsshConfigPath,
        ' #!! ExpectCount 1\n #!! ExpectTimeout 1\n #!! ExpectPattern1 fixture-login> \n #!! ExpectSendText1 export MCP_LOGIN_USER=fixture-admin\\n\n');
    }

    // --- listing ---
    const listing = await fetch(`${base}/api/files?${q}&server=box&path=/`).then(r => r.json());
    const byName = Object.fromEntries(listing.entries.map(e => [e.name, e]));
    assert.ok(byName['README.md'], 'a file must be listed');
    assert.strictEqual(byName['README.md'].isDirectory, false);
    assert.strictEqual(byName.apps.isDirectory, true, 'S_IFDIR must be read from the POSIX mode');
    assert.strictEqual(byName['link-to-readme'].isSymlink, true, 'a symlink must not look like a plain file');
    assert.strictEqual(byName['README.md'].path, '/README.md',
      'joining at the root must not produce //README.md');
    ok(`a directory lists with types read from the POSIX mode (${listing.entries.length} entries)`);

    // The mode must arrive stripped of its file-type bits: a caller rendering
    // "0100644" where it wanted "644" is the classic sign of a missing mask.
    const mode = byName['README.md'].permissions;
    assert.ok(mode <= 0o7777, `permissions must be masked to the mode bits, got ${mode.toString(8)}`);
    assert.strictEqual(mode & 0o170000, 0, 'the S_IFMT bits must not leak into permissions');
    assert.ok(byName['README.md'].modifyTime > 1e12, 'mtime must be milliseconds, not seconds');
    assert.strictEqual(byName['README.md'].size, 8, 'the size must be the real byte count');
    ok('sizes, permissions and a millisecond mtime come back per entry');

    // --- the home directory has to resolve to a name ---
    const home = await fetch(`${base}/api/files?${q}&server=box`).then(r => r.json());
    assert.strictEqual(home.path, '/home/demo',
      "'.' must come back resolved: a browser cannot draw a breadcrumb for a directory it cannot name");
    assert.strictEqual(home.entries[0].path, '/home/demo/notes.txt',
      'paths under the home directory must be absolute, not relative to a dot');
    ok('the home directory resolves to a real path, so the breadcrumb has something to show');

    // --- nested path ---
    const nested = await fetch(`${base}/api/files?${q}&server=box&path=/apps`).then(r => r.json());
    assert.strictEqual(nested.entries[0].path, '/apps/server.log', 'a nested path must join correctly');
    ok('a nested directory joins its paths correctly');

    // --- download ---
    const body = await fetch(`${base}/api/files/read?${q}&server=box&path=/README.md`).then(r => r.text());
    assert.strictEqual(body, '# hello\n', 'the file content must come back byte for byte');
    ok('a file downloads through the control plane');

    // --- upload ---
    const put = await fetch(`${base}/api/files/write?${q}&server=box&path=/uploaded.txt`, {
      method: 'POST', body: 'written from the browser\n',
    });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'uploaded.txt'), 'utf8'), 'written from the browser\n');
    ok('a file uploads and lands on the remote filesystem');

    // --- mkdir / rename / delete ---
    const json = (route, payload) => fetch(`${base}${route}?${q}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    assert.strictEqual((await json('/api/files/mkdir', { server: 'box', path: '/newdir' })).status, 200);
    assert.ok(fs.existsSync(path.join(root, 'newdir')), 'mkdir must create the directory');
    assert.strictEqual((await json('/api/files/rename', { server: 'box', from: '/newdir', to: '/renamed' })).status, 200);
    assert.ok(fs.existsSync(path.join(root, 'renamed')), 'rename must move it');
    assert.strictEqual((await json('/api/files/delete', { server: 'box', path: '/renamed', isDirectory: true })).status, 200);
    assert.ok(!fs.existsSync(path.join(root, 'renamed')), 'rmdir must remove a directory');
    assert.strictEqual((await json('/api/files/delete', { server: 'box', path: '/uploaded.txt' })).status, 200);
    assert.ok(!fs.existsSync(path.join(root, 'uploaded.txt')), 'unlink must remove a file');
    ok('mkdir, rename and delete work, with directories and files taking different calls');

    // --- pooling ---
    assert.strictEqual(plane.sftpPool.size, 1,
      'all of that must have run over ONE connection, not one handshake per call');
    ok('the whole session reused a single pooled SFTP connection');

    // --- a dead pooled connection must not surface to the user ---
    const pooled = plane.sftpPool.get('box');
    pooled.ssh.dispose();
    const afterDeath = await fetch(`${base}/api/files?${q}&server=box&path=/`).then(r => r.json());
    assert.ok(afterDeath.entries?.length > 0,
      'a connection that died between two clicks must be reopened, not reported');
    ok('a pooled connection dying between requests is reopened transparently');

    // --- a connection that goes silent, rather than failing ---
    // The difference matters: dispose() above fails immediately, which is the
    // easy case. A machine dropping off the network answers nothing at all, and
    // ssh2 has no deadline of its own — without one the screen sits on
    // "Loading…" forever, which the operator cannot tell from a slow directory.
    const silent = plane.sftpPool.get('box');
    const original = silent.sftp.readdir;
    silent.sftp.readdir = () => { /* answers nothing, ever */ };
    const started = Date.now();
    const recovered = await fetch(`${base}/api/files?${q}&server=box&path=/`).then(r => r.json());
    const took = Date.now() - started;
    silent.sftp.readdir = original;
    assert.ok(recovered.entries || recovered.error,
      'a silent connection must resolve one way or the other, never hang');
    assert.ok(took < 40000, `it must give up in tens of seconds, took ${took}ms`);
    assert.ok(recovered.entries?.length > 0,
      'and the retry should succeed: a session that went quiet is replaced, not reported');
    ok(`a connection going silent is timed out and replaced, not left hanging (${(took / 1000).toFixed(0)}s)`);

    // --- refusals ---
    assert.strictEqual((await fetch(`${base}/api/files?${q}&server=nope&path=/`)).status, 404);
    assert.strictEqual((await fetch(`${base}/api/files?server=box&path=/`)).status, 401,
      'reading files must require the token');
    ok('an unknown server 404s, and reading files requires the token');

    // --- the local side, which is what makes a dual pane possible ---
    // The control plane runs on the operator's own machine, so it can read that
    // machine's disk. A page in a browser could not; the page is not what reads.
    const localDir = path.join(scratch, 'local-side');
    fs.mkdirSync(path.join(localDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(localDir, 'to-upload.txt'), 'from this machine\n');
    fs.symlinkSync(path.join(localDir, 'to-upload.txt'), path.join(localDir, 'a-link'));

    const local = await fetch(`${base}/api/local/files?${q}&path=${encodeURIComponent(localDir)}`)
      .then(r => r.json());
    const localByName = Object.fromEntries(local.entries.map(e => [e.name, e]));
    assert.strictEqual(localByName.sub.isDirectory, true, 'a local directory must report as one');
    assert.strictEqual(localByName['a-link'].isSymlink, true,
      'lstat, not stat: a symlink must report as itself, and a broken one must not throw');
    assert.strictEqual(localByName['to-upload.txt'].size, 18);
    assert.ok(local.home, 'the home directory must come back so the pane knows where to open');
    ok(`the local filesystem lists, with types and a home to start from (${local.entries.length} entries)`);

    // --- transfer: this machine → the server ---
    const upload = await fetch(`${base}/api/transfer?${q}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        server: 'box', direction: 'upload',
        items: [{ local: path.join(localDir, 'to-upload.txt'), remote: '/uploaded-by-transfer.txt' }],
      }),
    }).then(r => r.json());
    assert.ok(upload.id, 'a transfer must report an id so its progress can be followed');
    // Waiting on existence would race: createWriteStream makes the file before
    // it writes a byte, so the assertion has to be on the content.
    const target = path.join(root, 'uploaded-by-transfer.txt');
    const landed = await until(
      () => fs.existsSync(target) && fs.readFileSync(target, 'utf8') === 'from this machine\n', 8000);
    assert.ok(landed, `the uploaded file must land on the server with its content, got ${
      fs.existsSync(target) ? JSON.stringify(fs.readFileSync(target, 'utf8')) : 'nothing'}`);
    ok('a file transfers from this machine to the server, bytes never touching the browser');

    // --- transfer: the server → this machine ---
    await fetch(`${base}/api/transfer?${q}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        server: 'box', direction: 'download',
        items: [{ local: path.join(localDir, 'pulled.md'), remote: '/README.md' }],
      }),
    });
    const pulledPath = path.join(localDir, 'pulled.md');
    const pulled = await until(
      () => fs.existsSync(pulledPath) && fs.readFileSync(pulledPath, 'utf8') === '# hello\n', 8000);
    assert.ok(pulled, `the downloaded file must land here with its content, got ${
      fs.existsSync(pulledPath) ? JSON.stringify(fs.readFileSync(pulledPath, 'utf8')) : 'nothing'}`);
    ok('and back the other way, which is the point of having two panes');

    // --- local operations ---
    const localJson = (route, body) => fetch(`${base}${route}?${q}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    await localJson('/api/local/mkdir', { path: path.join(localDir, 'made') });
    assert.ok(fs.existsSync(path.join(localDir, 'made')), 'mkdir must work locally too');
    await localJson('/api/local/rename', { from: path.join(localDir, 'made'), to: path.join(localDir, 'moved') });
    assert.ok(fs.existsSync(path.join(localDir, 'moved')), 'rename must work locally');
    await localJson('/api/local/delete', { path: path.join(localDir, 'moved'), isDirectory: true });
    assert.ok(!fs.existsSync(path.join(localDir, 'moved')), 'delete must work locally');
    assert.strictEqual((await fetch(`${base}/api/local/files?path=/tmp`)).status, 401,
      'reading this machine without the token would be worse than reading the server without it');
    ok('local mkdir, rename and delete work, and all of it requires the token');

    if (process.env.SSH_TEST_BACKEND === 'tssh') {
      await verifyMCPFiles(plane, root, scratch);
      ok('stdio MCP uploads/downloads binary and Unicode paths through tssh, preserving policy and approval gates');
    }

    // --- releasing ---
    plane.sftpPool.forEach((_, name) => plane.sftpPool.get(name));
    await plane.stop();
    assert.strictEqual(plane.sftpPool.size, 0, 'stopping must release pooled connections');
    ok('stopping the control plane releases every pooled connection');

    console.log(`\n✅ file tests passed (${passed} checks)`);
  } finally {
    for (const fn of cleanup) {
      try { await fn(); } catch { /* already gone */ }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
