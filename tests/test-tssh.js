import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tssh-adapter-'));
process.env.SSH_MANAGER_HOME = scratch;
process.env.SSH_LOG_FILE = path.join(scratch, 'log');
const { ConfigLoader } = await import('../src/config-loader.js');
const { createSSHManager, connectSSH, connectServer } = await import('../src/ssh-connection.js');
const { assertBackendTool } = await import('../src/tssh-manager.js');
const { tsshLaunch } = await import('../src/tssh-channels.js');
let passed = 0;
const ok = label => { passed++; console.log(`✓ ${label}`); };
const managers = [];
const adapter = config => { const ssh = createSSHManager({ backend: 'tssh', host: 'Mixed-Case', ...config }); managers.push(ssh); return ssh; };

try {
  const tomlPath = path.join(scratch, 'servers.toml');
  const envPath = path.join(scratch, 'servers.env');
  fs.writeFileSync(tomlPath, '[ssh_servers.prod]\nbackend = "tssh"\nhost = "Mixed-Case"\ntssh_path = "/tools with spaces/tssh"\ntssh_config_path = "~/.ssh/work config"\ndefault_dir = "/srv/app"\nmode = "readonly"\n');
  const loader = new ConfigLoader();
  let servers = await loader.load({ tomlPath, envPath, vaultPath: null });
  const original = servers.get('prod');
  assert.equal(original.backend, 'tssh');
  assert.equal(original.host, 'Mixed-Case');
  assert.equal(original.port, undefined);
  fs.writeFileSync(envPath, loader.exportToEnv());
  fs.writeFileSync(tomlPath, loader.exportToToml());
  servers = await new ConfigLoader().load({ tomlPath, envPath, vaultPath: null });
  for (const field of ['backend', 'host', 'tsshPath', 'tsshConfigPath', 'defaultDir', 'mode', 'port', 'user']) {
    assert.equal(servers.get('prod')[field], original[field], `env round trip: ${field}`);
  }
  servers = await new ConfigLoader().load({ tomlPath, envPath: path.join(scratch, 'absent'), vaultPath: null });
  assert.equal(servers.get('prod').tsshPath, original.tsshPath);
  // A tssh vault entry uses port 0 to mask any port left in the old config.
  loader.getServer('prod').port = 0;
  assert.doesNotMatch(loader.exportToEnv(), /SSH_SERVER_PROD_PORT=/);
  ok('TOML/.env preserve backend, literal alias, executable and config paths without inventing credentials');

  assert.throws(() => createSSHManager({ backend: 'typo' }), /Unknown SSH backend/);
  assert.equal(createSSHManager({ host: 'fixture' }).constructor.name, 'SSHManager');
  for (const host of ['', '-F', '*', 'host?', 'two hosts', 'host\ncommand', 'host\0']) {
    await assert.rejects(adapter({ host }).connect(), /literal host alias/);
  }
  for (const field of ['user', 'password', 'keyPath', 'certPath', 'agentPublicKeyPath', 'port', 'proxyJump', 'proxyCommand', 'forwardAgent']) {
    await assert.rejects(adapter({ [field]: field === 'port' ? 22 : 'fixture' }).connect(), /configure .* in tssh/);
  }
  ok('unknown backends, option/wildcard destinations and conflicting connection settings fail closed');

  const ssh = adapter({});
  await connectSSH(ssh, {}, { resolveJump: () => { throw new Error('must not resolve jumps'); } });
  for (const tool of ['ssh_sync', 'ssh_deploy', 'ssh_session_start', 'ssh_tunnel_create', 'ssh_key_manage']) {
    assert.throws(() => assertBackendTool(ssh.config, tool), /persistent MCP sessions/);
  }
  let remoteForwardError;
  ssh.forwardIn('127.0.0.1', 0, error => { remoteForwardError = error; });
  assert.match(remoteForwardError?.message ?? '', /does not yet support .*tunnels/);
  assert.throws(() => assertBackendTool(ssh.config, 'ssh_tail', { follow: true }), /persistent MCP sessions/);
  assert.throws(() => assertBackendTool(ssh.config, 'ssh_tail'), /persistent MCP sessions/);
  assert.doesNotThrow(() => assertBackendTool(ssh.config, 'ssh_tail', { follow: false }));
  assert.doesNotThrow(() => assertBackendTool(ssh.config, 'ssh_execute'));
  const standalone = await connectServer('fixture', { fixture: ssh.config });
  assert.equal(standalone.config.backend, 'tssh');
  standalone.dispose();
  assert.doesNotThrow(() => assertBackendTool(ssh.config, 'ssh_upload'));
  assert.doesNotThrow(() => assertBackendTool(ssh.config, 'ssh_download'));
  const mixed = { target: { name: 'target', host: 'fixture', proxyJump: 'jump' }, jump: ssh.config };
  await assert.rejects(connectSSH(createSSHManager(mixed.target), mixed, {
    resolveJump: () => { throw new Error('must not open a mixed chain'); }
  }), /configure the jump chain in tssh/);
  ok('unsupported operations stay blocked while standalone UI transports select tssh without a fallback');

  assert.ok(tsshLaunch(ssh.config, 'sftp').args.includes('ExpectCount=0'));
  assert.ok(!tsshLaunch(ssh.config, 'terminal').args.some(arg => arg.startsWith('ExpectCount=')));
  ok('legacy direct SFTP disables Expect while login terminals preserve its configuration');

  if (process.platform === 'win32') {
    console.log('SKIP: POSIX executable/process-group fixture (real tssh integration runs separately when installed)');
  } else {
    const executable = path.join(scratch, 'tssh with spaces.mjs');
    fs.writeFileSync(executable, `#!${process.execPath}
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const command = args.at(-1);
if (command.includes('hang') || command.includes('tree')) {
  process.on('SIGTERM', () => {});
  if (command.includes('tree')) {
    const descendant = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'pipe'] });
    process.stdout.write(String(descendant.pid));
  } else process.stdout.write('ready');
  setInterval(() => {}, 1000);
} else {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  process.stdout.write(JSON.stringify({ args, input, agent: process.env.AI_AGENT || null }));
  const token = command.match(/MCP_TSSH_[a-f0-9]+:/)[0];
  process.stderr.write('fixture stderr');
  if (!command.includes('no-record')) {
    const record = '\\x1e' + token + '7\\x1f';
    process.stderr.write(record.slice(0, 12));
    await new Promise(resolve => setTimeout(resolve, 20));
    process.stderr.write(record.slice(12));
    if (command.includes('duplicate-record')) process.stderr.write(record);
  }
  process.exitCode = 0; // reproduce tssh 0.1.26's incorrect local status
}
`, { mode: 0o700 });
    const manager = adapter({ tsshPath: executable, tsshConfigPath: path.join(scratch, 'config with spaces'), announceAgent: true });
    await manager.connect();
    let liveOut = '';
    let liveErr = '';
    const marker = path.join(scratch, 'must-not-exist');
    const command = `printf '中文' && $(touch '${marker}'); echo "$HOME"`;
    const result = await manager.execCommandDirect(command, { stdin: 'sudo-secret\n', cwd: '/srv/it\'s app',
      onStdout: text => { liveOut += text; }, onStderr: text => { liveErr += text; } });
    const observed = JSON.parse(result.stdout);
    assert.equal(result.code, 7);
    assert.equal(result.stderr, 'fixture stderr');
    assert.equal(liveOut, result.stdout);
    assert.equal(liveErr, result.stderr);
    assert.equal(observed.input, 'sudo-secret\n');
    assert.equal(observed.agent, 'mcp-ssh-manager');
    assert.equal(observed.args.at(-2), 'Mixed-Case');
    assert.match(observed.args.at(-1), /cd -- .* && printf/);
    assert.ok(observed.args.at(-1).includes(marker));
    assert.ok(observed.args.at(-1).includes('中文'));
    assert.ok(observed.args.includes('StrictHostKeyChecking=yes'));
    assert.ok(observed.args.includes('ClearAllForwardings=yes'));
    assert.ok(observed.args.includes('ExpectCount=0'));
    assert.ok(!observed.args.join(' ').includes('sudo-secret'));
    assert.equal(fs.existsSync(marker), false);
    ok('real subprocess keeps arguments literal, pipes stdin privately, streams both outputs and preserves exit status');
    await assert.rejects(manager.execCommandDirect('no-record'), /without a remote exit status/);
    await assert.rejects(manager.execCommandDirect('duplicate-record'), /duplicate tssh remote exit status/);
    ok('missing or duplicate remote status cannot turn a broken connection into success');

    let descendant;
    await assert.rejects(manager.execCommandDirect('tree', { timeout: 500, onStdout: text => { descendant = Number(text); } }), /Command timeout after 500ms/);
    assert.ok(descendant, 'descendant started');
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.throws(() => process.kill(descendant, 0), /ESRCH/);
    assert.equal(manager.processes.size, 0);
    ok('timeout escalates and removes the tssh process and its proxy descendants');

    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    const inflight = manager.execCommandDirect('hang', { timeout: 0, onStdout: ready });
    const disposed = assert.rejects(inflight, /disposed/);
    await started;
    manager.dispose();
    await disposed;
    assert.equal(manager.isConnected(), false);
    await assert.rejects(manager.execCommandDirect('later'), /Not connected/);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(manager.processes.size, 0);
    ok('disposing an adapter cancels its running commands and prevents new work');
    const missing = adapter({ tsshPath: path.join(scratch, 'missing-tssh') });
    await missing.connect();
    await assert.rejects(missing.execCommandDirect('echo fixture'), /Cannot start tssh.*Install tssh/);
    ok('missing executable reports an actionable error');
  }
} finally {
  for (const ssh of managers) ssh.dispose();
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log(`tssh adapter: ${passed} checks passed`);
