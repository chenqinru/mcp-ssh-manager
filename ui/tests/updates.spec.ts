import AxeBuilder from '@axe-core/playwright';
import { test, expect, apiUrl } from './fixtures';
import { selectorLabel } from './languages';

test('outside the desktop application there is no Updates tab and no endpoint', async ({ page, app }) => {
  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Options', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Appearance' })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Updates/ })).toHaveCount(0);
  expect((await page.request.get(apiUrl(app, '/api/app-update'))).status()).toBe(404);
});

test.describe('the desktop application', () => {
  test.use({ appUpdates: true });

  test('reports a newer upstream version and links to the release without upgrading', async ({ page, app }) => {
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

    // Nothing to say yet: no mark on the rail.
    await expect(page.getByRole('button', { name: 'Options', exact: true })).toBeVisible();
    await expect(page.getByText('Upstream update available')).toHaveCount(0);

    await page.getByRole('button', { name: 'Options', exact: true }).click();
    await page.getByRole('tab', { name: 'Updates' }).click();
    await expect(page.getByRole('heading', { name: 'SSH Manager 4.0.0-beta.3' })).toBeVisible();
    await expect(page.getByText('preview build')).toBeVisible();
    await expect(page.getByText('Not checked yet.')).toBeVisible();

    // A check that finds something, anywhere: the panel, the rail and the tab all say so.
    await page.getByRole('button', { name: 'Check now' }).click();
    await expect(page.getByText('Checking for updates…')).toBeVisible();
    await expect(page.getByText('Upstream version 4.1.0 is available')).toBeVisible();
    // The rail's mark: its name follows the state, so it is found by where it is and what it says.
    const chip = page.locator('.sidebar-nav').getByRole('button').filter({ hasText: 'Version 4.1.0' });
    await expect(chip).toContainText('Upstream update available');
    await expect(page.getByRole('button', { name: 'Options (update available)' })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Updates/ }).getByRole('img', { name: 'update available' })).toBeVisible();

    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const accessibility = await new AxeBuilder({ page }).include('[role="tabpanel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);

    await expect(page.getByRole('link', { name: 'View upstream release' })).toHaveAttribute('href',
      'https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.1.0');
    await expect(page.getByRole('tabpanel').getByRole('button', { name: /download|install|restart/i })).toHaveCount(0);
    await page.getByRole('button', { name: 'Check now' }).click();
    await expect(page.getByText('Upstream version 4.1.0 is available')).toBeVisible();

    await page.getByRole('tab', { name: 'Appearance' }).click();
    await page.getByLabel(selectorLabel, { exact: true }).selectOption('zh-CN');
    await page.getByRole('tab', { name: '更新' }).click();
    await expect(page.getByText('上游已发布 4.1.0')).toBeVisible();
    await expect(page.getByRole('link', { name: '查看上游发布说明' })).toBeVisible();

    // A failed check must say so and leave the last known release accessible.
    await page.route('**/api/app-update/check?*', route => route.fulfill({ json: {
      currentVersion: '4.0.0-beta.3', status: 'error', channel: 'preview',
      version: '4.1.0', releaseUrl: 'https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.1.0',
      error: 'GitHub Releases returned HTTP 403',
    } }));
    await page.getByRole('button', { name: '立即检查' }).click();
    await expect(page.getByRole('alert')).toContainText('HTTP 403');
    await expect(page.getByRole('link', { name: '查看上游发布说明' })).toBeVisible();
  });

  test('the mark on the rail opens Options at the Updates tab, from any screen', async ({ page, app }) => {
    await page.goto(app.url);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    // Found by the control plane rather than by a click in the page.
    await page.request.post(apiUrl(app, '/api/app-update/check'));
    const chip = page.getByRole('button', { name: /Upstream update available/ });
    await expect(chip).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Servers' })).toBeVisible();
    await chip.click();
    await expect(page.getByRole('tab', { name: /Updates/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Upstream version 4.1.0 is available')).toBeVisible();
  });
});
