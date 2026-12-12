// Real tssh -> inert loopback sshd, also through the actual stdio MCP entry.
// No developer SSH configuration is imported and no production connection opens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { serveLoginShell } from './fixtures/tssh-login-shell.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const binary = process.env.SSH_TEST_TSSH_PATH || 'tssh';
if (process.platform === 'win32' || spawnSync(binary, ['-v'], { timeout: 5000 }).status !== 0) {
  console.log('SKIP: POSIX real tssh integration (install tssh or set SSH_TEST_TSSH_PATH)');
  process.exit(0);
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tssh-wire-'));
process.env.SSH_LOG_FILE = path.join(scratch, 'adapter.log');
const { createSSHManager } = await import('../src/ssh-connection.js');
process.env.SSH_MANAGER_HOME = scratch;
process.env.SSH_MANAGER_KEY_SOURCE = 'file';
process.env.SSH_GROUPS_FILE = path.join(scratch, 'groups.json');
const { ControlPlane } = await import('../src/control-plane.js');
const { shellQuote } = await import('../src/shell-quote.js');
const { StreamRegistry, listenForStreams } = await import('../src/live-stream.js');
const hostKey = ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 });
const publicKey = ssh2.utils.parseKey(hostKey.private).getPublicSSH().toString('base64');
const resources = [];
const sockets = new Set();
const seen = [];
const authentications = [];
const adapters = [];
let client;
let plane;
let passed = 0;
const ok = label => { passed++; console.log(`✓ ${label}`); };
const knownHosts = path.join(scratch, 'known_hosts');
const sshConfig = path.join(scratch, 'ssh config');
const bin = path.join(scratch, 'bin');
fs.mkdirSync(bin);
fs.mkdirSync(path.join(scratch, 'work dir'));
fs.writeFileSync(path.join(bin, 'fixture-exit7'), '#!/bin/sh\nprintf "真实 tssh 输出\\n"\nprintf "fixture stderr\\n" >&2\nexit 7\n', { mode: 0o700 });
fs.writeFileSync(path.join(bin, 'fixture-stdin'), '#!/bin/sh\nexec cat\n', { mode: 0o700 });
fs.writeFileSync(path.join(bin, 'fixture-health'), '#!/bin/sh\nprintf \'%s\' \'=== CPU ===\n10\n=== MEMORY ===\n{"total":1024,"used":256,"free":768,"percent":25}\n=== DISK ===\n{"mount":"/","size":"10G","used":"2G","avail":"8G","percent":20}\n=== LOAD ===\n0.1 0.2 0.3\n=== UPTIME ===\nup 1 day\n\'\n', { mode: 0o700 });
fs.writeFileSync(path.join(bin, 'fixture-hang'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 });
fs.writeFileSync(path.join(bin, 'fixture-slow'), '#!/bin/sh\nsleep 3\nprintf "completed independently\\n"\n', { mode: 0o700 });
const include = path.join(scratch, 'included config');
const alias = `MCP-Fixture-${crypto.randomUUID()}`;
const jumpAlias = `${alias}-Jump`;
const brokerPath = process.platform === 'win32' ? `\\\\.\\pipe\\tssh-${crypto.randomUUID()}` : `/tmp/tssh-${crypto.randomUUID()}.sock`;
let pendingRequests = 0;

