#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLATFORM_PACKAGES = Object.freeze({
  'darwin-arm64': { pkg: '@prebase/cli-darwin-arm64', bin: 'prebase' },
  'darwin-x64': { pkg: '@prebase/cli-darwin-x64', bin: 'prebase' },
  'linux-x64': { pkg: '@prebase/cli-linux-x64-gnu', bin: 'prebase' },
  'win32-x64': { pkg: '@prebase/cli-win32-x64', bin: 'prebase.exe' },
});

function isMuslLinux() {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report && typeof process.report.getReport === 'function'
      ? process.report.getReport()
      : null;
    if (report && report.header && report.header.glibcVersionRuntime) {
      return false;
    }
  } catch {
    // Fallback to dynamic linker check below
  }
  try {
    const entries = fs.readdirSync('/lib');
    return entries.some((name) => name.startsWith('ld-musl-'));
  } catch {
    return false;
  }
}

function resolveNativeBinary() {
  const key = `${process.platform}-${process.arch}`;
  const target = PLATFORM_PACKAGES[key];
  if (!target) {
    console.error(
      `prebase: prebuilt binaries are not available for platform ${key}.\n` +
      'Supported npm platforms: darwin-arm64, darwin-x64, linux-x64 (glibc), win32-x64.\n' +
      'See https://github.com/Qtrick/prebase-cli for source build instructions.'
    );
    process.exit(1);
  }

  if (process.platform === 'linux' && isMuslLinux()) {
    console.error(
      'prebase: Linux prebuilt binaries require glibc (musl libc such as Alpine Linux is unsupported).\n' +
      'See https://github.com/Qtrick/prebase-cli for source build instructions.'
    );
    process.exit(1);
  }

  let pkgJsonPath;
  try {
    pkgJsonPath = require.resolve(`${target.pkg}/package.json`);
  } catch {
    console.error(
      `prebase: optional native package '${target.pkg}' is not installed.\n` +
      'Reinstall without --omit=optional, or download the release archive from:\n' +
      'https://github.com/Qtrick/prebase-cli/releases'
    );
    process.exit(1);
  }

  const binPath = path.join(path.dirname(pkgJsonPath), 'bin', target.bin);
  if (!fs.existsSync(binPath)) {
    console.error(`prebase: expected native executable missing at ${binPath}`);
    process.exit(1);
  }
  return binPath;
}

const binPath = resolveNativeBinary();
const result = spawnSync(binPath, process.argv.slice(2), {
  stdio: 'inherit',
  shell: false,
  windowsHide: false,
});

if (result.error) {
  console.error(`prebase: failed to launch native executable: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status === null ? 1 : result.status);
