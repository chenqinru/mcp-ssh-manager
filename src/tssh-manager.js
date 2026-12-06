import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import SSHManager, { rsyncAgentAnnouncement } from './ssh-manager.js';
import { expandHomePath } from './config-paths.js';
import { shellPath, shellQuote } from './shell-quote.js';
import { openTSSHSFTP, openTSSHTerminal } from './tssh-channels.js';
import { executeAfterLogin, sftpAfterLogin } from './tssh-login.js';
import { resolveTSSHRuntime } from './tssh-executable.js';

export const TSSH_COMMANDS_ONLY = 'The tssh backend does not yet support persistent MCP sessions, rsync/deploy tools, tunnels or host-key management.';

/** Reject operations that would otherwise fall back to ssh/ssh2 or change local trust. */
export function assertBackendTool(config, tool, args = {}) {
  if (config.backend !== 'tssh') return;
  if (['ssh_sync', 'ssh_deploy', 'ssh_session_start',
    'ssh_tunnel_create', 'ssh_key_manage'].includes(tool) || (tool === 'ssh_tail' && args.follow !== false)) {
    throw new Error(TSSH_COMMANDS_ONLY);
  }
}

/**
 * Reuse SSHManager's command-based helpers, replacing its wire operations.
 * Each command is a separate tssh process; terminals and SFTP keep their own.
 * Credentials, Include/Match, jump hosts and tssh extensions belong to tssh.
 */
export default class TSSHManager extends SSHManager {
  constructor(config) {
    super(config);
    /** @type {Map<import('node:child_process').ChildProcess, (error: Error) => void>} */
    this.processes = new Map();
    this.terminals = new Set();
    this.sftpPending = null;
    this.channelAbort = new AbortController();
  }

  async connect() {
    const { host } = this.config;
    // Reject flags and interactive wildcard selectors before launching anything.
    if (typeof host !== 'string' || !host || /^-/.test(host) || /[\s*?]/.test(host)
      || [...host].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      throw new Error('tssh host must be a nonempty, literal host alias, not an option or wildcard');
    }
    for (const field of ['user', 'password', 'keyPath', 'certPath', 'agentPublicKeyPath',
      'passphrase', 'port', 'proxyJump', 'proxyCommand', 'forwardAgent']) {
      if (this.config[field]) throw new Error(`For the tssh backend, configure ${field} in tssh's host configuration instead`);
    }
    this.connected = true;
  }

