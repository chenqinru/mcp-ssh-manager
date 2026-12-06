import { test, expect, apiUrl } from './fixtures';

test.use({ language: 'zh-CN' });

test('local tssh errors are translated and are not displayed as timeouts', async ({ page, app }) => {
  await page.request.post(apiUrl(app, '/api/servers'), { data: { name: 'local_fixture', backend: 'tssh', host: 'fixture' } });
  const error = 'Cannot start tssh (tssh). Install tssh or set tssh_path to its executable.';
  await page.route('**/api/health?*', route => route.fulfill({ json: { results: [
    { server: 'local_fixture', host: 'fixture', reachable: false, tookMs: 1, timedOut: false, error },
    { server: 'timeout_fixture', host: 'fixture', reachable: false, tookMs: 20000, timedOut: true, error: 'Command timeout after 20000ms' },
  ] } }));
  await page.route('**/api/terminal?*', route => route.fulfill({ status: 502, json: { error } }));
  await page.goto(app.url);
  await page.getByRole('button', { name: '健康状态', exact: true }).click();
  await page.getByRole('button', { name: '检查所有服务器', exact: true }).click();
  const local = page.getByRole('article').filter({ hasText: 'local_fixture' });
  await expect(local).toContainText('无法启动 tssh');
  await expect(local).toContainText('1 毫秒后连接失败');
  await expect(local).not.toContainText('毫秒后超时');
  await expect(page.getByRole('article').filter({ hasText: 'timeout_fixture' })).toContainText('毫秒后超时');
  await page.getByRole('button', { name: '服务器', exact: true }).click();
  await page.getByRole('button', { name: '打开终端', exact: true }).click();
  await expect(page.locator('.xterm')).toContainText('无法启动 tssh');
});
