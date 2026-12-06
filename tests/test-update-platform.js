import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getUpdateTarget, launchUpdate, prepareUpdate } from '../desktop/electron/update-platform.mjs';

const run = promisify(execFile);
const appId = 'io.github.chenqinru.ssh-manager.update-fixture';
const version = '4.4.7-tssh.1';
const nextVersion = '4.4.7-tssh.2';

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function waitForFileState(file, present, message) {
  for (let count = 0; count < 100; count++) {
    if (await exists(file) === present) return;
    await delay(100);
  }
  throw new Error(message);
}

async function restart({ target, artifact, prepared, tempDir, logPath, env, changeBeforeQuit }) {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exit = once(parent, 'exit');
  const bytes = await fs.readFile(artifact);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    await launchUpdate({
      target, artifact, prepared, tempDir, parentPid: parent.pid, logPath, env, sha256, size: bytes.length,
    });
    assert.ok(await exists(tempDir));
    const before = await fs.lstat(target.path, { bigint: true });
    assert.equal(`${before.dev}:${before.ino}`, target.identity, 'the helper waits for the parent before replacing');
    await changeBeforeQuit?.();
  } finally {
    parent.kill();
    await exit;
  }
  await waitForFileState(tempDir, false, 'The detached updater did not clean up its staging directory');
  return fs.readFile(logPath, 'utf8');
}

async function writeAppImage(file, bytes) {
  const header = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 2]);
  const binary = Buffer.from(bytes);
  header.copy(binary);
  await fs.writeFile(file, binary, { mode: 0o755 });
}

async function testLinuxDetection(root) {
  const targetPath = path.join(root, 'SSH Manager.AppImage');
  const mount = await fs.mkdtemp(path.join(root, '.mount_ssh-manager-'));
  const execPath = path.join(mount, 'ssh-manager-desktop');
  await fs.writeFile(execPath, 'fixture');
  await writeAppImage(targetPath, Buffer.alloc(11));
  const options = { platform: 'linux', arch: 'x64', appImage: targetPath, execPath, env: { APPDIR: mount } };
  assert.equal(getUpdateTarget(options).path, targetPath);
  assert.equal(getUpdateTarget({ ...options, appImage: '' }).reason, 'appimage-required');
  assert.equal(getUpdateTarget({ ...options, execPath: targetPath }).reason, 'appimage-required');
  assert.equal(getUpdateTarget({ ...options, arch: 'arm64' }).reason, 'unsupported-architecture');
  assert.equal(getUpdateTarget({ ...options, isPackaged: false }).reason, 'development');
  if (process.getuid?.() !== 0 && process.platform !== 'win32') {
    await fs.chmod(targetPath, 0o555);
    try {
      assert.equal(getUpdateTarget(options).reason, 'install-path-unwritable');
    } finally {
      await fs.chmod(targetPath, 0o755);
    }
  }
  const tempDir = await fs.mkdtemp(path.join(root, 'linux-detect-'));
  const artifact = path.join(tempDir, 'next.AppImage');
  await fs.copyFile(targetPath, artifact);
  assert.deepEqual(await prepareUpdate({ target: getUpdateTarget(options), artifact, tempDir }), { path: artifact });
  await fs.writeFile(artifact, 'wrong format');
  await assert.rejects(prepareUpdate({ target: getUpdateTarget(options), artifact, tempDir }), /valid installer/);
  console.log('✓ AppImage runtime, architecture and valid artifact checks');
  return options;
}

