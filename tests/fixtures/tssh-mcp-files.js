import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function verifyMCPFiles(plane, root, scratch) {
  const config = plane.store.getAllDecrypted().box;
  const managerHome = path.join(scratch, 'mcp-state');
  const source = path.join(scratch, 'local source.bin');
  const download = path.join(scratch, 'local download.bin');
  const bytes = Buffer.from(Array.from({ length: 128 * 1024 }, (_, index) => index % 256));
  fs.writeFileSync(source, bytes);
  const remote = '/中文 file; literal.bin';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_') && !key.startsWith('MCP_SSH_')));
  Object.assign(env, { SSH_MANAGER_HOME: managerHome, SSH_MANAGER_VAULT: plane.store.vaultPath,
    SSH_MANAGER_KEY_SOURCE: 'file', SSH_ENV_PATH: path.join(scratch, 'absent.env'),
    SSH_CONFIG_PATH: path.join(scratch, 'absent.toml'), SSH_MANAGER_APPROVAL_SOCKET: path.join(scratch, 'absent.sock'),
    SSH_LOG_FILE: path.join(scratch, 'mcp.log'), SSH_HISTORY_FILE: path.join(scratch, 'history.json') });
  const entry = fileURLToPath(new URL('../../src/index.js', import.meta.url));
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, env, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: 'tssh-file-wire', version: '1.0' });
  const text = result => result.content.map(item => item.text || '').join('\n');
  const call = (name, args) => client.callTool({ name, arguments: { server: 'box', ...args } });
  try {
    await client.connect(transport);
    const uploaded = await call('ssh_upload', { localPath: source, remotePath: remote });
    assert.match(text(uploaded), /uploaded successfully/, text(uploaded));
    assert.deepEqual(fs.readFileSync(path.join(root, remote)), bytes);
    const downloaded = await call('ssh_download', { localPath: download, remotePath: remote });
    assert.match(text(downloaded), /downloaded successfully/, text(downloaded));
    assert.deepEqual(fs.readFileSync(download), bytes);
    const tsshConfig = fs.readFileSync(config.tsshConfigPath);
    const protectedDownload = await call('ssh_download', { localPath: config.tsshConfigPath, remotePath: remote });
    assert.equal(protectedDownload.isError, true);
    assert.match(text(protectedDownload), /SSH Manager's own files/);
    assert.deepEqual(fs.readFileSync(config.tsshConfigPath), tsshConfig);
    plane.store.setServer('box', { ...config, mode: 'readonly' });
    const blocked = await call('ssh_upload', { localPath: source, remotePath: '/must-not-write' });
    assert.equal(blocked.isError, true);
    assert.match(text(blocked), /Policy denied/);
    assert.equal(fs.existsSync(path.join(root, 'must-not-write')), false);
    const transferRoot = path.join(scratch, 'transfers');
    fs.mkdirSync(transferRoot);
    plane.store.setServer('box', { ...config, mode: 'readonly', transferRoot });
    const outside = path.join(scratch, 'outside-transfer-root.bin');
    const blockedDownload = await call('ssh_download', { localPath: outside, remotePath: remote });
    assert.equal(blockedDownload.isError, true);
    assert.match(text(blockedDownload), /Transfer refused|transfer folder|transfer root/i);
    assert.equal(fs.existsSync(outside), false);
    const inside = await call('ssh_download', { localPath: 'inside.bin', remotePath: remote });
    assert.match(text(inside), /downloaded successfully/, text(inside));
    assert.deepEqual(fs.readFileSync(path.join(transferRoot, 'inside.bin')), bytes);
    plane.store.setServer('box', { ...config, approval: 'always' });
    const unapproved = await call('ssh_download', { localPath: path.join(scratch, 'unapproved'), remotePath: remote });
    assert.equal(unapproved.isError, true);
    assert.match(text(unapproved), /Approval denied/);
    assert.equal(fs.existsSync(path.join(scratch, 'unapproved')), false);
  } finally {
    plane.store.setServer('box', config);
    await client.close();
  }
}
