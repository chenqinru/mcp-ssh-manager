#!/usr/bin/env node
// The only desktop upload step. Runs in a separate job after every OS passed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseVersion } from './release-version.mjs';
import { validateArtifactNames } from '../desktop/electron/finalize-artifacts.mjs';
import { REPOSITORY } from '../src/project-info.js';

const PLATFORMS = ['darwin', 'win32', 'linux'];
const SIGNING_NOTES = {
  darwin: {
    adhoc: 'macOS apps are ad-hoc signed. Apple has not notarized the apps or disk images.',
    notarized: 'macOS apps and disk images are signed with Developer ID and notarized by Apple.',
  },
  win32: {
    unsigned: 'The Windows installer is unsigned. Windows SmartScreen may display a warning.',
    authenticode: 'The Windows installer uses Authenticode signing.',
  },
  linux: { none: 'Linux packages have SHA-256 checksums.' },
};

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readArtifacts(directory, version, expectedCommit) {
  const files = new Map();
  const signing = new Map();
  for (const platform of PLATFORMS) {
    const manifestPath = path.join(directory, `release-manifest-${platform}.json`);
    const manifestBytes = fs.readFileSync(manifestPath);
    const manifest = JSON.parse(manifestBytes);
    assert.equal(manifest.version, version, `${platform} manifest version mismatch`);
    assert.equal(manifest.platform, platform, 'Manifest platform mismatch');
    if (expectedCommit) assert.equal(manifest.commit, expectedCommit, 'Git tag changed after the build');
    validateArtifactNames(manifest.files.map(item => item.name), version, platform);
    for (const item of manifest.files) {
      assert.match(item.name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Artifact must be a safe filename');
      const file = path.join(directory, item.name);
      assert.ok(!files.has(file), `Duplicate release artifact: ${item.name}`);
      // Check the size and digest of the same read.
      const bytes = fs.readFileSync(file);
      assert.equal(bytes.length, item.size, `Artifact size changed after validation: ${item.name}`);
      assert.equal(sha256(bytes), item.sha256, `Artifact hash changed after validation: ${item.name}`);
      files.set(file, item.sha256);
    }
    files.set(manifestPath, sha256(manifestBytes));
    signing.set(platform, manifest.signing);
  }
  return { files, signing };
}

export function verifyArtifacts(directory, version, expectedCommit = null) {
  return [...readArtifacts(directory, version, expectedCommit).files.keys()];
}

function releaseNotes(signing) {
  const lines = PLATFORMS.map(platform => {
    const mode = signing.get(platform);
    assert.ok(Object.hasOwn(SIGNING_NOTES[platform], mode), `Missing or invalid signing mode for ${platform}`);
    return `- ${SIGNING_NOTES[platform][mode]}`;
  });
  return `### Installer verification\n\n${lines.join('\n')}\n- Release manifests list the SHA-256 checksum for each download.\n`;
}

function checkUploadedAssets(assets, expected) {
  const uploaded = new Set();
  for (const asset of assets) {
    const { name } = asset;
    assert.ok(expected.has(name), `Unexpected draft attachment: ${name}. Remove it before retrying.`);
    assert.ok(!uploaded.has(name), `Duplicate draft attachment: ${name}`);
    assert.equal(asset.state, 'uploaded', `Incomplete draft attachment: ${name}. Remove it before retrying.`);
    assert.equal(asset.digest, `sha256:${expected.get(name)}`,
      `GitHub asset checksum mismatch: ${name}. Remove the draft attachment before retrying.`);
    uploaded.add(name);
  }
  return uploaded;
}

export function publishRelease(gh, release, tagSha, files, notes) {
  const { tag, prerelease } = release;
  const expected = new Map([...files].map(([file, hash]) => [path.basename(file), hash]));
  const tagRef = `repos/{owner}/{repo}/git/ref/tags/${tag}`;
  const verifyTag = () => {
    assert.equal(gh(['api', tagRef, '--jq', '.object.sha']).trim(), tagSha, 'GitHub tag changed after checkout');
  };
  const view = () => JSON.parse(gh(['release', 'view', tag, '--json', 'databaseId,isDraft,isPrerelease,assets']));
  const requireDraft = draft => {
    assert.equal(draft.isDraft, true, 'This release is already public. Publish a new version.');
    assert.equal(draft.isPrerelease, prerelease, 'GitHub release channel differs from package version');
  };

  verifyTag();
  let draft;
  try {
    draft = view();
  } catch (error) {
    if (error.stderr?.trim() !== 'release not found') throw error;
    gh(['release', 'create', tag, '--verify-tag', '--draft', '--latest=false', '--title', tag,
      '--generate-notes', '--notes', notes, `--prerelease=${prerelease}`]);
    draft = view();
  }
  requireDraft(draft);
  const existing = checkUploadedAssets(draft.assets, expected);
  const pending = [...files.keys()].filter(file => !existing.has(path.basename(file)));
  if (pending.length) gh(['release', 'upload', tag, ...pending]);

  const uploaded = view();
  requireDraft(uploaded);
  assert.equal(uploaded.databaseId, draft.databaseId, 'The draft changed during upload');
  assert.equal(checkUploadedAssets(uploaded.assets, expected).size, expected.size, 'Missing uploaded release assets');
  verifyTag();
  gh(['release', 'edit', tag, '--verify-tag', '--draft=false', `--prerelease=${prerelease}`, `--latest=${!prerelease}`]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const repository = new URL(REPOSITORY).pathname.slice(1);
  assert.equal(process.env.GH_REPO, repository, `Desktop publication requires GH_REPO=${repository}`);
  assert.ok(process.env.RELEASE_TAG, 'Set RELEASE_TAG to the exact version tag');
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  const release = releaseVersion(version, process.env.RELEASE_TAG);
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const commit = git(['rev-parse', 'HEAD']);
  const tagRef = `refs/tags/${release.tag}`;
  assert.equal(git(['rev-parse', `${tagRef}^{commit}`]), commit, 'Publication requires checkout of the exact Git tag');
  const { files, signing } = readArtifacts(process.argv[2], version, commit);
  const gh = args => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  publishRelease(gh, release, git(['rev-parse', tagRef]), files, releaseNotes(signing));
}
