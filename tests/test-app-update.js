// Release discovery and the desktop control-plane update API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ControlPlane } from '../src/control-plane.js';
import { findRelease } from '../src/release-check.js';
import { RELEASES_PAGE } from '../src/project-info.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'au-'));
process.env.SSH_MANAGER_HOME = home;
process.env.SSH_MANAGER_KEY_SOURCE = 'file';

function fakeUpdates(initial = {}) {
  let state = {
    currentVersion: '4.0.0-beta.3', status: 'idle', channel: 'preview',
    supported: true, releases: RELEASES_PAGE, ...initial,
  };
  const listeners = new Set();
  const calls = [];
  let beginDownload, finishDownload;
  const downloading = new Promise(resolve => { beginDownload = resolve; });
  const finish = new Promise(resolve => { finishDownload = resolve; });
  const set = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(state); };
  return {
    calls, listeners, set, downloading, finishDownload,
    snapshot: () => state,
    check: async () => { calls.push('check'); set({ status: 'available', version: '4.1.0', releaseUrl: 'https://github.com/chenqinru/mcp-ssh-manager/releases/tag/v4.1.0', checkedAt: '2026-10-26T10:00:00.000Z' }); },
    download: async () => {
      calls.push('download');
      set({ status: 'downloading', percent: 50 });
      beginDownload();
      await finish;
      set({ status: 'ready', percent: 100 });
    },
    install: async () => { calls.push('install'); set({ installing: true }); },
    quit: () => { calls.push('quit'); },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

async function start(options = {}) {
  const socketName = `${path.basename(home)}-${Math.random().toString(36).slice(2, 6)}`;
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\mcp-ssh-${socketName}`
    : path.join(home, `${socketName}.sock`);
  const plane = new ControlPlane({ socketPath, port: 0, auditPaths: [], vaultPath: path.join(home, 'vault.json'), ...options });
  const { url } = await plane.start();
  const base = new URL(url);
  const call = (route, init) => fetch(`${base.origin}${route}?${base.searchParams}`, init);
  return { plane, base, call };
}

try {
  const endpoint = 'https://api.github.com/repos/chenqinru/mcp-ssh-manager/releases';
  const release = (tag_name, flags) => ({ tag_name, ...flags });
  const stub = (expectedUrl, body) => async (url, options) => {
    assert.equal(url, expectedUrl);
    assert.equal(options.method ?? 'GET', 'GET');
    return Response.json(body);
  };
  assert.deepEqual(await findRelease('4.0.3', 'stable', stub(`${endpoint}/latest`, release('v4.1.0'))), {
    version: '4.1.0', releaseUrl: 'https://github.com/chenqinru/mcp-ssh-manager/releases/tag/v4.1.0',
  });
  assert.equal(await findRelease('4.1.0+fork.1', 'stable', stub(`${endpoint}/latest`, release('v4.1.0'))), null);
  const previews = [
    release('v4.2.0-beta.2', { prerelease: true }),
    release('v4.2.0-beta.10', { prerelease: true, html_url: 'https://example.invalid/installer' }),
    release('v5.0.0', { draft: true }),
    release('v4.1.0'),
  ];
  assert.deepEqual(await findRelease('4.2.0-beta.2', 'preview', stub(`${endpoint}?per_page=100`, previews)), {
    version: '4.2.0-beta.10', releaseUrl: 'https://github.com/chenqinru/mcp-ssh-manager/releases/tag/v4.2.0-beta.10',
  });
  assert.equal((await findRelease('4.2.0-beta.10', 'preview', stub(`${endpoint}?per_page=100`, [...previews, release('v4.2.0')]))).version, '4.2.0');
  const forkReleases = [release('v4.4.7-tssh.1', { prerelease: true }), release('v4.4.7-tssh.2', { prerelease: true })];
  assert.deepEqual(await findRelease('4.4.7-tssh.1', 'preview', stub(`${endpoint}?per_page=100`, forkReleases)), {
    version: '4.4.7-tssh.2', releaseUrl: 'https://github.com/chenqinru/mcp-ssh-manager/releases/tag/v4.4.7-tssh.2',
  });
  assert.equal(await findRelease('4.4.7-tssh.1', 'preview', stub(`${endpoint}?per_page=100`, [])), null);
  await assert.rejects(findRelease('4.0.3', 'stable', async () => new Response('', { status: 403 })), /HTTP 403/);
  ok('checks only fork release metadata, compares versions, and reports request failures');

  // ── outside the application ─────────────────────────────────────────────
  {
    const { plane, call } = await start();
    try {
      assert.equal((await call('/api/app-update')).status, 404);
      for (const action of ['check', 'download', 'install']) {
        assert.equal((await call(`/api/app-update/${action}`, { method: 'POST' })).status, 404);
      }
    } finally {
      await plane.stop();
    }
  }
  ok('without an application behind it (a browser tab, ssh-manager control) the endpoints do not exist');

  // ── inside it ───────────────────────────────────────────────────────────
  const updates = fakeUpdates();
  const { plane, base, call } = await start({ appUpdates: updates });
  try {
    assert.equal((await fetch(`${base.origin}/api/app-update`)).status, 401, 'token required like every other endpoint');
    let response = await call('/api/app-update');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      currentVersion: '4.0.0-beta.3', status: 'idle', channel: 'preview', supported: true, releases: RELEASES_PAGE,
    });
    ok('GET reports the running version, the state and the channel, and needs the token');

    assert.equal((await call('/api/app-update/download', { method: 'POST' })).status, 409);
    assert.equal((await call('/api/app-update/install', { method: 'POST' })).status, 409);
    assert.deepEqual(updates.calls, []);
    ok('download and install are refused until the update is in the required state');

    response = await call('/api/app-update/check', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.deepEqual(updates.calls, ['check']);
    const found = await response.json();
    assert.equal(found.status, 'available');
    assert.equal(found.version, '4.1.0');
    assert.match(found.releaseUrl, /\/releases\/tag\/v4\.1\.0$/);
    ok('check asks the application and answers with what it found');

    // The event stream: a change nobody asked for (a background check finding
    // something) must reach an open window.
    const controller = new AbortController();
    const stream = await call('/api/events', { signal: controller.signal });
    const reader = stream.body.getReader();
    const events = [];
    const reading = (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const line = frame.split('\n').find(row => row.startsWith('data:'));
            if (line) { try { events.push(JSON.parse(line.slice(5))); } catch { /* a comment frame */ } }
          }
        }
      } catch { /* aborted below */ }
    })();
    await pause(100);
    updates.set({ status: 'available', version: '4.2.0' });
    await pause(150);
    const pushed = events.find(event => event.type === 'app-update' && event.status === 'available');
    assert.ok(pushed, `the change is pushed on the stream (saw ${JSON.stringify(events.map(e => e.type))})`);
    assert.equal(pushed.version, '4.2.0');
    assert.equal(pushed.currentVersion, '4.0.0-beta.3');
    controller.abort();
    await reading;
    ok('a change made by the application reaches an open window on the event stream');

    assert.equal((await call('/api/app-update/install', { method: 'POST' })).status, 409);
    const downloading = call('/api/app-update/download', { method: 'POST' });
    await updates.downloading;
    try {
      assert.equal((await call('/api/app-update/download', { method: 'POST' })).status, 409);
    } finally {
      updates.finishDownload();
    }
    response = await downloading;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'ready');
    assert.deepEqual(updates.calls, ['check', 'download']);
    ok('download advances to ready without starting installation and refuses a duplicate download');

    const install = updates.install;
    updates.install = async () => { throw new Error('Could not launch the update helper'); };
    response = await call('/api/app-update/install', { method: 'POST' });
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /update helper/);
    assert.deepEqual(updates.calls, ['check', 'download']);
    updates.install = install;
    response = await call('/api/app-update/install', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, restarting: true });
    await pause(10);
    assert.deepEqual(updates.calls, ['check', 'download', 'install', 'quit']);
    assert.equal((await call('/api/app-update/install', { method: 'POST' })).status, 409);
    ok('install reports a restart only after the helper starts, then exits after sending the response');

    updates.set({ installing: false, supported: false, reason: 'linux-package' });
    for (const action of ['check', 'download', 'install']) {
      response = await call(`/api/app-update/${action}`, { method: 'POST' });
      assert.equal(response.status, 409, action);
      assert.equal((await response.json()).snapshot.releases, RELEASES_PAGE);
    }
    assert.deepEqual(updates.calls, ['check', 'download', 'install', 'quit']);
    ok('installations that cannot be replaced offer a releases link without calling the updater');
    updates.set({ supported: true, reason: undefined });

    // A provider that fails: the window gets the reason and the current state.
    updates.check = async () => { throw new Error('Updates are turned off in this build'); };
    response = await call('/api/app-update/check', { method: 'POST' });
    assert.equal(response.status, 500);
    const failure = await response.json();
    assert.match(failure.error, /turned off/);
    assert.equal(failure.snapshot.currentVersion, '4.0.0-beta.3');
    ok('a failing check is reported with its reason and the state it left');

    assert.equal((await call('/api/app-update/uninstall', { method: 'POST' })).status, 404);
    ok('unknown actions are not accepted');
  } finally {
    await plane.stop();
  }
  assert.equal(updates.listeners.size, 0, 'stopping the control plane unsubscribes from the application');
  ok('stopping the control plane stops listening to the application');

  console.log(`\n✅ application update tests passed (${passed} checks)`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
