#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MIN_NODE_MAJOR = 22;

const PLATFORM_PACKAGES = Object.freeze({
  'darwin-arm64': { pkg: '@prebase/cli-darwin-arm64', bin: 'prebase' },
  'linux-x64': { pkg: '@prebase/cli-linux-x64-gnu', bin: 'prebase' },
  'win32-x64': { pkg: '@prebase/cli-win32-x64', bin: 'prebase.exe' },
});

function checkNodeVersion(versionString = process.versions.node) {
  const major = Number.parseInt(String(versionString).split('.')[0], 10);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    return {
      ok: false,
      error:
        `prebase: Node.js >= ${MIN_NODE_MAJOR}.0.0 is required (found v${versionString}).\n` +
        'Upgrade to a supported Node.js LTS release (v22, v24, or v26).',
    };
  }
  return { ok: true };
}

function detectLinuxLibc(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') {
    return { kind: 'not-linux' };
  }

  let glibcVersion = null;
  if (opts.glibcVersion !== undefined) {
    glibcVersion = opts.glibcVersion;
  } else {
    try {
      const report = process.report && typeof process.report.getReport === 'function'
        ? process.report.getReport()
        : null;
      if (report && report.header && report.header.glibcVersionRuntime) {
        glibcVersion = String(report.header.glibcVersionRuntime);
      }
    } catch {
      // Fall through to linker checks
    }
  }

  if (glibcVersion) {
    return { kind: 'glibc', version: glibcVersion };
  }

  const libEntries = opts.libEntries !== undefined ? opts.libEntries : (() => {
    try {
      return fs.readdirSync('/lib');
    } catch {
      return [];
    }
  })();

  if (libEntries.some((name) => name.startsWith('ld-musl-'))) {
    return { kind: 'musl' };
  }

  return { kind: 'unknown' };
}

function resolvePlatformSupport(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const key = `${platform}-${arch}`;

  if (key === 'darwin-x64') {
    return {
      ok: false,
      error:
        'prebase: macOS x64 (Intel / Rosetta) is not supported.\n' +
        'Supported macOS builds target Apple Silicon (arm64) with native ARM64 Node.js.\n' +
        'If you are running on Apple Silicon under Rosetta, install and use native ARM64 Node.js.',
    };
  }

  const target = PLATFORM_PACKAGES[key];
  if (!target) {
    return {
      ok: false,
      error:
        `prebase: prebuilt binaries are not available for platform ${key} (Node.js process.arch=${arch}).\n` +
        'Supported npm platforms: darwin-arm64 (Apple Silicon), linux-x64 (glibc), win32-x64.\n' +
        'See https://github.com/Qtrick/prebase-cli for contributor source build instructions.',
    };
  }

  if (platform === 'linux') {
    const libc = detectLinuxLibc({
      platform,
      glibcVersion: opts.glibcVersion,
      libEntries: opts.libEntries,
    });
    if (libc.kind === 'musl') {
      return {
        ok: false,
        error:
          'prebase: Linux prebuilt binaries require glibc (musl libc such as Alpine Linux is unsupported).\n' +
          'See https://github.com/Qtrick/prebase-cli for contributor source build instructions.',
      };
    }
    if (libc.kind !== 'glibc') {
      return {
        ok: false,
        error:
          'prebase: could not verify glibc runtime on this Linux host.\n' +
          'Supported Linux builds require a glibc environment (e.g., Ubuntu 24.04 x64 or compatible).\n' +
          'See https://github.com/Qtrick/prebase-cli for contributor source build instructions.',
      };
    }
  }

  return { ok: true, target };
}

