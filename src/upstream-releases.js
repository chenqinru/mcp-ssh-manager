import { compareVersions, RELEASES_PAGE } from './desktop-install.js';

const UPSTREAM_API = 'https://api.github.com/repos/bvisible/mcp-ssh-manager/releases';
const VERSION_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

/** Read release metadata only. This checker has no installer or download path. */
export async function findUpstreamRelease(currentVersion, channel, request = globalThis.fetch) {
  const preview = channel === 'preview';
  const response = await request(`${UPSTREAM_API}${preview ? '?per_page=100' : '/latest'}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'mcp-ssh-manager' },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`GitHub Releases returned HTTP ${response.status}`);

  const body = await response.json();
  if (preview ? !Array.isArray(body) : !body || typeof body !== 'object' || !('tag_name' in body) || typeof body.tag_name !== 'string') {
    throw new Error('GitHub Releases returned an unexpected response');
  }
  const releases = Array.isArray(body) ? body : [body];
  let latest = null;
  for (const release of releases) {
    if (!release || release.draft || (!preview && release.prerelease)) continue;
    const version = VERSION_TAG.exec(release.tag_name)?.[1];
    if (!version || (!preview && version.includes('-'))) continue;
    if (compareVersions(version, currentVersion) > 0 && (!latest || compareVersions(version, latest) > 0)) {
      latest = version;
    }
  }
  return latest ? { version: latest, releaseUrl: `${RELEASES_PAGE}/tag/v${latest}` } : null;
}
