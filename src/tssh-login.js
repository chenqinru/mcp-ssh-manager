import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { shellQuote } from './shell-quote.js';
import streams from 'ssh2-streams';

/** Start the native SFTP server inside the same completed, possibly su'd login. */
export async function sftpAfterLogin(ssh, timeout = 15000) {
  const token = `MCP_SFTP_${randomBytes(24).toString('hex')}`;
  const ready = Buffer.from(`\x1e${token}_READY\x1f`);
  const channel = await ssh.requestShell({ cols: 200, rows: 40, encoding: null });
  const sftp = new streams.SFTPStream();
  const end = sftp.end.bind(sftp);
  let pending = Buffer.alloc(0);
  let started = false;
  let settled = false;
  return new Promise((resolve, reject) => {
    const fail = error => { end(); sftp.destroy(error); };
    const timer = setTimeout(() => fail(new Error('tssh login/SFTP connection timeout')), timeout);
    sftp.on('error', error => { if (!settled) { settled = true; reject(error); } });
    sftp.once('ready', () => { settled = true; clearTimeout(timer); resolve(sftp); });
    sftp.once('close', () => {
      clearTimeout(timer); channel.destroy();
      if (!settled) { settled = true; reject(new Error('tssh login/SFTP channel closed before ready')); }
    });
    sftp.end = (...args) => { end(...args); sftp.destroy(); return sftp; };
    channel.once('error', fail);
    channel.once('close', () => fail(new Error('tssh login/SFTP connection closed')));
    channel.on('data', data => {
      if (started) { sftp.write(data); return; }
      pending = Buffer.concat([pending, Buffer.from(data)]);
      if (/expect timeout|expect .* failed/i.test(pending.toString('utf8'))) return fail(new Error('tssh login automation failed; SFTP was not started'));
      const index = pending.indexOf(ready);
      if (index < 0) { pending = pending.subarray(-8192); return; }
      started = true;
      const trailing = pending.subarray(index + ready.length);
      // The client version packet stays buffered until the shell was replaced.
      sftp.pipe(channel, { end: false });
      if (trailing.length) sftp.write(trailing);
      pending = null;
    });
    // exec prevents shell prompts from corrupting the binary protocol. Paths
    // cover OpenSSH packages on Linux/BSD/macOS and a configured PATH command.
    // A PTY merges stderr into stdout, so helper diagnostics must stay off the
    // wire after READY. The default OpenSSH server logging goes to syslog.
    channel.write(`stty raw -echo && { for __mcp_sftp in "$(command -v sftp-server)" /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/libexec/sftp-server; do if test -x "$__mcp_sftp"; then printf '\\036${token}_READY\\037'; exec "$__mcp_sftp" 2>/dev/null; fi; done; exit 127; }\n`);
  });
}

/** Run after tssh's own shell login/Expect sequence, retaining its effective user. */
export async function executeAfterLogin(ssh, command, options = {}) {
  const { timeout = 30000, stdin = null, onStdout, onStderr } = options;
  const token = `MCP_LOGIN_${randomBytes(24).toString('hex')}`;
  const mark = name => `\x1e${token}_${name}\x1f`;
  const emit = name => `printf '\\036${token}_${name}\\037'`;
  const channel = await ssh.requestShell({ cols: 200, rows: 40, encoding: null });
  return new Promise((resolve, reject) => {
    let phase = 'login';
    let pending = '';
    let stdout = '';
    let stderr = '';
    let settled = false;
    const decoder = new StringDecoder('utf8');
    const finish = (error, code = undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.destroy();
      if (error) reject(error);
      else resolve({ stdout, stderr, code, signal: null });
    };
    const timer = timeout > 0 ? setTimeout(() => finish(new Error(`Command timeout after ${timeout}ms (including tssh login)`)), timeout) : undefined;
    const output = (kind, text) => {
      if (!text) return;
      if (kind === 'stdout') stdout += text;
      else stderr += text;
      try { (kind === 'stdout' ? onStdout : onStderr)?.(text); } catch { /* watcher */ }
    };
    const run = () => {
      // Data is sent only after ECHO is disabled. In particular, sudo stdin is
      // never typed into a login prompt or printed by terminal line discipline.
      const input = Buffer.from(stdin ?? '').toString('base64');
      channel.write(`set +e; umask 077; __mcp_dir=$(mktemp -d "\${TMPDIR:-/tmp}/mcp-tssh.XXXXXXXX") || exit 125; trap 'rm -rf -- "$__mcp_dir"' EXIT HUP INT TERM; printf %s ${shellQuote(input)} | base64 -d > "$__mcp_dir/in"; ${emit('OUT')}; ( eval ${shellQuote(command)} ) < "$__mcp_dir/in" 2> "$__mcp_dir/err"; __mcp_status=$?; ${emit('ERR')}; cat "$__mcp_dir/err"; printf '\\036${token}_EXIT:%s\\037' "$__mcp_status"; exit\n`);
    };
    channel.on('data', chunk => {
      if (settled) return;
      pending += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (phase === 'login') {
        // tssh reports Expect failure as a warning and still starts forwarding.
        // Never silently execute as the original user after that failure.
        if (/expect timeout|expect .* failed/i.test(pending)) return finish(new Error('tssh login automation failed; command was not executed'));
        const index = pending.indexOf(mark('READY'));
        if (index < 0) { pending = pending.slice(-8192); return; }
        pending = pending.slice(index + mark('READY').length);
        phase = 'start';
        run();
      }
      if (phase === 'start') {
        const index = pending.indexOf(mark('OUT'));
        if (index < 0) { pending = pending.slice(-8192); return; }
        pending = pending.slice(index + mark('OUT').length);
        phase = 'stdout';
      }
      if (phase === 'stdout') {
        const boundary = mark('ERR');
        const index = pending.indexOf(boundary);
        if (index < 0) {
          const keep = Math.min(pending.length, boundary.length - 1);
          output('stdout', pending.slice(0, pending.length - keep));
          pending = pending.slice(pending.length - keep);
          return;
        }
        output('stdout', pending.slice(0, index));
        pending = pending.slice(index + boundary.length);
        phase = 'stderr';
      }
      if (phase === 'stderr') {
        const boundary = `\x1e${token}_EXIT:`;
        const index = pending.indexOf(boundary);
        if (index < 0) {
          const keep = Math.min(pending.length, boundary.length - 1);
          output('stderr', pending.slice(0, pending.length - keep));
          pending = pending.slice(pending.length - keep);
          return;
        }
        const end = pending.indexOf('\x1f', index + boundary.length);
        if (end < 0) return;
        const code = pending.slice(index + boundary.length, end);
        if (!/^\d{1,3}$/.test(code) || Number(code) > 255) return finish(new Error('Invalid tssh login command exit status'));
        output('stderr', pending.slice(0, index));
        finish(null, Number(code));
      }
    });
    channel.once('error', error => finish(error));
    channel.once('close', () => finish(new Error('tssh login channel closed without a command exit status')));
    // tssh forwards stdin only after its configured Expect sequence completes.
    // Escape the sentinel in shell source so input echo cannot impersonate it.
    channel.write(`stty raw -echo && ${emit('READY')}\n`);
  });
}