async function testLinuxRestart(root, options) {
  const { appImage: targetPath } = options;
  await writeAppImage(targetPath, await fs.readFile('/bin/true'));
  for (const [binary, accepted] of [['/bin/false', false], ['/usr/bin/env', true]]) {
    const target = getUpdateTarget(options);
    const tempDir = await fs.mkdtemp(path.join(root, 'linux-restart-'));
    const artifact = path.join(tempDir, 'next.AppImage');
    await writeAppImage(artifact, await fs.readFile(binary));
    const updated = await fs.readFile(artifact);
    const previous = await fs.readFile(targetPath);
    const prepared = await prepareUpdate({ target, artifact, tempDir });
    const logPath = path.join(root, `helper-${accepted}.log`);
    const APPDIR = options.env.APPDIR;
    const log = await restart({
      target, artifact, prepared, tempDir, logPath,
      env: { PATH: `${APPDIR}/usr/bin:/bin`, APPDIR, APPIMAGE: targetPath, OWD: root, UPDATE_FIXTURE: 'linux' },
    });
    if (accepted) {
      assert.match(log, /The update was installed and launched/);
      assert.match(log, /^PATH=\/bin$/m);
      assert.match(log, /^UPDATE_FIXTURE=linux$/m);
      assert.doesNotMatch(log, /^(?:APPDIR|APPIMAGE|OWD)=/m);
      assert.deepEqual(await fs.readFile(targetPath), updated);
      assert.equal((await fs.stat(targetPath)).mode & 0o777, 0o755);
    } else {
      assert.match(log, /Restored the previous installation/);
      assert.deepEqual(await fs.readFile(targetPath), previous);
    }
  }
  console.log('✓ AppImage detached replacement, failed-launch rollback and clean restart environment');
}