function resolveNativeBinary(opts = {}) {
  const nodeCheck = checkNodeVersion(opts.nodeVersion);
  if (!nodeCheck.ok) {
    return { ok: false, error: nodeCheck.error };
  }

  const support = resolvePlatformSupport(opts);
  if (!support.ok) {
    return support;
  }
  const { target } = support;

  const resolvePkg = opts.resolvePkg || ((id) => require.resolve(id));
  const readFileSync = opts.readFileSync || ((p) => fs.readFileSync(p, 'utf8'));
  const lstatSync = opts.lstatSync || ((p) => fs.lstatSync(p));
  const launcherPkgJsonPath = opts.launcherPkgJsonPath || path.join(__dirname, '..', 'package.json');

  let expectedVersion = null;
  try {
    const launcherPkg = JSON.parse(readFileSync(launcherPkgJsonPath));
    const optDeps = launcherPkg && launcherPkg.optionalDependencies;
    if (!optDeps || typeof optDeps !== 'object' || typeof optDeps[target.pkg] !== 'string') {
      return {
        ok: false,
        error:
          `prebase: launcher package manifest is missing optionalDependencies['${target.pkg}'].\n` +
          'Reinstall with: npm install -g @prebase/cli',
      };
    }
    expectedVersion = optDeps[target.pkg];
  } catch (err) {
    return {
      ok: false,
      error:
        `prebase: failed to read launcher package metadata (${err.message}).\n` +
        'Reinstall with: npm install -g @prebase/cli',
    };
  }

  let pkgJsonPath;
  try {
    pkgJsonPath = resolvePkg(`${target.pkg}/package.json`);
  } catch {
    return {
      ok: false,
      error:
        `prebase: optional native package '${target.pkg}' is not installed.\n` +
        'Reinstall with: npm install -g @prebase/cli (do not pass --omit=optional),\n' +
        'or download the verified release archive from https://github.com/Qtrick/prebase-cli/releases',
    };
  }

  let nativePkg;
  try {
    nativePkg = JSON.parse(readFileSync(pkgJsonPath));
  } catch (err) {
    return {
      ok: false,
      error:
        `prebase: failed to read metadata for installed native package '${target.pkg}' (${err.message}).\n` +
        'Reinstall with: npm install -g @prebase/cli',
    };
  }

  if (!nativePkg || nativePkg.name !== target.pkg) {
    return {
      ok: false,
      error:
        `prebase: resolved package name '${nativePkg && nativePkg.name}' does not match expected '${target.pkg}'.\n` +
        'Reinstall with: npm install -g @prebase/cli',
    };
  }

  if (nativePkg.version !== expectedVersion) {
    return {
      ok: false,
      error:
        `prebase: native package '${target.pkg}' version mismatch (installed ${nativePkg.version}, expected ${expectedVersion}).\n` +
        `Reinstall with: npm install -g @prebase/cli@${expectedVersion}`,
    };
  }

  const pkgRoot = path.dirname(pkgJsonPath);
  const binPath = path.join(pkgRoot, 'bin', target.bin);
  const rel = path.relative(pkgRoot, binPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      error: `prebase: resolved binary path escaped package directory for '${target.pkg}'.`,
    };
  }

  let binStat;
  try {
    binStat = lstatSync(binPath);
  } catch {
    return {
      ok: false,
      error:
        `prebase: expected native executable is missing from installed package '${target.pkg}'.\n` +
        'Reinstall @prebase/cli to restore the native binary.',
    };
  }

  if (!binStat.isFile()) {
    return {
      ok: false,
      error:
        `prebase: expected native executable in '${target.pkg}' is not a regular file.\n` +
        'Reinstall @prebase/cli to restore the native binary.',
    };
  }

  return { ok: true, binPath, pkg: target.pkg, version: nativePkg.version };
}

function main() {
  const resolved = resolveNativeBinary();
  if (!resolved.ok) {
    console.error(resolved.error);
    process.exit(1);
  }

  let child;
  try {
    child = spawn(resolved.binPath, process.argv.slice(2), {
      stdio: 'inherit',
      shell: false,
      windowsHide: false,
    });
  } catch (err) {
    console.error(`prebase: failed to launch native executable: ${err.message}`);
    process.exit(1);
  }

  let exited = false;
  const forwardSignals = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = new Map();

  for (const sig of forwardSignals) {
    const handler = () => {
      if (!exited && child.pid) {
        try {
          child.kill(sig);
        } catch {
          // Child may have already exited
        }
      }
    };
    handlers.set(sig, handler);
    process.on(sig, handler);
  }

  const cleanupSignalHandlers = () => {
    for (const [sig, handler] of handlers) {
      process.removeListener(sig, handler);
    }
  };

  child.on('error', (err) => {
    exited = true;
    cleanupSignalHandlers();
    console.error(`prebase: failed to launch native executable: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, sig) => {
    exited = true;
    cleanupSignalHandlers();
    if (sig) {
      try {
        process.kill(process.pid, sig);
        return;
      } catch {
        process.exit(1);
      }
    }
    process.exit(code === null ? 1 : code);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  MIN_NODE_MAJOR,
  PLATFORM_PACKAGES,
  checkNodeVersion,
  detectLinuxLibc,
  resolvePlatformSupport,
  resolveNativeBinary,
};
