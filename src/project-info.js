import fs from 'node:fs';

const { repository } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const github = new URL(repository.url.replace(/^git\+/, '').replace(/\.git$/, ''));

export const REPOSITORY = github.href;
export const RELEASES_PAGE = `${REPOSITORY}/releases`;
export const RELEASES_API = `https://api.github.com/repos${github.pathname}/releases`;
export const MACOS_DEVELOPER_TEAM_ID = null;