async function fixtureBundle(directory, bundleVersion, { symlink = 'A', broken = false } = {}) {
  const bundle = path.join(directory, 'SSH Manager.app');
  const contents = path.join(bundle, 'Contents');
  const versions = path.join(contents, 'Frameworks', 'fixture.framework', 'Versions');
  const bin = path.join(contents, 'MacOS', 'SSH Manager');
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.mkdir(path.join(versions, 'A'), { recursive: true });
  await fs.symlink(symlink, path.join(versions, 'Current'));
  const executable = broken ? 'not an executable file' : [
    '#!/bin/sh',
    'set -eu',
    'marker="${0%/*}/../../../launched-version"',
    `printf '%s\\n' '${bundleVersion}' > "$marker.tmp"`,
    '/bin/mv "$marker.tmp" "$marker"',
    '',
  ].join('\n');
  await fs.writeFile(bin, executable, { mode: 0o755 });
  await fs.writeFile(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${appId}</string>
  <key>CFBundleVersion</key><string>${bundleVersion}</string>
  <key>CFBundleShortVersionString</key><string>${bundleVersion}</string>
  <key>CFBundleExecutable</key><string>SSH Manager</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSBackgroundOnly</key><true/>
</dict></plist>`);
  return { bundle, bin };
}

async function testMac(root) {
  const installed = await fixtureBundle(path.join(root, 'Install path & spaces'), version);
  const options = { platform: 'darwin', appId, execPath: installed.bin, appVersion: version };
  const target = getUpdateTarget(options);
  assert.equal(target.path, installed.bundle);
  assert.equal(getUpdateTarget({ ...options, appId: 'invalid.id' }).supported, false);
  assert.equal(getUpdateTarget({ ...options, execPath: '/tmp/AppTranslocation/example' }).reason, 'mac-translocated');
  const parentDir = path.dirname(installed.bundle);
  if (process.getuid() !== 0) {
    await fs.chmod(parentDir, 0o555);
    try {
      assert.equal(getUpdateTarget(options).reason, 'install-path-unwritable');
    } finally {
      await fs.chmod(parentDir, 0o755);
    }
  }
  const failedDir = await fs.mkdtemp(path.join(root, 'mac-rollback-'));
  const failedArtifact = path.join(failedDir, 'failed.zip');
  const launchMarker = path.join(parentDir, 'launched-version');
  const broken = await fixtureBundle(path.join(root, 'Broken'), nextVersion, { broken: true });
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', broken.bundle, failedArtifact]);
  const brokenPrepared = await prepareUpdate({ target, artifact: failedArtifact, tempDir: failedDir, version: nextVersion, appId });
  const failedLog = await restart({
    target, artifact: failedArtifact, prepared: brokenPrepared, tempDir: failedDir, logPath: path.join(root, 'mac-rollback.log'),
  });
  assert.match(failedLog, /could not start the installed update/);
  assert.match(failedLog, /Restored the previous installation/);
  assert.equal(getUpdateTarget(options).identity, target.identity);
  await waitForFileState(launchMarker, true, 'The restored fixture did not restart');
  assert.equal((await fs.readFile(launchMarker, 'utf8')).trim(), version);
  await fs.unlink(launchMarker);
  assert.deepEqual(await fs.readdir(parentDir), ['SSH Manager.app']);

  const tempDir = await fs.mkdtemp(path.join(root, 'mac-restart-'));
  const artifact = path.join(tempDir, 'next.zip');
  const next = await fixtureBundle(path.join(root, 'Next'), nextVersion);
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', next.bundle, artifact]);
  const input = { target, artifact, tempDir, version: nextVersion, appId };
  await assert.rejects(prepareUpdate({ ...input, version }), /identifier or version/);
  await assert.rejects(prepareUpdate({ ...input, appId: 'invalid.id' }), /identifier or version/);
  const bad = await fixtureBundle(path.join(root, 'Invalid'), nextVersion, { symlink: root });
  const badArtifact = path.join(tempDir, 'invalid.zip');
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', bad.bundle, badArtifact]);
  await assert.rejects(prepareUpdate({ ...input, artifact: badArtifact }), /unsafe symbolic link/);
  const prepared = await prepareUpdate(input);
  const log = await restart({ target, artifact, prepared, tempDir, logPath: path.join(root, 'mac-helper.log') });
  assert.match(log, /The update was installed and launched/);
  assert.equal(getUpdateTarget(options).supported, false);
  assert.equal(getUpdateTarget({ ...options, appVersion: nextVersion }).path, installed.bundle);
  await waitForFileState(launchMarker, true, 'The replacement fixture did not start');
  assert.equal((await fs.readFile(launchMarker, 'utf8')).trim(), nextVersion);
  await fs.unlink(launchMarker);
  assert.deepEqual(await fs.readdir(parentDir), ['SSH Manager.app']);
  console.log('✓ macOS bundle/version checks, read-only detection, internal links, replacement and rollback');
}

async function testWindows(root) {
  const directory = path.join(root, 'Windows install & spaces');
  await fs.mkdir(directory);
  const execPath = path.join(directory, 'SSH Manager.exe');
  await fs.writeFile(execPath, 'running Windows fixture');
  const target = getUpdateTarget({ platform: 'win32', arch: 'x64', execPath });
  assert.equal(target.path, execPath);
  const tempDir = await fs.mkdtemp(path.join(root, 'windows-stage-'));
  const artifact = path.join(tempDir, 'setup.exe');
  const bytes = Buffer.alloc(68);
  bytes.write('MZ');
  bytes.writeUInt32LE(64, 60);
  bytes.write('PE\0\0', 64);
  await fs.writeFile(artifact, bytes);
  assert.deepEqual(await prepareUpdate({ target, artifact, tempDir }), { path: artifact });
  await fs.writeFile(artifact, 'invalid installer');
  await assert.rejects(prepareUpdate({ target, artifact, tempDir }), /valid installer/);
  const script = await fs.readFile(new URL('../desktop/electron/update-helper.ps1', import.meta.url), 'utf8');
  assert.match(script, /\$start\.FileName = \$Installer/u);
  assert.match(script, /\$start\.UseShellExecute = \$false/u);
  assert.match(script, /\$start\.Arguments = '\/S \/D=' \+ \[System\.IO\.Path\]::GetDirectoryName\(\$Target\)/u);
  assert.match(script, /Get-FileHash -LiteralPath \$Installer -Algorithm SHA256/u);
  console.log('✓ Windows native installer validation and raw unquoted NSIS directory argument');
}

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-manager-platform-')));
try {
  const linux = await testLinuxDetection(root);
  if (process.platform === 'linux') await testLinuxRestart(root, linux);
  if (process.platform === 'darwin') await testMac(root);
  await testWindows(root);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
