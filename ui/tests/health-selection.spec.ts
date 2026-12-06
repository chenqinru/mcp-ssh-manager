import { test, expect, apiUrl } from './fixtures';

test.use({ language: 'zh-CN' });

test('health checks use the searched selection, refresh it, and recheck one result', async ({ page, app }) => {
  for (const [name, host, group] of [
    ['node1', 'node-one.invalid', 'production'],
    ['node2', 'node-two.invalid', 'backup'],
    ['node3', 'node-three.invalid', 'staging'],
  ]) {
    const response = await page.request.post(apiUrl(app, '/api/servers'), {
      data: { name, host, group, user: 'fixture' },
    });
    expect(response.ok()).toBeTruthy();
  }

  const checks: Array<{ method: string; servers: string[] }> = [];
  let completeCheck!: () => void;
  await page.route('**/api/health**', async route => {
    const { servers } = route.request().postDataJSON() as { servers: string[] };
    checks.push({ method: route.request().method(), servers });
    const tookMs = checks.length;
    await new Promise<void>(resolve => { completeCheck = resolve; });
    await route.fulfill({ json: { results: servers.map(server => ({
      server, host: `${server}.invalid`, reachable: true, tookMs, uptime: 'up 1 day', cpu: { percent: 26 },
    })) } });
  });

  await page.goto(app.url);
  await page.getByRole('button', { name: '健康状态', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 740 });
  const header = page.locator('.page-header');
  await expect.poll(() => header.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.getByRole('button', { name: '选择服务器检查', exact: true }).click();

  const picker = page.getByRole('dialog', { name: '选择服务器检查' });
  const search = picker.getByRole('textbox', { name: '按名称、主机或分组搜索' });
  await expect(picker.getByRole('button', { name: '检查所选（0）' })).toBeDisabled();
  await search.fill('does-not-match');
  await expect(picker.getByRole('checkbox')).toHaveCount(0);
  await search.fill(' Production ');
  await expect(picker.getByRole('checkbox')).toHaveCount(1);
  await picker.getByRole('checkbox', { name: /node1/ }).check();
  await search.fill('node-three');
  await expect(picker.getByRole('checkbox')).toHaveCount(1);
  await picker.getByRole('checkbox', { name: /node3/ }).check();
  expect(checks).toEqual([]);
  await picker.getByRole('button', { name: '检查所选（2）' }).click();

  const selected = { method: 'POST', servers: ['node1', 'node3'] };
  await expect.poll(() => checks).toEqual([selected]);
  await expect(page.getByRole('status').filter({ hasText: '正在检查服务器…' })).toBeVisible();
  const checking = page.getByRole('button', { name: '正在检查…', exact: true });
  await expect(checking).toBeDisabled();
  await expect(checking.locator('svg')).not.toHaveCSS('animation-name', 'none');
  completeCheck();

  const cards = page.getByRole('article');
  await expect(cards).toHaveCount(2);
  const node1 = cards.filter({ has: page.getByRole('heading', { name: 'node1', exact: true }) });
  const node3 = cards.filter({ has: page.getByRole('heading', { name: 'node3', exact: true }) });
  await expect(node1).toBeVisible();
  await expect(node3).toBeVisible();

  const refresh = page.getByRole('button', { name: '刷新当前结果', exact: true });
  await refresh.click();
  await expect.poll(() => checks).toEqual([selected, selected]);
  await expect(page.getByRole('button', { name: '正在刷新…', exact: true })).toBeDisabled();
  await expect(page.locator('article[aria-busy="true"]')).toHaveCount(2);
  completeCheck();
  await expect(refresh).toBeEnabled();

  const recheck = node1.getByRole('button', { name: '重新检查 node1', exact: true });
  await recheck.click();
  await expect.poll(() => checks).toEqual([selected, selected, { method: 'POST', servers: ['node1'] }]);
  await expect(node1).toHaveAttribute('aria-busy', 'true');
  await expect(node3).toHaveAttribute('aria-busy', 'false');
  await expect(recheck.locator('svg')).not.toHaveCSS('animation-name', 'none');
  completeCheck();
  await expect(recheck).toBeEnabled();
  await expect(node1).toContainText('3 毫秒');
  await expect(node3).toContainText('2 毫秒');
  await expect(cards).toHaveCount(2);
});

test('checking all has no selection and a failed refresh preserves results for retry', async ({ page, app }) => {
  const checks: Array<string[] | null> = [];
  await page.route('**/api/health**', async route => {
    const body = route.request().postDataJSON() as { servers: string[] } | null;
    checks.push(body?.servers ?? null);
    if (checks.length === 2) {
      await route.fulfill({ status: 503, json: { error: 'Fixture request failed' } });
      return;
    }
    await route.fulfill({ json: { results: [{
      server: 'node1', host: 'node-one.invalid', reachable: false,
      tookMs: checks.length, timedOut: false, error: 'Fixture connection error',
    }] } });
  });

  await page.goto(app.url);
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '健康状态', exact: true }).click();
  await page.getByRole('button', { name: '检查所有服务器', exact: true }).click();

  const card = page.getByRole('article');
  const refresh = page.getByRole('button', { name: '刷新当前结果', exact: true });
  await expect(card).toContainText('node-one.invalid · 1 毫秒后连接失败');
  expect(checks).toEqual([null]);
  await refresh.click();
  await expect(page.getByRole('alert')).toContainText('健康检查失败：Fixture request failed');
  await expect(card).toContainText('1 毫秒');
  await refresh.click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(card).toContainText('3 毫秒');
  expect(checks).toEqual([null, ['node1'], ['node1']]);
});
