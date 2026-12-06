// Operates only on copies in the packaged app, never the development install.
const fs = require('node:fs');
const path = require('node:path');

function byteSize(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((total, name) => total + byteSize(path.join(file, name)), 0);
}

function trimNodePty(directory, platform, arch) {
  if (!['darwin', 'win32', 'linux'].includes(platform)
      || !['ia32', 'x64', 'armv7l', 'arm64', 'universal'].includes(arch)
      || (arch === 'universal' && platform !== 'darwin')) {
    throw new Error(`Unsupported node-pty packaging target: ${platform}/${arch}`);
  }
  const architectures = arch === 'universal' ? ['arm64', 'x64'] : [arch];
  const keep = new Set(architectures.map(cpu => `${platform}-${cpu}`));
  let removedBytes = 0;
  const remove = file => {
    if (!fs.existsSync(file)) return;
    removedBytes += byteSize(file);
    fs.rmSync(file, { recursive: true, force: true });
  };
  const prebuilds = path.join(directory, 'prebuilds');
  if (fs.existsSync(prebuilds)) {
    for (const name of fs.readdirSync(prebuilds)) {
      if (!keep.has(name)) remove(path.join(prebuilds, name));
    }
  }
  // Runtime loads lib/ plus prebuilds/<platform>-<arch> or build/Release.
  // Source trees and debug symbols are needed to build/debug it, not run it.
  const stripSources = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) stripSources(file);
      else if (!/^(?:licen[cs]e|notice|copying|copyright)(?:[.-]|$)/i.test(entry.name)) remove(file);
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  for (const name of ['deps', 'src', 'scripts', 'third_party', 'typings']) stripSources(path.join(directory, name));
  remove(path.join(directory, 'binding.gyp'));
  const stripDebugFiles = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (/\.(?:pdb|map|d\.ts)$|\.test\.js$|\.dSYM$/i.test(entry.name)) remove(file);
      else if (entry.isDirectory()) stripDebugFiles(file);
    }
  };
  stripDebugFiles(directory);
  return removedBytes;
}

module.exports = { byteSize, trimNodePty };
