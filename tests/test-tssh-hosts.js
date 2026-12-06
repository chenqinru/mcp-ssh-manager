import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listTSSHHosts } from '../src/tssh-hosts.js';

if (process.platform === 'win32') {
  console.log('SKIP: POSIX executable tssh-list fixture');
  process.exit(0);
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tssh-hosts-'));
const executable = path.join(scratch, 'fake tssh.mjs');
const config = path.join(scratch, 'config with spaces; literal.json');
try {
  fs.writeFileSync(executable, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== '--list-hosts') throw new Error('unexpected operation');
if (args.includes('fail')) { process.stdout.write('synthetic-secret'); process.stderr.write('synthetic-secret'); process.exit(1); }
process.stdout.write(args.includes('-F') ? fs.readFileSync(args[args.indexOf('-F') + 1], 'utf8') : '[]');
`, { mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify([
    { Alias: 'Mixed-Case', Host: 'fixture.invalid', User: 'fixture', Port: '2222', GroupLabels: '研发',
      Args: { Password: 'synthetic-secret' }, Password: 'synthetic-secret', IdentityFile: 'private-path', ProxyCommand: 'synthetic-secret' },
    { Alias: 'Mixed-Case', Host: 'duplicate.invalid' },
    { Alias: 'mixed-case', Host: 'other.invalid' },
    { Alias: '开发机', Host: '' },
    { Alias: '*' }, { Alias: 'wild?' }, { Alias: '!excluded' }, { Alias: '-F' }, { Alias: 'two words' }, null,
  ]));
  const hosts = await listTSSHHosts({ tsshPath: executable, tsshConfigPath: config });
  assert.equal(hosts.length, 3);
  assert.deepEqual(hosts[0], { alias: 'Mixed-Case', host: 'fixture.invalid', user: 'fixture', port: '2222', group: '研发' });
  assert.equal(hosts[1].alias, 'mixed-case', 'case-distinct aliases are preserved');
  assert.equal(hosts[2].host, '开发机');
  assert.doesNotMatch(JSON.stringify(hosts), /synthetic-secret|private-path|Args|IdentityFile|ProxyCommand/);
  console.log('✓ host list preserves literal aliases/paths, removes selectors/duplicates and returns only whitelisted metadata');
  assert.deepEqual(await listTSSHHosts({ tsshPath: executable }), []);
  for (const malformed of ['not json', '{}']) {
    fs.writeFileSync(config, malformed);
    await assert.rejects(listTSSHHosts({ tsshPath: executable, tsshConfigPath: config }), /invalid host list/);
  }
  console.log('✓ empty config is valid and invalid output cannot masquerade as a host list');
  await assert.rejects(listTSSHHosts({ tsshPath: executable, tsshConfigPath: 'fail' }), error => {
    assert.match(error.message, /Could not read tssh hosts/);
    assert.doesNotMatch(error.message, /synthetic-secret/);
    return true;
  });
  await assert.rejects(listTSSHHosts({ tsshPath: path.join(scratch, 'absent') }), /Cannot start tssh/);
  await assert.rejects(listTSSHHosts({ tsshConfigPath: 42 }), /Invalid tssh/);
  await assert.rejects(listTSSHHosts({ tsshPath: '\0' }), /Invalid tssh/);
  console.log('✓ failed processes return useful errors without raw output, and invalid paths are rejected');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
