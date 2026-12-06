/**
 * Give node-pty's spawn helper back its executable bit.
 *
 * The npm tarball ships `prebuilds/<platform>/spawn-helper` as 644. node-pty
 * runs it for every pseudo-terminal it opens, so without the bit the first
 * local shell dies on `posix_spawnp failed` — and only in a packaged build,
 * because a developer's checkout usually has a chmod'd copy from somewhere.
 *
 * Before signing rather than after: this is a nested Mach-O executable, and it
 * has to be signed as one for the notarized app to pass Gatekeeper.
 */
const fs = require('fs');
const path = require('path');
const { trimNodePty } = require('./trim-node-pty.cjs');

/**
 * npm's node-pty tarball has macOS and Windows prebuilds only. The engine's
 * dependency install skips scripts, so supply the Node-API binary Electron
 * built for this Linux target. Both copies are used on the same architecture.
 */
function prepareLinuxEnginePty(resources) {
  const dependency = path.join('node_modules', 'node-pty');
  const native = path.join(resources, 'app.asar.unpacked', dependency);
  const engine = path.join(resources, 'engine', dependency);
  const manifest = path.join(engine, 'package.json');
  const engineVersion = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
  const { version } = require('node-pty/package.json');
  if (version !== engineVersion) {
    throw new Error(`Building the Linux engine requires matching node-pty versions (${engineVersion} vs ${version})`);
  }
  const release = path.join('build', 'Release');
  fs.mkdirSync(path.join(engine, release), { recursive: true });
  fs.copyFileSync(path.join(native, release, 'pty.node'), path.join(engine, release, 'pty.node'));
}

exports.default = async function afterPack(context) {
  const unpacked = context.appOutDir;
  if (context.electronPlatformName === 'linux') {
    prepareLinuxEnginePty(context.packager.getResourcesDir(unpacked));
  }
  const arch = require('electron-builder').Arch[context.arch];
  const found = [];
  let removedBytes = 0;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // a directory we cannot read has nothing we need
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node-pty' && path.basename(dir) === 'node_modules') {
          removedBytes += trimNodePty(full, context.electronPlatformName, arch);
        }
        walk(full);
      } else if (entry.name === 'spawn-helper') found.push(full);
    }
  };
  walk(unpacked);
  console.log(`  • removed ${(removedBytes / 1024 / 1024).toFixed(2)} MiB of unused node-pty files (${context.electronPlatformName}/${arch})`);

  for (const file of found) {
    fs.chmodSync(file, 0o755);
    console.log(`  • made executable  ${path.relative(unpacked, file)}`);
  }
  if (found.length === 0) console.log('  • no macOS spawn-helper present; packaged smoke tests verify the native shell');
};