  /** @returns {Promise<{stdout: string, stderr: string, code: number, signal: string|null}>} */
  async execCommand(command, options = {}) {
    if (this.config.platform === 'windows') return this.execCommandDirect(command, options);
    if (!this.connected) throw new Error('Not connected to SSH server');
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      throw new Error('tssh requires a nonempty remote command without NUL characters');
    }
    const { timeout = 30000, cwd, rawCommand = false } = options;
    if (!Number.isFinite(timeout) || timeout < 0) throw new Error('Invalid command timeout');
    return executeAfterLogin(this, cwd && !rawCommand ? `cd -- ${shellPath(cwd)} && ${command}` : command, options);
  }

  /** Direct Windows exec transport; POSIX commands use the completed shell login. */
  async execCommandDirect(command, options = {}) {
    if (!this.connected) throw new Error('Not connected to SSH server');
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      throw new Error('tssh requires a nonempty remote command without NUL characters');
    }
    const { timeout = 30000, cwd, rawCommand = false, stdin = null, onStdout, onStderr } = options;
    if (!Number.isFinite(timeout) || timeout < 0) throw new Error('Invalid command timeout');
    const fullCommand = cwd && !rawCommand ? `cd -- ${shellPath(cwd)} && ${command}` : command;
    // tssh 0.1.26's TCP session GetExitCode() always returns 0. A random
    // status record sent by a parent shell works on that version and later
    // versions alike; do not infer success from the local process status.
    const statusPrefix = `\x1eMCP_TSSH_${randomUUID().replaceAll('-', '')}:`;
    let remoteCommand;
    if (this.config.platform === 'windows') {
      const encoded = Buffer.from(fullCommand, 'utf16le').toString('base64');
      const script = `& powershell -NoProfile -OutputFormat Text -EncodedCommand ${encoded}; $mcpCode = $LASTEXITCODE; [Console]::Error.Write(([char]30) + '${statusPrefix.slice(1)}' + $mcpCode + ([char]31)); exit $mcpCode`;
      remoteCommand = `powershell -NoProfile -OutputFormat Text -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
    } else {
      const script = `sh -c ${shellQuote(fullCommand)}; mcp_status=$?; printf '\\036${statusPrefix.slice(1)}%s\\037' "$mcp_status" >&2; exit "$mcp_status"`;
      remoteCommand = `sh -c ${shellQuote(script)}`;
    }
    const announcement = rsyncAgentAnnouncement(this.config);
    const args = ['--tcp', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
      '-o', 'EnableTrzsz=no', '-o', 'ConnectTimeout=30', '-o', 'ExpectCount=0'];
    // Shell-login Expect scripts (for example `su`) cannot run on an exec
    // channel: their prompt never appears and tssh can consume command output.
    if (this.config.tsshConfigPath) args.push('-F', expandHomePath(this.config.tsshConfigPath));
    if (announcement.env.AI_AGENT) args.push('-o', 'SendEnv=AI_AGENT');
    // One argument preserves the complete remote shell command. No local shell.
    args.push(this.config.host, remoteCommand);
    const { executable, env } = await resolveTSSHRuntime(this.config.tsshPath);
    if (!this.connected) throw new Error('tssh connection disposed');

    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        // setsid removes the controlling terminal too: tssh 0.1.26 does not
        // implement BatchMode, and otherwise reads passwords from /dev/tty.
        detached: process.platform !== 'win32',
        env: { ...env, ...announcement.env }
      });
      let stdout = '';
      let stderr = '';
      let pendingStderr = '';
      let remoteCode;
      let settled = false;
      let timer;
      const terminate = signal => {
        if (!child.pid) return;
        try {
          if (process.platform === 'win32') {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => child.kill());
          } else {
            process.kill(-child.pid, signal);
          }
        } catch { /* the process group has already exited */ }
      };
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = error => {
        if (settled) return;
        terminate('SIGTERM');
        // Include proxy descendants even if the parent exits before they do.
        const escalation = setTimeout(() => terminate('SIGKILL'), 250);
        escalation.unref();
        finish(error, undefined);
      };
      this.processes.set(child, cancel);
      if (timeout > 0) timer = setTimeout(() => cancel(new Error(`Command timeout after ${timeout}ms: ${command.substring(0, 100)}...`)), timeout);

      const output = (kind, chunk, callback) => {
        if (kind === 'stdout') stdout += chunk;
        else stderr += chunk;
        if (callback) {
          try { callback(chunk); } catch { /* a watcher cannot break a command */ }
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => output('stdout', chunk, onStdout));
      // Strip only our random status record, including across chunk boundaries.
      // Ordinary stderr is delivered immediately, without waiting for exit.
      child.stderr.on('data', chunk => {
        pendingStderr += chunk;
        while (pendingStderr.includes(statusPrefix)) {
          const start = pendingStderr.indexOf(statusPrefix);
          output('stderr', pendingStderr.slice(0, start), onStderr);
          pendingStderr = pendingStderr.slice(start);
          const end = pendingStderr.indexOf('\x1f', statusPrefix.length);
          if (end < 0) return;
          const code = pendingStderr.slice(statusPrefix.length, end);
          if (!/^\d{1,3}$/.test(code) || Number(code) > 255 || remoteCode !== undefined) {
            cancel(new Error('Invalid or duplicate tssh remote exit status'));
            return;
          }
          remoteCode = Number(code);
          pendingStderr = pendingStderr.slice(end + 1);
        }
        let keep = Math.min(pendingStderr.length, statusPrefix.length - 1);
        while (keep > 0 && !statusPrefix.startsWith(pendingStderr.slice(-keep))) keep--;
        output('stderr', pendingStderr.slice(0, pendingStderr.length - keep), onStderr);
        pendingStderr = keep ? pendingStderr.slice(-keep) : '';
      });
      child.on('error', error => finish(new Error(`Cannot start tssh (${executable}): ${error.message}. Install tssh or set tssh_path to its executable.`), undefined));
      child.on('close', (code, signal) => {
        this.processes.delete(child);
        if (pendingStderr) output('stderr', pendingStderr, onStderr);
        if (signal || code === null) finish(new Error(`tssh terminated${signal ? ` by ${signal}` : ' without an exit code'}`), undefined);
        else if (code === 0 && remoteCode === undefined) finish(new Error(`tssh ended without a remote exit status; command success cannot be confirmed. ${stderr}`), undefined);
        else finish(null, { stdout, stderr, code: code || remoteCode, signal });
      });
      // An early auth/connection failure can close stdin before its payload.
      child.stdin.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') cancel(error);
      });
      child.stdin.end(stdin);
    });
  }

  /** @returns {Promise<never>} */
  async execCommandStream() { throw new Error(TSSH_COMMANDS_ONLY); }
  async requestShell(options = {}) {
    if (!this.connected) throw new Error('Not connected to SSH server');
    const channel = await openTSSHTerminal(this.config, options);
    if (!this.connected) { channel.destroy(); throw new Error('tssh connection disposed'); }
    this.terminals.add(channel);
    channel.once('close', () => this.terminals.delete(channel));
    return channel;
  }

  async getSFTP() {
    if (!this.connected) throw new Error('Not connected to SSH server');
    if (this.sftp && !this.sftp.destroyed) return this.sftp;
    if (!this.sftpPending) {
      const opening = this.config.platform === 'windows'
        ? openTSSHSFTP(this.config, 15000, this.channelAbort.signal) : sftpAfterLogin(this);
      this.sftpPending = opening.then(sftp => {
        if (!this.connected) { sftp.end(); throw new Error('tssh connection disposed'); }
        this.sftp = sftp;
        sftp.once('close', () => { if (this.sftp === sftp) this.sftp = null; });
        return sftp;
      }).finally(() => { this.sftpPending = null; });
    }
    return this.sftpPending;
  }
  /** @returns {Promise<never>} */
  async forwardOut() { throw new Error(TSSH_COMMANDS_ONLY); }

  forwardIn(remoteHost, remotePort, callback) {
    callback(new Error(TSSH_COMMANDS_ONLY));
  }

  isConnected() { return this.connected; }
  // Liveness means adapter readiness, not a retained remote connection.
  async ping() { return this.isConnected(); }

  dispose() {
    this.channelAbort.abort();
    for (const terminal of this.terminals) terminal.destroy();
    for (const cancel of this.processes.values()) cancel(new Error('tssh connection disposed'));
    super.dispose();
  }
}