async function fixture() {
  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, connection => {
    sockets.add(connection);
    connection.on('close', () => sockets.delete(connection));
    connection.on('error', () => {});
    connection.on('authentication', ctx => {
      authentications.push(ctx.method);
      if (ctx.method === 'password' && ctx.username === 'fixture' && ctx.password === 'fixture-password') ctx.accept();
      else ctx.reject(['password']);
    });
    connection.on('ready', () => {
      connection.on('session', accept => {
        const session = accept();
        serveLoginShell(session, { cwd: scratch, env: { PATH: `${bin}:/usr/bin:/bin` }, onCommand: source => {
          seen.push(source);
          if (source.includes('=== CPU ===')) return source.replace(/\( eval [\s\S]*? \) < "\$__mcp_dir\/in"/, `( eval ${shellQuote('fixture-health')} ) < "$__mcp_dir/in"`);
          return source;
        } });
        session.on('env', acceptEnv => acceptEnv?.());
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          seen.push(info.command);
          // Execute only this test's synthetic commands in its temporary cwd.
          // This exercises the actual status wrapper, not a reimplementation.
          assert.match(info.command, /fixture-exit7|fixture-stdin|fixture-hang|printf fixture|printf .*%s|echo connection-ok|=== CPU ===/);
          if (info.command.includes('=== CPU ===')) {
            stream.write('=== CPU ===\n10\n=== MEMORY ===\n{"total":1024,"used":256,"free":768,"percent":25}\n=== DISK ===\n{"mount":"/","size":"10G","used":"2G","avail":"8G","percent":20}\n=== LOAD ===\n0.1 0.2 0.3\n=== UPTIME ===\nup 1 day\n');
            stream.stderr.write(`\x1e${info.command.match(/MCP_TSSH_[a-f0-9]+:/)[0]}0\x1f`);
            stream.exit(0); stream.end(); return;
          }
          const child = spawn('/bin/sh', ['-c', info.command], { cwd: scratch, detached: true,
            env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: ['pipe', 'pipe', 'pipe'] });
          stream.pipe(child.stdin);
          child.stdin.on('error', () => {});
          child.stdout.on('data', chunk => stream.write(chunk));
          child.stderr.on('data', chunk => stream.stderr.write(chunk));
          child.on('close', code => { stream.exit(code ?? 1); stream.end(); });
          stream.on('close', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ } });
        });
      });
      connection.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== '127.0.0.1' || !resources.some(s => s.address()?.port === info.destPort)) return reject();
        const socket = net.connect(info.destPort, '127.0.0.1');
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.once('connect', () => {
          const channel = accept();
          socket.pipe(channel).pipe(socket);
          channel.on('error', () => socket.destroy());
          channel.on('close', () => socket.destroy());
        });
      });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  resources.push(server);
  return server.address().port;
}
const text = result => result.content.map(c => c.text || '').join('\n');

