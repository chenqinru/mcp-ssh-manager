import pty from 'node-pty';
import { execFileSync } from 'node:child_process';

/** Real disposable POSIX shell, including a far PTY, for tssh login tests. */
export function serveLoginShell(session, { cwd, env = {}, onCommand = text => text } = {}) {
  let size = { cols: 120, rows: 40 };
  session.on('pty', (accept, _reject, info) => { size = info; accept?.(); });
  session.on('window-change', accept => accept?.());
  session.on('shell', accept => {
    const stream = accept();
    const terminal = pty.spawn('/bin/bash', ['--noprofile', '--norc', '-i'], {
      cwd, env: { ...process.env, HOME: cwd, PS1: 'fixture-login> ', TERM: 'xterm-256color', ...env },
      cols: size.cols || 120, rows: size.rows || 40, encoding: null,
    });
    let buffer = '';
    stream.on('data', chunk => {
      // Command wrappers are one complete shell statement, even when a quoted
      // command spans lines. Keep binary SFTP input entirely out of this path.
      if (!buffer && !chunk.toString().startsWith('set +e; umask 077;')) { terminal.write(chunk); return; }
      buffer += chunk.toString();
      if (!buffer.endsWith('; exit\n')) return;
      terminal.write(onCommand(buffer)); buffer = '';
    });
    const data = terminal.onData(chunk => stream.write(chunk));
    terminal.onExit(({ exitCode }) => { data.dispose(); stream.exit(exitCode); stream.end(); });
    const stop = () => {
      // Interactive bash gives foreground jobs separate process groups. Kill
      // only this disposable fixture's descendants so timeout tests don't wait
      // for their synthetic sleep(60) before the test runner can exit.
      const tree = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
        .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
      const owned = [terminal.pid];
      for (let i = 0; i < owned.length; i++) for (const [pid, parent] of tree) {
        if (parent === owned[i] && !owned.includes(pid)) owned.push(pid);
      }
      for (const pid of owned.reverse()) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
    };
    stream.once('close', stop);
    stream.once('error', () => terminal.kill());
  });
}
