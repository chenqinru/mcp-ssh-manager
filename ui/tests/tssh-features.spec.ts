import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createCandidatePreview } from '../../scripts/preview-candidate.mjs';
import { test, expect, apiUrl } from './fixtures';
import { serveLoginShell } from '../../tests/fixtures/tssh-login-shell.js';
import { shellQuote } from '../../src/shell-quote.js';

test('tssh cards open real terminals/files, and health and group actions work from the page', async ({ page, app }) => {
  const binary = process.env.SSH_TEST_TSSH_PATH || 'tssh';
  test.skip(process.platform === 'win32' || spawnSync(binary, ['-v'], { timeout: 5000 }).status !== 0, 'POSIX real tssh fixture');
  const fixture = await createCandidatePreview(fileURLToPath(new URL('../..', import.meta.url)), {
    serveShell(session: any, { remote, home, reply }: any) {
      serveLoginShell(session, { cwd: remote, env: { HOME: home, PS1: 'demo@local-preview:/srv$ ' }, onCommand(source: string) {
        return source.replace(/\( eval [\s\S]*? \) < "\$__mcp_dir\/in"/,
          `( eval ${shellQuote(`printf %s ${shellQuote(reply(source))}`)} ) < "$__mcp_dir/in"`);
      } });
    },
  });
  try {
    const sshHome = path.join(app.home, '.ssh');
    await fs.mkdir(sshHome, { recursive: true });
    const known = path.join(sshHome, 'known_hosts');
    const config = path.join(sshHome, 'config');
    await fs.writeFile(known, `[127.0.0.1]:${fixture.port} ${fixture.publicHostKey}\n`);
    await fs.writeFile(config, `Host Tssh-Box\n HostName 127.0.0.1\n Port ${fixture.port}\n User demo\n Password ${fixture.password}\n UserKnownHostsFile "${known}"\n GlobalKnownHostsFile none\n`);
    const saved = await page.request.post(apiUrl(app, '/api/servers'), { data: {
      name: 'tssh_box', backend: 'ssh2', host: '127.0.0.1', port: fixture.port, user: 'demo', password: 'wrong-fixture-password',
      mode: 'unrestricted', approval: 'always',
    } });
    expect(saved.ok()).toBeTruthy();
    const group = await page.request.post(apiUrl(app, '/api/groups'), { data: { name: 'capabilities', servers: ['tssh_box'] } });
    expect(group.ok()).toBeTruthy();
    await page.goto(app.url);
    await page.getByRole('button', { name: 'Browse files', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Could not read this directory' })).toContainText('Authentication failed');
    await expect(page.getByText('Empty directory', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit connection', exact: true }).click();
    await expect(page.getByRole('dialog').getByLabel('Connection backend')).toHaveValue('ssh2');
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Servers', exact: true }).click();
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const importer = page.getByRole('dialog');
    await importer.getByRole('button', { name: /tssh configured hosts/ }).click();
    await expect(importer.getByLabel('Mode', { exact: true })).toHaveValue('readonly');
    await expect(importer.getByLabel('Approval', { exact: true })).toHaveValue('never');
    await expect(importer.getByRole('button', { name: 'Import 0 servers' })).toBeDisabled();
    await importer.getByLabel('Allow replacing existing servers').check();
    await expect(importer.getByLabel('Select tssh_box', { exact: true })).not.toBeChecked();
    await importer.getByLabel('Select tssh_box', { exact: true }).check();
    await importer.getByRole('button', { name: 'Import 1 server' }).click();
    await expect(importer).toHaveCount(0);
    await expect(page.getByText('tssh · Tssh-Box')).toBeVisible();
    const listing = await (await page.request.get(apiUrl(app, '/api/servers'))).json();
    expect(listing.servers[0]).toMatchObject({ backend: 'tssh', host: 'Tssh-Box', mode: 'unrestricted', approval: 'always' });
    await page.getByRole('button', { name: 'Health', exact: true }).click();
    await page.getByRole('button', { name: 'Check every server', exact: true }).click();
    await expect(page.getByRole('article').filter({ hasText: 'tssh_box' })).toContainText('13%');
    await expect(page.getByRole('article').filter({ hasText: 'tssh_box' })).toContainText('25%');
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Groups', exact: true }).click();
    page.once('dialog', dialog => void dialog.accept('whoami'));
    await page.getByRole('button', { name: 'Run a command on capabilities', exact: true }).click();
    await expect(page.locator('pre')).toContainText('demo');
    await page.getByRole('button', { name: 'Servers', exact: true }).click();
    await page.getByRole('button', { name: 'Open a shell', exact: true }).click();
    await expect(page.locator('.xterm')).toContainText('demo@local-preview');
    await page.locator('.xterm').click();
    await page.keyboard.type('whoami');
    await page.keyboard.press('Enter');
    await expect(page.locator('.xterm')).toContainText('demo');
    await page.getByRole('button', { name: 'Servers', exact: true }).click();
    await page.getByRole('button', { name: 'Browse files', exact: true }).click();
    await page.getByRole('button', { name: 'Go to existing', exact: true }).click();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    // Native SFTP now inherits the login's real cwd instead of a subsystem's
    // synthetic home; walk to the fixture's srv directory in the file pane.
    await expect(page.getByRole('row').filter({ has: page.getByText('srv', { exact: true }) })).toBeVisible();
  } finally { await fixture.close(); }
});
