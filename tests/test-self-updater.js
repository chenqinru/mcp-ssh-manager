import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSelfUpdater } from '../desktop/electron/self-updater.mjs';
import { RELEASES_API, RELEASES_PAGE } from '../src/project-info.js';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'self-updater-test-'));
const version = '4.4.7-tssh.2';
const asset = `SSH-Manager-${version}-setup.exe`;
const appImage = `SSH-Manager-${version}-x86_64.AppImage`;
const content = Buffer.from('The contents of a fixture installer');
const hash = data => createHash('sha256').update(data).digest('hex');
const manifest = () => ({ version, platform: 'win32', files: [{ name: asset, size: content.length, sha256: hash(content) }] });
const valid = manifest();
let behavior = 'ok';
let requested = [];
const server = http.createServer((req, res) => {
  requested.push(req.url);
  if (req.url === '/releases?per_page=100') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify([{ tag_name: `v${version}`, prerelease: true }]));
  }
  if (req.url.endsWith('release-manifest-win32.json')) {
    if (behavior === 'redirect') {
      res.writeHead(302, { Location: req.url });
      return res.end();
    }
    if (behavior === 'invalid-http') {
      res.writeHead(302, { Location: 'http://example.invalid/manifest' });
      return res.end();
    }
    const value = manifest();
    if (behavior === 'duplicate') value.files.push({ ...value.files[0] });
    if (behavior === 'different-platform') value.platform = 'darwin';
    if (behavior === 'larger') value.files[0].size++;
    if (behavior === 'smaller') value.files[0].size--;
    if (behavior === 'tampered') value.files[0].sha256 = hash('different bytes');
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(value));
  }
  if (req.url.endsWith('release-manifest-linux.json')) {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({
      version, platform: 'linux', files: [{ ...valid.files[0], name: appImage }],
    }));
  }
  if (req.url.endsWith(asset) || req.url.endsWith(appImage)) {
    const part = Math.floor(content.length / 2);
    res.write(content.subarray(0, part));
    // No Content-Length: the streaming meter must still handle early EOF or extra bytes.
    if (behavior === 'stall') return;
    return setTimeout(() => res.end(content.subarray(part)), 8);
  }
  res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

async function fixture(options = {}) {
  const target = { supported: true, kind: 'windows', path: 'C:\\My Programs\\SSH Manager' };
  const launched = [];
  const updater = await createSelfUpdater({
    currentVersion: '4.4.7-tssh.1', platform: 'win32', arch: 'x64', tmpRoot: home,
    downloadRoot: `${origin}/download/`, allowLoopbackHttp: true,
    request: (url, setup) => {
      assert.equal(url, `${RELEASES_API}?per_page=100`);
      return fetch(`${origin}/releases?per_page=100`, setup);
    },
    resolveTarget: () => target,
    prepare: async ({ artifact }) => ({ path: artifact }),
    launch: async args => {
      assert.equal(args.target.path, target.path);
      assert.deepEqual(await fs.readFile(args.artifact), content);
      assert.equal(args.sha256, valid.files[0].sha256);
      launched.push(args);
    },
    ...options,
  });
  return { updater, launched, target };
}

