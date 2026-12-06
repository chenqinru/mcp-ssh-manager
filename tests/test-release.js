import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseVersion } from '../scripts/release-version.mjs';
import { finalizeArtifacts, digest } from '../desktop/electron/finalize-artifacts.mjs';
import { publishRelease, verifyArtifacts } from '../scripts/publish-desktop.mjs';

assert.equal(releaseVersion('4.0.0', 'v4.0.0').npmTag, 'latest');
for (const version of ['4.0.0-rc.1', '4.0.0-beta.2', '4.1.0-next.0', '4.4.7-tssh.1']) {
  const result = releaseVersion(version, `v${version}`);
  assert.equal(result.npmTag, 'next');
  assert.equal(result.prerelease, true);
  assert.notEqual(result.channel, 'latest');
}
assert.throws(() => releaseVersion('4.0.0', 'v4'), /exact version tag/);
assert.throws(() => releaseVersion('4.0.0-rc.1', 'v4.0.0'), /exact version tag/);
assert.throws(() => releaseVersion('4.0.0-1'), /named prerelease/);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-release-test-'));
const yaml = { load: JSON.parse, dump: data => JSON.stringify(data) };
try {
  // What electron-builder actually writes for the GitHub provider: the
  // `latest` channel files, for a prerelease too. The first version of this
  // test invented `rc-mac.yml`, agreed with a script that expected it, and both
  // were wrong — the first real prerelease build failed on it.
  const version = '4.4.7-tssh.1';
  for (const [platform, suffixes, feed] of [
    ['darwin', ['arm64.zip', 'x64.zip', 'arm64.dmg', 'x64.dmg'], 'latest-mac.yml'],
    ['win32', ['setup.exe'], 'latest.yml'],
    ['linux', ['x86_64.AppImage', 'amd64.deb'], 'latest-linux.yml'],
  ]) {
    const dir = path.join(scratch, platform);
    fs.mkdirSync(dir);
    const names = suffixes.map(suffix => `SSH Manager-${version}-${suffix}`);
    for (const name of names) fs.writeFileSync(path.join(dir, name), `final signed bytes ${name}`);
    fs.writeFileSync(path.join(dir, feed), JSON.stringify({ version, files: names.map(name => ({ url: name.replace(/ /g, '-'), sha512: 'before-stapling', size: 1 })) }));
    const manifest = await finalizeArtifacts(dir, version, platform, { yaml, rebuildBlockmaps: false });
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, feed)));
    for (const file of metadata.files) {
      assert.equal(file.sha512, digest(path.join(dir, file.url)), 'feed must hash final signed/stapled bytes');
      assert.equal(file.size, fs.statSync(path.join(dir, file.url)).size);
    }
    assert.equal(metadata.path, metadata.files[0].url);
    assert.equal(manifest.version, version);
    for (const name of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, name), path.join(scratch, name));
  }
  const files = verifyArtifacts(scratch, version);
  assert.ok(files.length >= 10);
  assert.throws(() => verifyArtifacts(scratch, '4.0.0'), /4.0.0/);
  const linuxManifestPath = path.join(scratch, 'release-manifest-linux.json');
  const linuxManifestText = fs.readFileSync(linuxManifestPath, 'utf8');
  const incompleteManifest = JSON.parse(linuxManifestText);
  incompleteManifest.files = incompleteManifest.files.filter(file => !file.name.endsWith('.deb'));
  fs.writeFileSync(linuxManifestPath, JSON.stringify(incompleteManifest));
  assert.throws(() => verifyArtifacts(scratch, version), /Missing .deb/);
  const unsafeManifest = JSON.parse(linuxManifestText);
  const appImage = unsafeManifest.files.find(file => file.name.endsWith('.AppImage'));
  appImage.name = `nested/../${appImage.name}`;
  fs.writeFileSync(linuxManifestPath, JSON.stringify(unsafeManifest));
  assert.throws(() => verifyArtifacts(scratch, version), /safe filename/);
  fs.writeFileSync(linuxManifestPath, linuxManifestText);

  const victim = files.find(file => file.endsWith('.dmg'));
  const original = fs.readFileSync(victim);
  fs.appendFileSync(victim, ' changed after verification');
  assert.throws(() => verifyArtifacts(scratch, version), /Artifact size changed/);
  fs.writeFileSync(victim, Buffer.alloc(original.length));
  assert.throws(() => verifyArtifacts(scratch, version), /Artifact hash changed/);

  // A channel-named file is not what the GitHub provider publishes, and an
  // updater could be pointed at the wrong one.
  const rejected = path.join(scratch, 'wrong-channel');
  fs.mkdirSync(rejected);
  fs.writeFileSync(path.join(rejected, 'beta.yml'), '{}');
  await assert.rejects(() => finalizeArtifacts(rejected, version, 'win32', { yaml, rebuildBlockmaps: false }), /Unexpected update metadata/);

  const release = releaseVersion(version);
  const tagSha = 'f'.repeat(40);
  const sampleAsset = 'SSH-Manager-4.4.7-tssh.1-setup.exe';
  const sha = '1'.repeat(64);
  const sampleManifest = 'release-manifest-win32.json';
  const sampleFiles = new Map([[sampleAsset, sha], [sampleManifest, sha]]);
  const uploadInfo = name => ({ name, state: 'uploaded', digest: `sha256:${sha}` });
  function fakeGitHub({ initial = null, badDigest = false, extraUpload = false, remoteTag = tagSha } = {}) {
    const calls = [];
    let draft = initial;
    const run = args => {
      calls.push(args);
      if (args[0] === 'api') return remoteTag;
      assert.equal(args[2], release.tag);
      switch (args[1]) {
      case 'view':
        if (!draft) throw Object.assign(new Error('not found'), { stderr: 'release not found\n' });
        return JSON.stringify(draft);
      case 'create':
        draft = { databaseId: 7, isDraft: true, isPrerelease: true, assets: [] };
        assert.ok(args.includes('--verify-tag') && args.includes('--draft') && args.includes('--prerelease=true'));
        return '';
      case 'upload':
        assert.ok(!args.includes('--clobber'));
        draft.assets.push(...args.slice(3).map(uploadInfo));
        if (badDigest) draft.assets[0].digest = 'sha256:wrong';
        if (extraUpload) draft.assets.push(uploadInfo('unvalidated.exe'));
        return '';
      case 'edit':
        assert.ok(args.includes('--draft=false') && args.includes('--latest=false'));
        return '';
      default:
        throw new Error(`Unexpected GitHub command: ${args.join(' ')}`);
      }
    };
    return { calls, run };
  }
  const created = fakeGitHub();
  publishRelease(created.run, release, tagSha, sampleFiles, 'Test notes');
  assert.deepEqual(created.calls.map(args => args[0] === 'api' ? 'check-tag' : args[1]),
    ['check-tag', 'view', 'create', 'view', 'upload', 'view', 'check-tag', 'edit']);

  const published = fakeGitHub({ initial: { isDraft: false, isPrerelease: true } });
  assert.throws(() => publishRelease(published.run, release, tagSha, sampleFiles, ''), /already public/);
  assert.equal(published.calls.length, 2);

  const existingDraft = assets => ({ databaseId: 7, isDraft: true, isPrerelease: true, assets });
  const resumed = fakeGitHub({ initial: existingDraft([uploadInfo(sampleManifest)]) });
  publishRelease(resumed.run, release, tagSha, sampleFiles, '');
  assert.deepEqual(resumed.calls.find(args => args[1] === 'upload'), ['release', 'upload', release.tag, sampleAsset]);
  assert.ok(!resumed.calls.some(args => args[1] === 'create'));

  const unexpected = fakeGitHub({ initial: existingDraft([uploadInfo('unvalidated.exe')]) });
  assert.throws(() => publishRelease(unexpected.run, release, tagSha, sampleFiles, ''), /Unexpected draft attachment/);
  assert.equal(unexpected.calls.length, 2);

  const mismatch = fakeGitHub({ initial: existingDraft([]), badDigest: true });
  assert.throws(() => publishRelease(mismatch.run, release, tagSha, sampleFiles, ''), /asset checksum mismatch/);
  assert.ok(!mismatch.calls.some(args => args[1] === 'create' || args[1] === 'edit'));

  const extra = fakeGitHub({ initial: existingDraft([]), extraUpload: true });
  assert.throws(() => publishRelease(extra.run, release, tagSha, sampleFiles, ''), /Unexpected draft attachment/);
  assert.ok(!extra.calls.some(args => args[1] === 'edit'));

  const moved = fakeGitHub({ remoteTag: '0'.repeat(40) });
  assert.throws(() => publishRelease(moved.run, release, tagSha, sampleFiles, ''), /tag changed/);
  assert.equal(moved.calls.length, 1);
  console.log('Release channels, exact version tags, final artifact hashes and tamper detection passed.');

  // The interface is generated, never committed. What reaches users is unchanged
  // (the package and the app carry the built interface); these guards keep it so.
  const root = new URL('..', import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(manifest.scripts.prepack, 'node scripts/build-interface.mjs', 'the package must build the interface when it is packed');
  assert.equal(manifest.scripts['build:ui'], manifest.scripts.prepack, 'build:ui and prepack must be the same build');
  const npmignore = fs.readFileSync(new URL('.npmignore', root), 'utf8').split('\n').map(line => line.trim());
  assert.ok(npmignore.includes('!dist/ui/**'), '.npmignore must let the built interface into the package');
  assert.ok(npmignore.includes('ui/'), 'the interface sources must stay out of the package');
  const gitignore = fs.readFileSync(new URL('.gitignore', root), 'utf8').split('\n').map(line => line.trim());
  assert.ok(gitignore.includes('dist/') && !gitignore.includes('!dist/ui/'), 'dist/ is generated and must be ignored, dist/ui included');
  // `prepack` runs inside `npm pack --json`, whose stdout is machine-read by
  // scripts/test-upgrade-from-published.mjs: the build script must only use stderr.
  assert.ok(!/console\.log\(/.test(fs.readFileSync(new URL('scripts/build-interface.mjs', root), 'utf8')), 'build-interface.mjs must not write to stdout');
  const tracked = spawnSync('git', ['ls-files', 'dist'], { cwd: fileURLToPath(root), encoding: 'utf8' });
  if (tracked.status === 0) assert.equal(tracked.stdout.trim(), '', 'no generated output may be tracked by git');
  for (const workflow of ['test.yml', 'release-desktop.yml']) {
    const text = fs.readFileSync(new URL(`.github/workflows/${workflow}`, root), 'utf8');
    assert.ok(!/git diff --exit-code -- dist\/ui/.test(text), `${workflow} must not compare against a committed interface`);
  }
  console.log('The interface is generated at packaging: prepack builds it, nothing generated is tracked, the package still ships it.');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
