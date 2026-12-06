// Render the canonical SVG directly to transparent PNGs. Quick Look's
// thumbnail renderer composites it on white before writing the PNG.
/* global Image, document */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';

const root = new URL('../', import.meta.url);
const source = await fs.readFile(new URL('brand/icon.svg', root));
const dataUrl = `data:image/svg+xml;base64,${source.toString('base64')}`;
const targets = [
  [256, 'docs/images/icon.png'],
  [400, 'brand/logo-400.png'],
  [1024, 'desktop/electron/resources/icon.png'],
  // Traditional macOS .icns icons include transparent space around the tile.
  // 100px on each side puts the visible tile at 824px inside a 1024px canvas.
  [1024, 'desktop/electron/resources/icon-mac.png', 100],
];

let chromium;
try {
  ({ chromium } = createRequire(new URL('ui/package.json', root))('@playwright/test'));
} catch {
  console.error('Playwright is not installed in ui/: run `npm ci --prefix ui` first.');
  process.exit(1);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const icons = await page.evaluate(async ({ dataUrl, layouts }) => {
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return layouts.map(([size, inset]) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(image, inset, inset, size - inset * 2, size - inset * 2);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  }, { dataUrl, layouts: targets.map(([size, , inset = 0]) => [size, inset]) });
  for (const [index, [, path]] of targets.entries()) {
    await fs.writeFile(new URL(path, root), Buffer.from(icons[index], 'base64'));
    console.log(path);
  }
} finally {
  await browser.close();
}
