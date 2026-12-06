import { spawn } from 'node:child_process';
import { Duplex, PassThrough } from 'node:stream';
import streams from 'ssh2-streams';
import { expandHomePath } from './config-paths.js';
import { rsyncAgentAnnouncement } from './ssh-manager.js';
import { resolveTSSHRuntime } from './tssh-executable.js';

/** Shared settings: every channel goes through tssh's own authentication/config. */
export function tsshLaunch(config, kind, runtime = { executable: expandHomePath(config.tsshPath || 'tssh'), env: process.env }) {
  const announcement = rsyncAgentAnnouncement(config);
  if (kind === 'sftp') announcement.env = {};
  const args = ['--tcp', kind === 'terminal' ? '-t' : '-T',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'RemoteCommand=none',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
    '-o', 'EnableTrzsz=no', '-o', 'ConnectTimeout=30'];
  if (config.tsshConfigPath) args.push('-F', expandHomePath(config.tsshConfigPath));
  if (announcement.env.AI_AGENT) args.push('-o', 'SendEnv=AI_AGENT');
  // SFTP is a binary subsystem, so login-shell Expect must never consume it.
  // Interactive terminals deliberately retain the host's Expect configuration.
  if (kind === 'sftp') args.push('-o', 'ExpectCount=0', '-s');
  args.push(config.host);
  if (kind === 'sftp') args.push('sftp');
  const env = { ...runtime.env, ...announcement.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return { executable: runtime.executable, args, env };
}

/** Interactive terminal adapter with local PTY -> tssh -> remote PTY. */
export async function openTSSHTerminal(config, options = {}) {
  let pty;
  try { pty = await import('node-pty'); }
  catch { throw new Error('tssh terminal requires node-pty. Run npm install in the project and restart the service.'); }
  const { executable, args, env } = tsshLaunch(config, 'terminal', await resolveTSSHRuntime(config.tsshPath));
  let terminal;
  try {
    terminal = pty.spawn(executable, args, { name: options.term || 'xterm-256color',
      cols: options.cols || 80, rows: options.rows || 24, env, cwd: process.cwd(),
      encoding: options.encoding === null ? null : 'utf8' });
  } catch (error) { throw new Error(`Cannot start tssh terminal: ${error.message}`); }
  let exited = false;
  let stopping = false;
  const stop = () => {
    if (exited || stopping) return;
    stopping = true;
    const kill = signal => {
      try {
        if (process.platform === 'win32') terminal.kill(signal);
        else process.kill(-terminal.pid, signal);
      } catch { try { terminal.kill(signal); } catch { /* already closed */ } }
    };
    kill('SIGTERM');
    const escalation = setTimeout(() => kill('SIGKILL'), 250);
    escalation.unref();
  };
  const stderr = new PassThrough();
  const channel = /** @type {any} */ (new Duplex({
    read() { terminal.resume(); },
    write(data, _encoding, callback) {
      try { terminal.write(options.encoding === null ? data : data.toString('utf8')); callback(); }
      catch (error) { callback(error); }
    },
    final(callback) { stop(); callback(); },
    destroy(error, callback) {
      try { stop(); } catch { /* already closed */ }
      callback(error);
    }
  }));
  channel.stderr = stderr;
  channel.setWindow = (rows, cols) => terminal.resize(cols, rows);
  // A PTY merges stdout and stderr, exactly as a human terminal does.
  const data = terminal.onData(chunk => { if (!channel.push(chunk)) terminal.pause(); });
  terminal.onExit(({ exitCode, signal }) => {
    exited = true;
    data.dispose();
    stderr.end();
    channel.emit('exit', exitCode, signal);
    channel.push(null);
    channel.destroy();
  });
  // The user-facing stream handler attaches its own listener after opening.
  channel.on('error', () => {});
  return channel;
}

/**
 * A public SFTP protocol stream over `tssh -s alias sftp`.
 * No second SSH handshake, private ssh2 API, shell quoting, or remote helper.
 */
export async function openTSSHSFTP(config, timeout = 15000, signal = undefined) {
  if (signal?.aborted) throw new Error('tssh connection disposed');
  const { executable, args, env } = tsshLaunch(config, 'sftp', await resolveTSSHRuntime(config.tsshPath));
  if (signal?.aborted) throw new Error('tssh connection disposed');
  const child = spawn(executable, args, { env, shell: false, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  const sftp = new streams.SFTPStream();
  const end = sftp.end.bind(sftp);
  let ready = false;
  let diagnostic = '';
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    if (child.pid) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch { /* already exited */ }
      const escalation = setTimeout(() => {
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* already exited */ }
      }, 250);
      escalation.unref();
    }
    child.stdin.destroy();
    child.stdout.destroy();
  };
  const fail = error => { end(); sftp.destroy(error); };
  const abort = () => fail(new Error('tssh connection disposed'));
  signal?.addEventListener('abort', abort, { once: true });
  // Keep diagnostics bounded: auth errors help the operator; bulk output doesn't.
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2000); });
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('error', error => fail(new Error(`Cannot start tssh SFTP: ${error.message}`)));
  child.on('close', code => {
    if (!closed) fail(new Error(`tssh SFTP connection closed (exit ${code}). ${diagnostic}`));
  });
  sftp.on('close', () => { signal?.removeEventListener('abort', abort); stop(); });
  // Older protocol streams use .end() for graceful shutdown; always release tssh.
  sftp.end = (...values) => { end(...values); sftp.destroy(); return sftp; };
  const pending = new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error('tssh SFTP connection timeout')), timeout);
    sftp.once('ready', () => { ready = true; clearTimeout(timer); resolve(sftp); });
    sftp.on('error', error => { clearTimeout(timer); if (!ready) reject(error); });
    sftp.once('close', () => { clearTimeout(timer); if (!ready) reject(new Error(`tssh SFTP connection closed before ready. ${diagnostic}`)); });
  });
  sftp.pipe(child.stdin);
  child.stdout.pipe(sftp);
  return pending;
}
