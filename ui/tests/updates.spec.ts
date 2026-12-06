import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect, apiUrl } from './fixtures';
import { requestApproval } from './engine';
import { selectorLabel } from './languages';

const releases = 'https://github.com/chenqinru/mcp-ssh-manager/releases';
const releaseUrl = `${releases}/tag/v4.1.0`;

test('outside the desktop application there is no Updates tab and no endpoint', async ({ page, app }) => {
  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Options', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Appearance' })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Updates/ })).toHaveCount(0);
  expect((await page.request.get(apiUrl(app, '/api/app-update'))).status()).toBe(404);
  for (const action of ['check', 'download', 'install']) {
    expect((await page.request.post(apiUrl(app, `/api/app-update/${action}`))).status()).toBe(404);
  }
});

test.describe('the desktop application', () => {
  test.use({ appUpdates: true });

  test('downloads a fork release and restarts when the user chooses', async ({ page, app }) => {
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

    // Nothing to say yet: no mark on the rail.
    await expect(page.getByRole('button', { name: 'Options', exact: true })).toBeVisible();
    await expect(page.getByText('Update available', { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Updates' }).click();
    await expect(page.getByRole('heading', { name: 'SSH Manager 4.0.0-beta.3' })).toBeVisible();
    await expect(page.getByText('preview build')).toBeVisible();
    await expect(page.getByText('Not checked yet.')).toBeVisible();

    // A check that finds something, anywhere: the panel, the rail and the tab all say so.
    await page.getByRole('button', { name: 'Check now' }).click();
    await expect(page.getByText('Checking for updates…')).toBeVisible();
    await expect(page.getByText('Version 4.1.0 is available')).toBeVisible();
    // The rail's mark: its name follows the state, so it is found by where it is and what it says.
    const chip = page.locator('.sidebar-nav').getByRole('button').filter({ hasText: 'Version 4.1.0' });
    await expect(chip).toContainText('Update available');
    await expect(page.getByRole('button', { name: 'Options (update available)' })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Updates/ }).getByRole('img', { name: 'update available' })).toBeVisible();

    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);

    await expect(page.getByRole('link', { name: 'View release page' })).toHaveAttribute('href', releaseUrl);
    const panel = page.getByRole('tabpanel');
    await expect(panel.getByRole('progressbar')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Restart to update' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Download 4.1.0' }).click();
    const progress = panel.getByRole('progressbar', { name: 'Download' });
    await expect(progress).toBeVisible();
    await expect(progress).toHaveAttribute('aria-valuenow', /^(25|50|75)$/);
    await expect(panel.getByText('Version 4.1.0 is ready to install')).toBeVisible();
    await expect(chip).toContainText('Restart to update');

    const quitFlag = path.join(app.home, 'update-quit.flag');
    expect(await fs.readFile(quitFlag, 'utf8').catch(() => null)).toBeNull();
    const approval = requestApproval(app.approvalSocket, 'echo pending-approval');
    await expect(panel.getByRole('alert')).toContainText('1 command is waiting for your decision.');
    const restart = panel.getByRole('button', { name: 'Restart to update' });
    await expect(restart).toHaveAccessibleDescription(/Restarting drops it/);
    await restart.click();
    await expect(panel.getByText('Restarting to update…')).toBeVisible();
    await expect.poll(() => fs.readFile(quitFlag, 'utf8')).toBe('1');
    // The fixture stays alive after the simulated quit.
    await page.getByRole('button', { name: /^Waiting/ }).click();
    await page.getByRole('button', { name: 'Refuse' }).click();
    expect((await approval.decision).decision).toBe('deny');
  });

  test('keeps release notes available and permits another attempt after a failure', async ({ page, app }) => {
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Updates' }).click();
    await page.getByRole('button', { name: 'Check now' }).click();
    await expect(page.getByText('Version 4.1.0 is available')).toBeVisible();

    await page.getByRole('tab', { name: 'Appearance' }).click();
    await page.getByLabel(selectorLabel, { exact: true }).selectOption('zh-CN');
    await page.getByRole('tab', { name: '更新' }).click();
    await expect(page.getByText('新版本 4.1.0 已发布')).toBeVisible();
    await expect(page.getByRole('link', { name: '查看发布页' })).toBeVisible();

    const endpoint = '**/api/app-update/check?*';
    await page.route(endpoint, route => route.fulfill({ status: 500, json: { error: 'GitHub Releases returned HTTP 403' } }));
    await page.getByRole('button', { name: '立即检查' }).click();
    await expect(page.getByRole('alert')).toContainText('HTTP 403');
    await expect(page.getByRole('link', { name: '查看发布页' })).toHaveAttribute('href', releaseUrl);
    await page.unroute(endpoint);
    await page.getByRole('button', { name: '立即检查' }).click();
    await expect(page.getByText('新版本 4.1.0 已发布')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    const downloadEndpoint = '**/api/app-update/download?*';
    await page.route(downloadEndpoint, route => route.fulfill({ status: 500, json: { error: 'SHA-256 does not match' } }));
    await page.getByRole('button', { name: '下载 4.1.0' }).click();
    await expect(page.getByRole('alert')).toContainText('SHA-256 does not match');
    await expect(page.getByRole('link', { name: '查看发布页' })).toHaveAttribute('href', releaseUrl);
    await page.unroute(downloadEndpoint);
    await page.getByRole('button', { name: '下载 4.1.0' }).click();
    await expect(page.getByRole('button', { name: '重启并更新' }).last()).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('sends unsupported installations to the fork Releases page', async ({ page, app }) => {
    await page.route('**/api/app-update?*', route => route.fulfill({ json: {
      currentVersion: '4.1.0', status: 'idle', channel: 'stable', supported: false, reason: 'appimage-required', releases,
    } }));
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Updates' }).click();
    const panel = page.getByRole('tabpanel');
    await expect(panel.getByText('In-app updates require the AppImage on Linux.')).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Download from GitHub Releases' })).toHaveAttribute('href', releases);
    await expect(panel.getByRole('button')).toHaveCount(0);
  });

  test('the mark on the rail opens Options at the Updates tab, from any screen', async ({ page, app }) => {
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    // Found by the control plane rather than by a click in the page.
    await page.request.post(apiUrl(app, '/api/app-update/check'));
    const chip = page.getByRole('button', { name: /Update available/ });
    await expect(chip).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Servers' })).toBeVisible();
    await chip.click();
    await expect(page.getByRole('tab', { name: /Updates/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Version 4.1.0 is available')).toBeVisible();
  });
});
