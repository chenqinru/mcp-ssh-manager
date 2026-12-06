import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect, apiUrl } from './fixtures';

test('existing tssh hosts can be searched, selected and saved without copying credentials', async ({ page, app }) => {
  test.skip(process.platform === 'win32', 'POSIX tssh executable fixture');
  const binary = path.join(app.home, 'list tssh.mjs');
  await fs.writeFile(binary, `#!${process.execPath}
import { spawn } from 'node:child_process';
if (process.argv.includes('--list-hosts')) {
  process.stdout.write(JSON.stringify([
    { Alias: 'Prod-A', Host: 'prod.internal', Port: '2222', User: 'deploy', GroupLabels: 'ops', Args: { Password: 'fixture-secret' }, IdentityFile: 'fixture-private-key' },
    { Alias: 'Dev-B', Host: 'dev.internal', Port: '22', User: 'dev', GroupLabels: 'engineering' }
  ]));
} else {
  spawn('/bin/bash', ['--noprofile', '--norc', '-i'], { stdio: 'inherit' })
    .on('exit', code => process.exit(code ?? 1));
}
`, { mode: 0o700 });
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'prod_a', host: 'unrelated.invalid', user: 'fixture' } });
  await page.goto(app.url);
  await page.getByRole('button', { name: 'Add a server', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Connection backend').selectOption('tssh');
  await dialog.getByLabel('tssh executable').fill(binary);
  await expect(dialog.getByRole('option', { name: /Prod-A.*prod.internal/ })).toBeVisible();
  await expect(dialog.getByRole('option', { name: /Dev-B.*dev.internal/ })).toBeVisible();
  const alias = dialog.getByRole('combobox', { name: 'tssh host alias' });
  await alias.fill('ops');
  await expect(dialog.getByRole('listbox').getByRole('option')).toHaveCount(1);
  await alias.press('ArrowDown');
  await alias.press('Enter');
  await expect(alias).toHaveValue('Prod-A');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('prod_a_2');
  await expect(dialog.getByLabel('Group', { exact: true })).toHaveValue('ops');
  const before = await (await page.request.get(apiUrl(app, '/api/servers'))).json();
  expect(before.servers).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Test connection', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('Connection successful');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const after = await (await page.request.get(apiUrl(app, '/api/servers'))).json();
  expect(after.servers).toHaveLength(2);
  const saved = after.servers.find((server: { name: string }) => server.name === 'prod_a_2');
  expect(saved.host).toBe('Prod-A');
  expect(saved.backend).toBe('tssh');
  expect(saved.user).toBe('');
  expect(saved.port).toBe(0);
  expect(JSON.stringify(saved)).not.toContain('fixture-secret');
  expect(JSON.stringify(saved)).not.toContain('fixture-private-key');
  expect(after.servers.find((server: { name: string }) => server.name === 'prod_a').host).toBe('unrelated.invalid');
});

test.describe('Chinese host picker', () => {
  test.use({ language: 'zh-CN' });

  test('default host loading, refresh and config changes show only the current result', async ({ page, app }) => {
    const requests: (string | undefined)[] = [];
    let releaseSlow = () => {};
    let slowFinished = false;
    const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
    await page.route('**/api/tssh/hosts?*', async route => {
      const { tsshConfigPath } = route.request().postDataJSON();
      requests.push(tsshConfigPath);
      if (tsshConfigPath === 'slow-config') await slow;
      const alias = tsshConfigPath || 'Default-Host';
      await route.fulfill({ json: { hosts: [{ alias, host: 'fixture.invalid', user: 'fixture', port: '22', group: '' }] } }).catch(() => {});
      if (tsshConfigPath === 'slow-config') slowFinished = true;
    });
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '添加服务器', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('连接方式').selectOption('tssh');
    await expect(dialog.getByRole('option', { name: /Default-Host/ })).toBeVisible();
    const first = requests.length;
    await dialog.getByRole('button', { name: '重新加载 tssh 主机' }).click();
    await expect.poll(() => requests.length).toBeGreaterThan(first);
    try {
      await dialog.getByLabel('tssh 配置文件').fill('slow-config');
      await expect.poll(() => requests).toContain('slow-config');
      await dialog.getByLabel('tssh 配置文件').fill('new-config');
      await dialog.getByRole('combobox', { name: 'tssh 主机别名' }).focus();
      await expect(dialog.getByRole('option', { name: /new-config/ })).toBeVisible();
    } finally {
      releaseSlow();
    }
    await expect.poll(() => slowFinished).toBeTruthy();
    await expect(dialog.getByRole('option', { name: /slow-config/ })).toHaveCount(0);
    await expect(dialog.getByRole('option', { name: /Default-Host/ })).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    expect((await (await page.request.get(apiUrl(app, '/api/servers'))).json()).servers).toHaveLength(0);
  });
});

test('failed host loading can be retried and manual aliases remain usable', async ({ page, app }) => {
  let fail = true;
  await page.route('**/api/tssh/hosts?*', route => route.fulfill(fail
    ? { status: 502, json: { error: 'Could not read tssh hosts. Check tssh version and config path.' } }
    : { json: { hosts: [] } }));
  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Add a server', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Connection backend').selectOption('tssh');
  await expect(dialog.getByText('Could not read tssh hosts. Check tssh version and config path.')).toBeVisible();
  fail = false;
  await dialog.getByRole('button', { name: 'Reload tssh hosts' }).click();
  await expect(dialog.getByText('No hosts found. Check the tssh config path or enter an alias manually.')).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('manual_alias');
  await dialog.getByRole('combobox', { name: 'tssh host alias' }).fill('Exact-Alias');
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});
