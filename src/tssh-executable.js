import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHomePath } from './config-paths.js';

const loginPaths = new Map();
const executableFile = file => {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
};

/** Finder and stdio MCP clients need the same executable lookup as a terminal. */
export async function resolveTSSHRuntime(tsshPath, { env = process.env, platform = process.platform } = {}) {
  const requested = expandHomePath(tsshPath || 'tssh');
  const home = env.HOME || os.homedir();
  const directories = (env.PATH || '').split(path.delimiter).filter(Boolean);
  if (platform === 'darwin') directories.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin');
  const unique = values => [...new Set(values.filter(Boolean))];
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = { ...env, PATH: unique(directories).join(path.delimiter) };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const explicit = requested.includes('/') || requested.includes('\\');
  const find = () => {
    if (explicit) return executableFile(requested) ? requested : null;
    for (const directory of childEnv.PATH.split(path.delimiter)) {
      const file = path.join(directory, requested);
      if (executableFile(file)) return file;
      if (platform === 'win32' && !path.extname(requested) && executableFile(`${file}.exe`)) return `${file}.exe`;
    }
    return null;
  };
  let executable = find();
  if (!executable && !explicit && platform !== 'win32') {
    const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    const key = JSON.stringify([platform, requested, shell, home, env.ZDOTDIR, env.PATH]);
    const cached = loginPaths.get(key);
    if (!cached || Date.now() - cached.at > 30000) {
      loginPaths.set(key, { at: Date.now(), value: (async () => {
        for (const flags of ['-lc', '-ilc']) {
          const recovered = await new Promise(resolve => {
            execFile(shell, [flags, 'command printf "\\036MCP_TSSH_PATH\\037%s\\036" "$PATH"'], {
              env: childEnv, timeout: 2000, maxBuffer: 128 * 1024, windowsHide: true,
            }, (error, stdout) => {
              const prefix = '\x1eMCP_TSSH_PATH\x1f';
              const start = stdout.indexOf(prefix);
              const end = stdout.indexOf('\x1e', start + prefix.length);
              resolve(!error && start >= 0 && end >= 0 ? stdout.slice(start + prefix.length, end) : '');
            });
          });
          if (recovered) {
            childEnv.PATH = unique([...String(recovered).split(path.delimiter), ...directories]).join(path.delimiter);
            if (find()) return childEnv.PATH;
          }
        }
        return null;
      })() });
    }
    const recovered = await loginPaths.get(key).value;
    if (recovered) childEnv.PATH = recovered;
    executable = find();
  }
  // An explicit path is authoritative: a typo must never choose another tssh.
  if (!executable) throw new Error(`Cannot start tssh (${requested}). Install tssh or set tssh_path to its executable.`);
  return { executable, env: childEnv };
}
