import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import ssh2 from 'ssh2';

/** Same loopback fixtures and assertions, exercised through either transport. */
export function fixtureConnection(scratch, port, keyFile, direct) {
  if (process.env.SSH_TEST_BACKEND !== 'tssh') return direct;
  const key = ssh2.utils.parseKey(fs.readFileSync(keyFile));
  const known = path.join(scratch, 'tssh-known-hosts');
  fs.writeFileSync(known, `[127.0.0.1]:${port} ${key.type} ${key.getPublicSSH().toString('base64')}\n`);
  const config = path.join(scratch, 'tssh-fixture-config');
  const alias = `fixture-${randomUUID()}`;
  fs.writeFileSync(config, `Host ${alias}\n HostName 127.0.0.1\n Port ${port}\n User fixture\n Password fixture-only-password\n UserKnownHostsFile "${known}"\n GlobalKnownHostsFile none\n`);
  return { backend: 'tssh', host: alias, tsshPath: process.env.SSH_TEST_TSSH_PATH || 'tssh', tsshConfigPath: config };
}