try {
  {
    const { updater, launched } = await fixture();
    const progress = [];
    updater.subscribe(snapshot => { if (snapshot.percent !== undefined) progress.push(snapshot.percent); });
    assert.equal(updater.snapshot().status, 'idle');
    await assert.rejects(updater.download(), { code: 'UPDATE_CONFLICT' });
    await assert.rejects(updater.install(), { code: 'UPDATE_CONFLICT' });
    await updater.check();
    assert.equal(updater.snapshot().status, 'available');
    assert.equal(updater.snapshot().releaseUrl, `${RELEASES_PAGE}/tag/v${version}`);
    assert.deepEqual(requested, ['/releases?per_page=100'], 'checking must not download anything');

    const running = updater.download();
    await assert.rejects(updater.download(), { code: 'UPDATE_CONFLICT' });
    await running;
    assert.equal(updater.snapshot().status, 'ready');
    assert.equal(progress[0], 0);
    assert.ok(progress.some(percent => percent > 0 && percent < 100));
    assert.equal(progress.at(-1), 100);
    assert.deepEqual(launched, [], 'download never starts installation');

    await updater.check();
    assert.equal(updater.snapshot().status, 'ready', 'background checks preserve a staged update');
    const installing = updater.install();
    await assert.rejects(updater.install(), { code: 'UPDATE_CONFLICT' });
    await installing;
    assert.equal(launched.length, 1);
    await updater.dispose();
    assert.equal((await fs.stat(launched[0].artifact)).size, content.length, 'the helper owns staged files after handoff');
    await fs.rm(launched[0].tempDir, { recursive: true });
  }
  console.log('✓ metadata, streaming progress, explicit install, duplicate protection and detached file ownership');

  {
    requested = [];
    const { updater } = await fixture({
      platform: 'linux',
      resolveTarget: () => ({ supported: true, kind: 'appimage', path: '/tmp/old.AppImage' }),
    });
    await updater.check();
    await updater.download();
    assert.equal(updater.snapshot().status, 'ready');
    assert.deepEqual(requested.slice(1), [
      `/download/v${version}/release-manifest-linux.json`,
      `/download/v${version}/${appImage}`,
    ]);
    await updater.dispose();
  }
  console.log('✓ Linux x64 uses the release AppImage filename emitted by electron-builder');

  for (const [mode, expected] of [
    ['tampered', /SHA-256/],
    ['larger', /bytes/],
    ['smaller', /Larger than/],
    ['duplicate', /no unique, valid entry/],
    ['different-platform', /does not describe/],
    ['redirect', /Too many redirects/],
    ['invalid-http', /HTTPS only/],
  ]) {
    behavior = mode;
    const { updater } = await fixture();
    await updater.check();
    await assert.rejects(updater.download(), expected, mode);
    assert.equal(updater.snapshot().status, 'error', mode);
    assert.equal(updater.snapshot().version, version, 'retain the update for retry');
    assert.deepEqual(await fs.readdir(home), [], 'delete a failed transfer');
    await updater.dispose();
  }
  console.log('✓ bad size, checksum, manifest and redirects are refused and cleaned up');

  behavior = 'stall';
  {
    const { updater } = await fixture();
    await updater.check();
    let signalProgress;
    const hasProgress = new Promise(resolve => { signalProgress = resolve; });
    updater.subscribe(snapshot => { if (snapshot.status === 'downloading' && snapshot.percent > 0) signalProgress(); });
    const rejected = assert.rejects(updater.download());
    await hasProgress;
    await updater.dispose();
    await rejected;
    assert.deepEqual(await fs.readdir(home), [], 'quitting aborts and deletes the partial file');
  }
  console.log('✓ normal shutdown cancels an unfinished download');

  behavior = 'ok';
  {
    const { updater } = await fixture();
    await updater.check();
    await updater.download();
    const [dir] = await fs.readdir(home);
    await fs.writeFile(path.join(home, dir, asset), Buffer.alloc(content.length, 0));
    await assert.rejects(updater.install(), /no longer matches/);
    assert.deepEqual(await fs.readdir(home), [], 'remove staged files when installation verification fails');
    await updater.dispose();
  }
  console.log('✓ installation independently verifies the staged archive before launching the helper');

  {
    requested = [];
    const { updater } = await fixture({ resolveTarget: () => ({ supported: false, reason: 'linux-package' }) });
    assert.equal(updater.snapshot().supported, false);
    assert.equal(updater.snapshot().releases, RELEASES_PAGE);
    await assert.rejects(updater.check(), { code: 'UPDATE_CONFLICT' });
    await assert.rejects(updater.download(), { code: 'UPDATE_CONFLICT' });
    assert.deepEqual(requested, []);
    await updater.dispose();
  }
  console.log('✓ an unsupported installation provides a link without any request');
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(home, { recursive: true, force: true });
}