try {
  const port = await fixture();
  const jumpPort = await fixture();
  const trust = `[127.0.0.1]:${port} ssh-rsa ${publicKey}\n[127.0.0.1]:${jumpPort} ssh-rsa ${publicKey}\n`;
  fs.writeFileSync(knownHosts, trust);
  fs.writeFileSync(include, `Host ${alias}\n HostName 127.0.0.1\n Port ${port}\n ProxyJump ${jumpAlias}\nHost ${jumpAlias}\n HostName 127.0.0.1\n Port ${jumpPort}\n`);
  const localMarker = path.join(scratch, 'local-command-must-not-run');
  fs.writeFileSync(sshConfig, `Include "${include}"\nHost *\n User fixture\n Password fixture-password\n PreferredAuthentications password\n UserKnownHostsFile "${knownHosts}"\n GlobalKnownHostsFile none\n StrictHostKeyChecking no\n RemoteCommand forbidden-config-command\n RequestTTY force\n PermitLocalCommand yes\n LocalCommand touch "${localMarker}"\n`);
  const manager = createSSHManager({ backend: 'tssh', host: alias, tsshPath: binary, tsshConfigPath: sshConfig });
  adapters.push(manager);
  await manager.connect();
  let streamed = '';
  const result = await manager.execCommand('fixture-exit7', { timeout: 10000, onStdout: chunk => { streamed += chunk; } });
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stdout, /真实 tssh 输出/);
  assert.equal(streamed, result.stdout);
  assert.match(result.stderr, /fixture stderr/);
  assert.equal(fs.existsSync(localMarker), false);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /fixture-exit7/);
  ok('real tssh resolves Include, literal alias, configured password and ProxyJump; preserves output and exit 7 after its real shell login without local hooks');

  const interactiveConfig = fs.readFileSync(sshConfig, 'utf8');
  fs.appendFileSync(sshConfig, ' #!! ExpectCount 1\n #!! ExpectTimeout 1\n #!! ExpectPattern1 MCP_EXPECT_PROMPT_THAT_NEVER_APPEARS\n #!! ExpectSendText1 must-not-send\\n\n');
  const beforeFailedLogin = seen.length;
  await assert.rejects(manager.execCommand('fixture-exit7', { timeout: 5000 }), /login automation failed/);
  assert.equal(seen.length, beforeFailedLogin, 'failed login must not run as the original user');
  fs.writeFileSync(sshConfig, interactiveConfig + ' #!! ExpectCount 1\n #!! ExpectTimeout 2\n #!! ExpectPattern1 fixture-login> \n #!! ExpectSendText1 export MCP_LOGIN_USER=fixture-admin\\n\n');
  const withExpect = await manager.execCommand('printf \'%s\' "$MCP_LOGIN_USER"', { timeout: 5000 });
  assert.equal(withExpect.code, 0, withExpect.stderr);
  assert.equal(withExpect.stdout, 'fixture-admin');
  ok('configured Expect changes the execution environment before commands; failed login never executes a command');

  const input = await manager.execCommand('fixture-stdin', { stdin: 'synthetic-sudo-secret\n', timeout: 5000 });
  assert.equal(input.code, 0, input.stderr);
  assert.equal(input.stdout, 'synthetic-sudo-secret\n');
  ok('stdin reaches the real SSH exec channel independently of the command');

  const payload = `it's 中文 $literal; $(touch '${localMarker}')\\backslash`;
  const quoted = await manager.execCommand(`printf '%s' ${shellQuote(payload)}`, { timeout: 5000 });
  assert.equal(quoted.code, 0, quoted.stderr);
  assert.equal(quoted.stdout, payload);
  assert.equal(fs.existsSync(localMarker), false);
  ok('nested remote status wrapping preserves Unicode, quotes, variables and shell metacharacters literally');

  const largeInput = '中文: stdin\\n'.repeat(10000);
  const large = await manager.execCommand('fixture-stdin', { stdin: largeInput, timeout: 10000 });
  assert.equal(large.code, 0, large.stderr);
  assert.equal(large.stdout, largeInput);
  ok('login command input and UTF-8 output survive large PTY writes and chunk boundaries');

  await assert.rejects(manager.execCommand('fixture-hang', { timeout: 500 }), /Command timeout/);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(manager.processes.size, 0);
  ok('real hanging SSH command is cancelled and the local tssh process exits');

  const before = seen.length;
  // Keep the jump trusted, replace only the target's known key.
  const other = ssh2.utils.parseKey(ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 }).private).getPublicSSH().toString('base64');
  fs.writeFileSync(knownHosts, `[127.0.0.1]:${port} ssh-rsa ${other}\n[127.0.0.1]:${jumpPort} ssh-rsa ${publicKey}\n`);
  await assert.rejects(manager.execCommand('must-not-run', { timeout: 5000 }), /closed/);
  assert.equal(seen.length, before);
  fs.writeFileSync(knownHosts, `[127.0.0.1]:${jumpPort} ssh-rsa ${publicKey}\n`);
  await assert.rejects(manager.execCommand('must-not-run', { timeout: 5000 }), /closed/);
  assert.equal(seen.length, before);
  assert.equal(fs.readFileSync(knownHosts, 'utf8'), `[127.0.0.1]:${jumpPort} ssh-rsa ${publicKey}\n`);
  fs.writeFileSync(knownHosts, trust);
  ok('changed and unknown host keys are rejected despite a permissive tssh config, without executing or auto-trusting');

  const planeVault = path.join(scratch, 'plane-vault.json');
  plane = new ControlPlane({ socketPath: `/tmp/tssh-page-${crypto.randomUUID()}.sock`, vaultPath: planeVault });
  const { url: pageUrl } = await plane.start();
  const pageBase = new URL(pageUrl);
  const form = { name: 'page_fixture', backend: 'tssh', host: alias, tsshPath: binary, tsshConfigPath: sshConfig, port: 22, user: 'old-user' };
  const hostListUrl = `${pageBase.origin}/api/tssh/hosts${pageBase.search}`;
  const listBody = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tsshPath: binary, tsshConfigPath: sshConfig }) };
  const authCount = authentications.length;
  assert.equal((await fetch(`${pageBase.origin}/api/tssh/hosts`, listBody)).status, 401);
  const listResponse = await fetch(hostListUrl, listBody);
  assert.equal(listResponse.status, 200, await listResponse.clone().text());
  const listedHosts = (await listResponse.json()).hosts;
  assert.ok(listedHosts.some(host => host.alias === alias && host.host === '127.0.0.1'));
  assert.ok(listedHosts.some(host => host.alias === jumpAlias));
  assert.deepEqual(Object.keys(listedHosts[0]).sort(), ['alias', 'host', 'user', 'port', 'group'].sort());
  assert.equal(authentications.length, authCount, 'listing hosts must not authenticate to a server');
  assert.equal(fs.existsSync(planeVault), false, 'listing must not save anything');
  ok('page reads real tssh Include aliases without opening SSH sessions, copying credentials or writing vault data');
  const checkUrl = `${pageBase.origin}/api/servers/test${pageBase.search}`;
  const body = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(form) };
  assert.equal((await fetch(`${pageBase.origin}/api/servers/test`, body)).status, 401);
  const checked = await fetch(checkUrl, body);
  assert.equal(checked.status, 200, await checked.clone().text());
  assert.equal((await checked.json()).backend, 'tssh');
  assert.equal(fs.existsSync(planeVault), false, 'testing must not save a vault');
  assert.match(seen.at(-1), /echo connection-ok/);
  const failed = await fetch(checkUrl, { ...body, body: JSON.stringify({ ...form, tsshPath: path.join(scratch, 'absent-tssh') }) });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /Cannot start tssh/);
  const saved = await fetch(`${pageBase.origin}/api/servers${pageBase.search}`, body);
  assert.equal(saved.status, 200, await saved.clone().text());
  const listed = await (await fetch(`${pageBase.origin}/api/servers${pageBase.search}`)).json();
  assert.equal(listed.servers[0].backend, 'tssh');
  assert.equal(listed.servers[0].port, 0);
  const persisted = createSSHManager({ ...listed.servers[0], name: 'page_fixture' });
  await persisted.connect();
  persisted.dispose();
  const healthResponse = await fetch(`${pageBase.origin}/api/health?name=page_fixture&token=${plane.token}`, { method: 'POST' });
  assert.equal(healthResponse.status, 200);
  const health = (await healthResponse.json()).results[0];
  assert.equal(health.reachable, true, health.error);
  assert.equal(health.cpu.percent, 10);
  assert.equal(health.memory.percent, 25);
  assert.equal(health.disks[0].percent, 20);
  ok('page health probe executes through real tssh and parses CPU, memory and disk data');

  const groupPost = (route, payload) => fetch(`${pageBase.origin}${route}?token=${plane.token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  assert.equal((await groupPost('/api/servers', { ...form, name: 'page_fixture_two' })).status, 200);
  assert.equal((await groupPost('/api/groups', { name: 'pair', servers: ['page_fixture', 'page_fixture_two'], strategy: 'parallel' })).status, 200);
  const events = [];
  const eventsAbort = new AbortController();
  const eventResponse = await fetch(`${pageBase.origin}/api/events?token=${plane.token}`, { signal: eventsAbort.signal });
  const reader = eventResponse.body.getReader();
  const reading = (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
      }
    }
  })().catch(() => {});
  try {
    const running = await groupPost('/api/groups/run', { group: 'pair', command: 'fixture-exit7' });
    assert.equal(running.status, 200);
    const { id } = await running.json();
    const deadline = Date.now() + 10000;
    while (!events.some(event => event.id === id && ['done', 'failed'].includes(event.state)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const progress = events.filter(event => event.id === id && event.state === 'progress');
    assert.equal(progress.length, 2, JSON.stringify(events));
    assert.ok(progress.every(event => event.code === 7));
    assert.ok(events.some(event => event.id === id && event.state === 'failed'));
    ok('page group execution streams a result for every tssh server and preserves failed remote exit codes');
  } finally { eventsAbort.abort(); await reading; }
  await plane.stop();
  plane = null;
  ok('page connection-test API authenticates, runs real tssh without saving, reports failure, and saves usable tssh entries');

  const envFile = path.join(scratch, 'servers.env');
  const audit = path.join(scratch, 'audit.jsonl');
  const config = { name: 'prod', backend: 'tssh', host: alias, tsshPath: binary, tsshConfigPath: sshConfig, auditLog: audit };
  const vault = path.join(scratch, 'vault.json');
  fs.writeFileSync(envFile, `SSH_SERVER_PROD_BACKEND=tssh\nSSH_SERVER_PROD_HOST=${alias}\nSSH_SERVER_PROD_TSSH_PATH="${binary}"\nSSH_SERVER_PROD_TSSH_CONFIG_PATH="${sshConfig}"\nSSH_SERVER_PROD_DEFAULT_DIR="${path.join(scratch, 'work dir')}"\nSSH_SERVER_PROD_AUDIT_LOG=${audit}\n`);
  const preload = path.join(scratch, 'isolated-home.mjs');
  fs.writeFileSync(preload, "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; os.homedir = () => process.env.SSH_TEST_HOME; syncBuiltinESMExports();");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SSH_') && !k.startsWith('MCP_SSH_')));
  Object.assign(env, { SSH_ENV_PATH: envFile, SSH_CONFIG_PATH: path.join(scratch, 'absent.toml'),
    SSH_MANAGER_HOME: scratch, SSH_MANAGER_VAULT: vault, SSH_MANAGER_KEY_SOURCE: 'file',
    SSH_MANAGER_APPROVAL_SOCKET: brokerPath, SSH_LOG_FILE: path.join(scratch, 'engine.log'),
    SSH_HISTORY_FILE: path.join(scratch, 'history.json'), SSH_LOG_LEVEL: 'ERROR', SSH_TEST_HOME: scratch });
  const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const liveRegistry = new StreamRegistry();
  const liveServer = await listenForStreams(liveRegistry, `${brokerPath}.stream`);
  resources.push(liveServer);
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', preload, path.join(repo, 'src/index.js')], cwd: scratch, env, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  client = new Client({ name: 'tssh-integration', version: '1.0' });
  await client.connect(transport);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  assert.match(text(await call('ssh_list_servers')), /tssh-config/);
  const executed = await call('ssh_execute', { server: 'rod', command: 'printf fixture', timeout: 5000 });
  assert.ok(!executed.isError, text(executed));
  assert.match(text(executed), /fixture/);
  assert.match(seen.at(-1), /cd -- .*work dir.*printf fixture/);
  assert.match(fs.readFileSync(audit, 'utf8'), /ssh_execute/);
  ok('stdio MCP discovers tssh, resolves server names, applies default cwd, executes and audits real commands');
  const untilStream = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(predicate(), JSON.stringify(liveRegistry.list()));
  };
  await untilStream(() => liveRegistry.list().some(stream => stream.code === 0));
  const slow = call('ssh_execute', { server: 'prod', command: 'fixture-slow', timeout: 10000 });
  await untilStream(() => liveRegistry.list().some(stream => stream.command.endsWith('fixture-slow') && stream.code === null));
  const timeoutResult = await call('ssh_execute', { server: 'prod', command: 'fixture-hang', timeout: 200 });
  assert.equal(timeoutResult.isError, true);
  assert.match(text(timeoutResult), /timeout/i);
  await untilStream(() => liveRegistry.list().some(stream => stream.command.endsWith('fixture-hang') && stream.code === -1));
  const failedStream = liveRegistry.list().find(stream => stream.command.endsWith('fixture-hang'));
  assert.equal(failedStream.code, -1);
  const slowResult = await slow;
  assert.equal(slowResult.isError, undefined, text(slowResult));
  assert.match(text(slowResult), /completed independently/);
  await untilStream(() => liveRegistry.list().some(stream => stream.command.endsWith('fixture-slow') && stream.code === 0));
  assert.equal(liveRegistry.list().filter(stream => stream.code === null).length, 0);
  ok('a real stdio MCP timeout finishes the upstream live stream without cancelling another tssh command');
  const beforeReset = seen.length;
  assert.match(text(await call('ssh_connection_status', { action: 'reconnect', server: 'prod' })), /adapter reset/);
  assert.match(text(await call('ssh_connection_status', { action: 'status' })), /per-command connection/);
  assert.equal(seen.length, beforeReset);
  ok('connection status describes adapter readiness and reconnect does not claim a new authenticated SSH session');

  fs.writeFileSync(vault, JSON.stringify({ version: 1, servers: { prod: { ...config, approval: 'always' } } }));
  const deniedCount = seen.length;
  const denied = await call('ssh_execute', { server: 'prod', command: 'printf fixture' });
  assert.equal(denied.isError, true);
  assert.match(text(denied), /Approval denied/);
  assert.equal(seen.length, deniedCount);
  const broker = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      pendingRequests++;
      const request = JSON.parse(data.split('\n')[0]);
      socket.end(JSON.stringify({ id: request.id, decision: 'allow' }) + '\n');
    });
  });
  await new Promise(resolve => broker.listen(brokerPath, resolve));
  resources.push(broker);
  const approved = await call('ssh_execute', { server: 'prod', command: 'printf fixture' });
  assert.ok(!approved.isError, text(approved));
  assert.equal(pendingRequests, 1);
  assert.equal(seen.length, deniedCount + 1);
  ok('approval refuses without a broker and executes once after an explicit allow');
  fs.writeFileSync(vault, JSON.stringify({ version: 1, servers: { prod: { ...config, approval: 'destructive' } } }));
  const tunnel = await call('ssh_tunnel_create', { server: 'prod', type: 'dynamic', localPort: 8080 });
  assert.equal(tunnel.isError, true);
  assert.match(text(tunnel), /tunnels/);
  assert.equal(pendingRequests, 1, 'an unsupported tunnel must never request approval');

  fs.writeFileSync(vault, JSON.stringify({ version: 1, servers: { prod: { ...config, mode: 'restricted', allowPatterns: ['^printf fixture$'] } } }));
  const policyCount = seen.length;
  const forbidden = await call('ssh_execute', { server: 'prod', command: 'rm -rf /fixture' });
  assert.equal(forbidden.isError, true);
  assert.match(text(forbidden), /Policy denied/);
  const unsupported = await call('ssh_session_start', { server: 'prod' });
  assert.equal(unsupported.isError, true);
  assert.match(text(unsupported), /persistent MCP sessions/);
  assert.equal(seen.length, policyCount);
  ok('restricted policy and unsupported capabilities stop before tssh executes');
} finally {
  await plane?.stop();
  await client?.close().catch(() => {});
  for (const adapter of adapters) adapter.dispose();
  for (const socket of sockets) { if (socket.destroy) socket.destroy(); else socket.end(); }
  for (const server of resources) server.close();
  if (process.platform !== 'win32') fs.rmSync(brokerPath, { force: true });
  if (process.platform !== 'win32') fs.rmSync(`${brokerPath}.stream`, { force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log(`real tssh integration: ${passed} checks passed`);
