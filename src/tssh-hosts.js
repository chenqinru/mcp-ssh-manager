import { execFile } from 'node:child_process';
import { expandHomePath } from './config-paths.js';
import { resolveTSSHRuntime } from './tssh-executable.js';

/**
 * Ask tssh to resolve its own config, including its custom ConfigPath and Include.
 * Never return Args, identity paths, proxy commands or other credential-bearing fields.
 * @param {{ tsshPath?: string, tsshConfigPath?: string }} [options]
 * @returns {Promise<{alias: string, host: string, user: string, port: string, group: string}[]>}
 */
export async function listTSSHHosts({ tsshPath, tsshConfigPath } = {}) {
  for (const value of [tsshPath, tsshConfigPath]) {
    if (value !== undefined && (typeof value !== 'string' || value.includes('\0'))) {
      throw new Error('Invalid tssh executable or config path');
    }
  }
  const { executable, env } = await resolveTSSHRuntime(tsshPath);
  const args = ['--list-hosts'];
  if (tsshConfigPath) args.push('-F', expandHomePath(tsshConfigPath));

  const output = await new Promise((resolve, reject) => {
    execFile(executable, args, {
      encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024,
      windowsHide: true, killSignal: 'SIGKILL', env,
    }, (error, stdout) => {
      if (error) {
        // execFile errors can contain the raw stdout/stderr (including Args).
        // Report only our own diagnostics, never tssh's unfiltered listing.
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'ENOENT') reject(new Error('Cannot start tssh. Check its executable path.'));
        else if (error.killed) reject(new Error('Reading tssh hosts timed out'));
        else reject(new Error('Could not read tssh hosts. Check tssh version and config path.'));
      } else resolve(stdout);
    });
  });
  let entries;
  try { entries = JSON.parse(output); }
  catch { throw new Error('tssh returned an invalid host list. A version supporting --list-hosts is required.'); }
  if (!Array.isArray(entries)) throw new Error('tssh returned an invalid host list. A version supporting --list-hosts is required.');

  const aliases = new Set();
  const text = value => typeof value === 'string' ? value : '';
  return entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const alias = text(entry.Alias);
    // Match negations/wildcards aren't connectable host choices.
    if (!alias || /^[-!]/.test(alias) || /[\s*?]/.test(alias)
      || [...alias].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      || aliases.has(alias)) return [];
    aliases.add(alias);
    return [{ alias, host: text(entry.Host) || alias, user: text(entry.User),
      port: text(entry.Port), group: text(entry.GroupLabels) }];
  });
}
