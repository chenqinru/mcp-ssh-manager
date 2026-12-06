import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getUpdateTarget, prepareUpdate, launchUpdate } from './update-platform.mjs';

const SOURCE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const APP_ARTIFACT = 'SSH-Manager';

function conflict(message) {
  return Object.assign(new Error(message), { code: 'UPDATE_CONFLICT' });
}

function assetName(version, platform, arch, appImageSuffix) {
  const suffix = platform === 'darwin' ? `${arch}.zip`
    : platform === 'win32' ? 'setup.exe' : appImageSuffix;
  return `${APP_ARTIFACT}-${version}-${suffix}`;
}

async function verifyFile(file, expected) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    if (size > expected.size) throw new Error('The staged update grew after verification');
    hash.update(chunk);
  }
  if (size !== expected.size || hash.digest('hex') !== expected.sha256) {
    throw new Error('The staged update no longer matches the release checksum');
  }
}

/**
 * Manage a single desktop update. The control plane only supplies actions,
 * never paths, versions, credentials or a download source. The tests can
 * substitute an explicit loopback Releases endpoint and local fixture target.
 */
export async function createSelfUpdater({
  currentVersion,
  channel = currentVersion.split('+')[0].includes('-') ? 'preview' : 'stable',
  engineRoot = SOURCE_ROOT,
  appId,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  appImage = process.env.APPIMAGE,
  parentPid = process.pid,
  enabled = true,
  request = globalThis.fetch,
  downloadRoot,
  allowLoopbackHttp = false,
  tmpRoot = os.tmpdir(),
  env = process.env,
  logPath,
  resolveTarget = getUpdateTarget,
  prepare = prepareUpdate,
  launch = launchUpdate,
} = {}) {
  const engineModule = name => import(pathToFileURL(path.join(engineRoot, 'src', name)).href);
  const [{ findRelease }, { RELEASES_PAGE }, { readManifest, download, LINUX_X64_APPIMAGE_SUFFIX }] = await Promise.all([
    engineModule('release-check.js'), engineModule('project-info.js'), engineModule('desktop-install.js'),
  ]);
  const root = new URL(downloadRoot || `${RELEASES_PAGE}/download/`);
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  if (root.username || root.password || root.search || root.hash) throw new Error('Invalid release download URL');

  const targetNow = () => enabled
    ? resolveTarget({ platform, arch, execPath, appImage, appVersion: currentVersion, appId, env })
    : { supported: false, reason: 'disabled' };
  const target = targetNow();
  const listeners = new Set();
  const abort = new AbortController();
  let state = { currentVersion, channel, releases: RELEASES_PAGE, supported: target.supported, reason: target.reason, status: 'idle' };
  let active;
  let staged;
  let tempDir;
  let handedOver = false;
  let disposed = false;

  const snapshot = () => ({ ...state });
  const publish = patch => {
    state = { ...state, ...patch };
    for (const listener of listeners) {
      try { listener(snapshot()); } catch { /* one listener must not interrupt the update */ }
    }
  };
  const clearFiles = async () => {
    staged = undefined;
    if (!tempDir) return;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    tempDir = undefined;
  };
  const reportError = (error, patch = {}) => {
    publish({ status: 'error', installing: false, percent: undefined,
      error: String(error?.message || error).split('\n')[0].slice(0, 300), ...patch });
  };
  const run = action => {
    // Register the work before any start/progress listener can re-enter.
    const task = Promise.resolve().then(action);
    active = task;
    void task.then(() => { active = undefined; }, () => { active = undefined; });
    return task;
  };
  const requireTarget = () => {
    if (disposed) throw conflict('The application is shutting down');
    const result = targetNow();
    if (!result.supported) {
      publish({ supported: false, reason: result.reason });
      throw conflict('In-app updates are unavailable. See GitHub Releases.');
    }
    return result;
  };

  return {
    snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async check() {
      if (state.status === 'checking' && active) return active;
      if (active || state.status === 'ready' || handedOver) return snapshot();
      requireTarget();
      return run(async () => {
        publish({ status: 'checking', error: undefined });
        try {
          const release = await findRelease(currentVersion, channel, (url, options) => request(url, {
            ...options, signal: combineSignals(abort.signal, options.signal),
          }));
          publish({
            status: release ? 'available' : 'idle', checkedAt: new Date().toISOString(),
            version: release?.version, releaseUrl: release?.releaseUrl,
          });
          return snapshot();
        } catch (error) {
          reportError(error, { checkedAt: new Date().toISOString() });
          throw error;
        }
      });
    },
    async download() {
      if (active || handedOver || !state.version || !['available', 'error'].includes(state.status)) {
        throw conflict('There is no update on offer to download');
      }
      const target = requireTarget();
      const version = state.version;
      if (!VERSION.test(version)) throw new Error('Invalid release version');
      return run(async () => {
        publish({ status: 'downloading', percent: 0, error: undefined });
        try {
          await clearFiles();
          tempDir = await fs.mkdtemp(path.join(tmpRoot, 'ssh-manager-update-'));
          await fs.chmod(tempDir, 0o700);
          const base = new URL(`v${encodeURIComponent(version)}/`, root);
          const name = assetName(version, platform, arch, LINUX_X64_APPIMAGE_SUFFIX);
          const files = await readManifest(base, version, platform, allowLoopbackHttp, abort.signal);
          const matches = files.filter(item => item?.name === name);
          const entry = matches[0];
          if (matches.length !== 1 || !Number.isSafeInteger(entry.size) || entry.size <= 0
              || !/^[0-9a-f]{64}$/.test(String(entry.sha256))) {
            throw new Error(`The release manifest has no unique, valid entry for ${name}`);
          }
          const artifact = path.join(tempDir, name);
          const got = await download(new URL(encodeURIComponent(name), base), artifact, entry.size, bytes => {
            const percent = Math.min(99, Math.floor(bytes / entry.size * 100));
            if (percent !== state.percent) publish({ percent });
          }, allowLoopbackHttp, abort.signal);
          if (got.size !== entry.size) throw new Error(`Downloaded ${got.size} bytes; expected ${entry.size}`);
          if (got.sha256 !== entry.sha256) throw new Error('SHA-256 does not match the release manifest');
          const prepared = await prepare({ target, artifact, version, appId, tempDir });
          staged = { target, artifact, prepared, entry };
          publish({ status: 'ready', percent: 100 });
          return snapshot();
        } catch (error) {
          try {
            await clearFiles();
          } finally {
            reportError(error);
          }
          throw error;
        }
      });
    },
    async install() {
      if (active || handedOver || state.status !== 'ready' || !staged) {
        throw conflict('No update has been downloaded yet');
      }
      const target = requireTarget();
      return run(async () => {
        publish({ installing: true, error: undefined });
        try {
          if (target.path !== staged.target.path || target.kind !== staged.target.kind
              || target.identity !== staged.target.identity) {
            throw new Error('The installation location changed. Download the update again.');
          }
          await verifyFile(staged.artifact, staged.entry);
          await launch({ target, artifact: staged.artifact, prepared: staged.prepared, tempDir, parentPid,
            env, logPath, sha256: staged.entry.sha256, size: staged.entry.size });
          // The helper keeps the files until replacement and restart are done.
          handedOver = true;
        } catch (error) {
          try {
            await clearFiles();
          } finally {
            reportError(error);
          }
          throw error;
        }
      });
    },
    async dispose() {
      disposed = true;
      abort.abort();
      listeners.clear();
      try {
        await active;
      } catch { /* the running operation reported its error */ }
      if (!handedOver) await clearFiles();
    },
  };
}

// Electron's current Node runtime supports AbortSignal.any; its checkJs tests
// also run on older Node 18 builds, where a single linked controller suffices.
function combineSignals(signal, timeoutSignal) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeoutSignal]);
  const linked = new AbortController();
  for (const source of [signal, timeoutSignal]) {
    if (source.aborted) linked.abort(source.reason);
    else source.addEventListener('abort', () => linked.abort(source.reason), { once: true });
  }
  return linked.signal;
}
