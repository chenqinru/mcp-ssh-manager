import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAC_BUNDLE = 'SSH Manager.app';
const WINDOWS_EXE = 'SSH Manager.exe';
const PLIST_BUDDY = '/usr/libexec/PlistBuddy';
const DITTO = '/usr/bin/ditto';
const UNZIP = '/usr/bin/unzip';
const ARCHES = new Set(['x64', 'arm64']);
const APPIMAGE_HEADER = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x41, 0x49, 2]);
const CHILD_OPTIONS = { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 };
// eslint-disable-next-line no-control-regex -- archive paths cannot contain control characters.
const ARCHIVE_PATH_CONTROL = /[\\\u0000-\u001f\u007f]/u;

function unsupported(reason) {
  return { supported: false, reason };
}

function inside(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readPrefix(file, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function isAppImage(file) {
  const bytes = readPrefix(file, APPIMAGE_HEADER.length);
  return bytes.subarray(0, 4).equals(APPIMAGE_HEADER.subarray(0, 4))
    && bytes.subarray(8).equals(APPIMAGE_HEADER.subarray(8));
}

function macProperty(bundle, name) {
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  return execFileSync(PLIST_BUDDY, ['-c', `Print :${name}`, plist], {
    encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Detect support using only the local installation, before contacting GitHub.
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {string} [options.execPath]
 * @param {string} [options.appImage]
 * @param {string} [options.appVersion]
 * @param {string} [options.appId]
 * @param {boolean} [options.isPackaged]
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export function getUpdateTarget({
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  appImage = process.env.APPIMAGE,
  appVersion,
  appId,
  isPackaged = true,
  env = process.env,
} = {}) {
  if (!isPackaged) return unsupported('development');
  if (!['darwin', 'win32', 'linux'].includes(platform)) return unsupported('unsupported-platform');
  if (!ARCHES.has(arch) || (platform === 'linux' && arch !== 'x64')) return unsupported('unsupported-architecture');

  try {
    if (platform === 'linux') {
      if (!appImage || !path.isAbsolute(appImage) || !env.APPDIR || !path.isAbsolute(env.APPDIR)
          || !inside(fs.realpathSync(env.APPDIR), fs.realpathSync(execPath))) {
        return unsupported('appimage-required');
      }
      const target = inspectTarget('appimage', appImage);
      if (target.supported && !isAppImage(target.path)) return unsupported('appimage-required');
      return target;
    }
    if (platform === 'win32') {
      if (path.basename(execPath).toLowerCase() !== WINDOWS_EXE.toLowerCase()) {
        return unsupported('install-path-unavailable');
      }
      return inspectTarget('windows', execPath);
    }
    if (execPath.split(path.sep).includes('AppTranslocation')) return unsupported('mac-translocated');
    const executable = fs.realpathSync(execPath);
    const macOS = path.dirname(executable);
    const contents = path.dirname(macOS);
    const bundle = path.dirname(contents);
    if (path.basename(macOS) !== 'MacOS' || path.basename(contents) !== 'Contents'
        || path.extname(bundle) !== '.app' || !appId || macProperty(bundle, 'CFBundleIdentifier') !== appId
        || (appVersion && macProperty(bundle, 'CFBundleShortVersionString') !== appVersion)
        || macProperty(bundle, 'CFBundleExecutable') !== path.basename(executable)) {
      return unsupported('install-path-unavailable');
    }
    return inspectTarget('mac', bundle);
  } catch {
    return unsupported('install-path-unavailable');
  }
}

function inspectTarget(kind, file) {
  if (!path.isAbsolute(file)) return unsupported('install-path-unavailable');
  const resolved = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  const info = fs.lstatSync(resolved, { bigint: true });
  if (!(kind === 'mac' ? info.isDirectory() : info.isFile())) return unsupported('install-path-unavailable');
  try {
    fs.accessSync(path.dirname(resolved), fs.constants.W_OK | fs.constants.X_OK);
    if (kind === 'windows') fs.accessSync(resolved, fs.constants.W_OK);
    if (kind === 'appimage') fs.accessSync(resolved, fs.constants.X_OK | fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return unsupported('install-path-unwritable');
  }
  return { supported: true, kind, path: resolved, identity: `${info.dev}:${info.ino}` };
}

// Compare canonically equivalent names before extraction to a typically
// case-insensitive macOS volume.
function archiveKey(name) {
  return name.normalize('NFD').toLowerCase();
}

async function validateZip(artifact) {
  const options = {
    ...CHILD_OPTIONS,
    env: { ...process.env, LC_ALL: 'C', ZIPINFO: '', ZIPINFOOPT: '', UNZIP: '', UNZIPOPT: '' },
  };
  const { stdout } = await run(UNZIP, ['-Z', '-l', artifact], options);
  const records = stdout.trimEnd().split('\n').slice(2, -1);
  const paths = new Map();
  let appEntries = 0;
  for (const entry of records) {
    const fields = /^(\S{10})\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+ (.+)$/u.exec(entry);
    if (!fields) throw new Error('The update archive has an unreadable directory');
    const [, mode, size, rawName] = fields;
    const name = rawName.replace(/\/$/, '');
    const components = name.split('/');
    const [root, metadataRoot] = components;
    const key = archiveKey(name);
    if (!['d', '-', 'l'].includes(mode[0])
        || components.some(part => !part || part === '.' || part === '..' || ARCHIVE_PATH_CONTROL.test(part))
        || !(root === MAC_BUNDLE || (root === '__MACOSX' && (!metadataRoot || metadataRoot === MAC_BUNDLE
          || (components.length === 2 && metadataRoot === `._${MAC_BUNDLE}`))))
        || paths.has(key)) {
      throw new Error('The update archive contains an unexpected entry');
    }
    paths.set(key, { name, mode: mode[0], size: Number(size) });
    if (root === MAC_BUNDLE) appEntries++;
  }
  if (!appEntries) throw new Error('The update archive does not contain SSH Manager.app');
  for (const { name, mode, size } of paths.values()) {
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) {
      if (paths.has(archiveKey(parent)) && paths.get(archiveKey(parent)).mode !== 'd') {
        throw new Error('The update archive contains files under a non-directory entry');
      }
    }
    if (mode !== 'l') continue;
    if (/[*?[\]]/u.test(name) || size <= 0 || size > 4096 || !name.startsWith(`${MAC_BUNDLE}/`)) {
      throw new Error('The update archive contains an unsupported symbolic link');
    }
    const { stdout: link } = await run(UNZIP, ['-p', artifact, name], { ...options, maxBuffer: 4096 });
    if (Buffer.byteLength(link) !== size || ARCHIVE_PATH_CONTROL.test(link)
        || path.posix.isAbsolute(link) || link.split('/').includes('..')) {
      throw new Error('The update archive contains an unsafe symbolic link');
    }
  }
}

async function validateBundleTree(root, dir = root) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await validateBundleTree(root, file);
    } else if (entry.isSymbolicLink()) {
      const link = await fsp.readlink(file);
      if (path.isAbsolute(link) || !inside(root, path.resolve(dir, link)) || !inside(root, await fsp.realpath(file))) {
        throw new Error('The update bundle contains a link outside the application');
      }
    } else if (!entry.isFile()) {
      throw new Error('The update bundle contains an unsupported file');
    }
  }
}

async function validateMacBundle(bundle, appId, version) {
  if (!(await fsp.lstat(bundle)).isDirectory() || !(await fsp.lstat(path.join(bundle, 'Contents'))).isDirectory()
      || !(await fsp.lstat(path.join(bundle, 'Contents', 'Info.plist'))).isFile()
      || !(await fsp.lstat(path.join(bundle, 'Contents', 'MacOS'))).isDirectory()) {
    throw new Error('The update archive does not contain a valid application bundle');
  }
  if (macProperty(bundle, 'CFBundleIdentifier') !== appId || macProperty(bundle, 'CFBundleShortVersionString') !== version) {
    throw new Error('The update bundle identifier or version does not match this release');
  }
  const executable = macProperty(bundle, 'CFBundleExecutable');
  if (!executable || executable === '.' || executable === '..' || path.basename(executable) !== executable) {
    throw new Error('The update bundle has an invalid executable path');
  }
  const executablePath = path.join(bundle, 'Contents', 'MacOS', executable);
  if (!(await fsp.lstat(executablePath)).isFile()) throw new Error('The update bundle has an invalid executable');
  await fsp.access(executablePath, fs.constants.X_OK);
  await validateBundleTree(await fsp.realpath(bundle));
}

function isWindowsExecutable(file) {
  const bytes = readPrefix(file, 64);
  if (bytes.length !== 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false;
  const offset = bytes.readUInt32LE(60);
  if (offset < 64) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const signature = Buffer.alloc(4);
    return fs.readSync(fd, signature, 0, signature.length, offset) === 4
      && signature.equals(Buffer.from('PE\0\0'));
  } finally {
    fs.closeSync(fd);
  }
}

/** Validate the release artifact's native format and, on macOS, its bundle. */
export async function prepareUpdate({ target, artifact, version, appId, tempDir }) {
  if (!inside(tempDir, artifact) || !(await fsp.lstat(artifact)).isFile()) throw new Error('Invalid staged update file');
  if (target.kind === 'mac') {
    await validateZip(artifact);
    const unpacked = await fsp.mkdtemp(path.join(tempDir, 'unpacked-'));
    try {
      await run(DITTO, ['-x', '-k', artifact, unpacked], CHILD_OPTIONS);
      const unexpected = (await fsp.readdir(unpacked)).filter(name => name !== MAC_BUNDLE);
      if (unexpected.length) throw new Error('The update archive contains unexpected files outside the app');
      const bundle = path.join(unpacked, MAC_BUNDLE);
      await validateMacBundle(bundle, appId, version);
      return { path: artifact };
    } finally {
      await fsp.rm(unpacked, { recursive: true, force: true });
    }
  }
  if (target.kind === 'appimage' && isAppImage(artifact)) return { path: artifact };
  if (target.kind === 'windows' && isWindowsExecutable(artifact)) return { path: artifact };
  throw new Error('The staged update is not a valid installer for this platform');
}

function withoutAppImageEnvironment(env) {
  const cleaned = { ...env };
  const mount = cleaned.APPDIR;
  for (const name of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']) delete cleaned[name];
  if (mount) {
    for (const name of ['PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'XDG_DATA_DIRS', 'GIO_EXTRA_MODULES']) {
      if (!cleaned[name]) continue;
      const separator = name === 'LD_PRELOAD' ? /[: ]+/u : path.delimiter;
      const value = cleaned[name].split(separator)
        .filter(dir => dir !== mount && !inside(mount, dir)).join(path.delimiter);
      if (value) cleaned[name] = value;
      else delete cleaned[name];
    }
  }
  return cleaned;
}

/**
 * Launch the local helper detached so the application can exit before the
 * helper changes the installation. Each argument travels directly to the
 * helper. The only executable inputs come from this module and the verified
 * staging directory.
 */
export async function launchUpdate({ target, artifact, prepared, tempDir, parentPid, env = process.env, logPath, sha256, size }) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1 || !/^[a-f0-9]{64}$/.test(sha256)
      || !Number.isSafeInteger(size) || size <= 0 || !inside(tempDir, artifact) || artifact !== prepared.path) {
    throw new Error('Invalid update handoff');
  }
  const current = inspectTarget(target.kind, target.path);
  if (!current.supported || current.identity !== target.identity) {
    throw new Error('The installed application changed before restart');
  }
  const windows = target.kind === 'windows';
  const helperName = windows ? 'update-helper.ps1' : 'update-helper.sh';
  const helper = path.join(tempDir, helperName);
  await fsp.copyFile(new URL(helperName, import.meta.url), helper, fs.constants.COPYFILE_EXCL);
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      helper, String(parentPid), target.path, prepared.path, sha256, String(size), tempDir]
    : [helper, String(parentPid), target.kind, target.path, artifact, sha256, String(size),
      target.identity, tempDir];
  const command = windows
    ? path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/sh';
  const childEnv = target.kind === 'appimage' ? withoutAppImageEnvironment(env) : { ...env };
  // An inherited shell start-up file could change what the fixed helper does.
  delete childEnv.ENV;
  delete childEnv.BASH_ENV;
  const log = logPath || path.join(os.tmpdir(), `ssh-manager-update-${path.basename(tempDir)}.log`);
  const handle = await fsp.open(log, 'a', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: os.tmpdir(), env: childEnv, detached: true, windowsHide: true,
        stdio: ['ignore', handle.fd, handle.fd],
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve(undefined);
      });
    });
  } finally {
    await handle.close();
  }
}
