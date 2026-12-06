import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-import-api-'));
process.env.SSH_MANAGER_HOME = scratch;
process.env.SSH_MANAGER_KEY_SOURCE = 'file';
process.env.SSH_LOG_FILE = path.join(scratch, 'test.log');
const { ControlPlane } = await import('../src/control-plane.js');
const plane = new ControlPlane({ vaultPath: path.join(scratch, 'vault.json'), socketPath: path.join(scratch, 'approval.sock') });
try {
  const { url } = await plane.start();
  const base = new URL(url);
  const post = (route, body) => fetch(`${base.origin}${route}${base.search}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/servers', { name: 'added_default', host: 'example' })).status, 200);
  assert.equal((await post('/api/import/apply', { servers: [{ name: 'imported_default', host: 'example' }] })).status, 200);
  for (const name of ['added_default', 'imported_default']) {
    const record = plane.store.getAllDecrypted()[name];
    assert.equal(record.mode, 'readonly');
    assert.equal(record.approval, 'never');
  }
  plane.store.setServer('old', { host: 'old.example', user: 'operator', password: 'fixture-secret',
    mode: 'readonly', approval: 'always', auditLog: '/fixture/audit', denyPatterns: ['danger'] });

  if (process.platform !== 'win32') {
    const executable = path.join(scratch, 'tssh-fixture');
    fs.writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify([
      {Alias:'Mixed-Host',Host:'private.internal',User:'secret-user',GroupLabels:'ops',Args:{Password:'must-not-leak'}},
      {Alias:'Mixed_Host',Host:'another.internal'}, {Alias:'*'}, {Alias:'!hidden'}]));\n`, { mode: 0o700 });
    const previewResponse = await post('/api/import/preview', { source: 'tssh', tsshPath: executable });
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.deepEqual(preview.fresh.map(server => server.name), ['mixed_host', 'mixed_host_2']);
    assert.equal(preview.fresh[0].host, 'Mixed-Host');
    assert.equal(preview.fresh[0].backend, 'tssh');
    assert.equal(preview.fresh[0].group, 'ops');
    assert.doesNotMatch(JSON.stringify(preview), /must-not-leak|secret-user|private.internal/);
    const saved = await post('/api/import/apply', { servers: preview.fresh, permissions: { mode: 'readonly', approval: 'always' } });
    assert.equal(saved.status, 200);
    assert.equal(plane.store.getAllDecrypted().mixed_host.backend, 'tssh');
    assert.equal(plane.store.getAllDecrypted().mixed_host.approval, 'always');
    assert.equal(plane.store.getAllDecrypted().mixed_host_2.host, 'Mixed_Host');
    console.log('✓ tssh import uses literal aliases, groups and explicit permission defaults, without copying credentials');
  }

  const before = fs.readFileSync(plane.store.vaultPath, 'utf8');
  const deniedReplace = await post('/api/import/apply', { servers: [{ name: 'old', host: 'new' }] });
  assert.equal(deniedReplace.status, 409);
  assert.equal(fs.readFileSync(plane.store.vaultPath, 'utf8'), before);
  const invalid = await post('/api/import/apply', { servers: [{ name: 'would_save', host: 'example' }, { name: 'bad name', host: 'example' }] });
  assert.equal(invalid.status, 400);
  assert.equal(fs.readFileSync(plane.store.vaultPath, 'utf8'), before);
  const invalidMode = await post('/api/import/apply', { servers: [{ name: 'bad_mode', host: 'example' }], permissions: { mode: 'typo' } });
  assert.equal(invalidMode.status, 400);
  console.log('✓ conflicts require explicit replacement; invalid batches write nothing');

  const replacement = { name: 'old', backend: 'tssh', host: 'Original-Alias' };
  assert.equal((await post('/api/import/apply', { servers: [replacement], replace: true,
    permissions: { mode: 'unrestricted', approval: 'never' } })).status, 200);
  const updated = plane.store.getAllDecrypted().old;
  assert.equal(updated.mode, 'readonly');
  assert.equal(updated.approval, 'always');
  assert.equal(updated.auditLog, '/fixture/audit');
  assert.deepEqual(updated.denyPatterns, ['danger']);
  assert.equal(updated.port, 0);
  assert.equal(updated.user, '');
  assert.equal(updated.password, '');
  assert.equal(updated.host, 'Original-Alias');
  assert.equal((await post('/api/import/apply', { servers: [replacement], replace: true,
    preservePermissions: false, permissions: { mode: 'restricted', approval: 'destructive', allowPatterns: ['^ls'] } })).status, 200);
  assert.equal(plane.store.getAllDecrypted().old.mode, 'restricted');
  console.log('✓ replacements share Add Server backend cleanup and retain policies unless the operator explicitly changes them');
} finally {
  await plane.stop();
  fs.rmSync(scratch, { recursive: true, force: true });
}
