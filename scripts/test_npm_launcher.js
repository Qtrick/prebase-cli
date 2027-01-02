#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LAUNCHER_PATH = path.join(ROOT, 'packaging', 'npm', 'prebase-cli', 'bin', 'prebase.js');
const launcher = require(LAUNCHER_PATH);

function testPureLauncherLogic() {
  // 1. Node.js minimum version enforcement (>= 22)
  assert.equal(launcher.checkNodeVersion('22.0.0').ok, true);
  assert.equal(launcher.checkNodeVersion('24.17.0').ok, true);
  const oldNode = launcher.checkNodeVersion('20.18.0');
  assert.equal(oldNode.ok, false);
  assert.match(oldNode.error, /Node\.js >= 22\.0\.0/);

  // 2. Supported 3-target platform matrix & Intel Mac / Rosetta rejection
  assert.deepEqual(Object.keys(launcher.PLATFORM_PACKAGES).sort(), [
    'darwin-arm64',
    'linux-x64',
    'win32-x64',
  ]);
  const darwinX64 = launcher.resolvePlatformSupport({ platform: 'darwin', arch: 'x64' });
  assert.equal(darwinX64.ok, false);
  assert.match(darwinX64.error, /Rosetta|Intel/i);

  const linuxArm64 = launcher.resolvePlatformSupport({
    platform: 'linux',
    arch: 'arm64',
    glibcVersion: '2.39',
  });
  assert.equal(linuxArm64.ok, false);
  assert.match(linuxArm64.error, /linux-arm64/);

  const winArm64 = launcher.resolvePlatformSupport({ platform: 'win32', arch: 'arm64' });
  assert.equal(winArm64.ok, false);
  assert.match(winArm64.error, /win32-arm64/);

  // 3. Linux glibc vs musl vs unknown libc detection
  const linuxGlibc = launcher.resolvePlatformSupport({
    platform: 'linux',
    arch: 'x64',
    glibcVersion: '2.39',
    libEntries: [],
  });
  assert.equal(linuxGlibc.ok, true);
  assert.equal(linuxGlibc.target.pkg, '@prebase/cli-linux-x64-gnu');

  const linuxMusl = launcher.resolvePlatformSupport({
    platform: 'linux',
    arch: 'x64',
    glibcVersion: null,
    libEntries: ['ld-musl-x86_64.so.1'],
  });
  assert.equal(linuxMusl.ok, false);
  assert.match(linuxMusl.error, /musl|Alpine/i);

  const linuxUnknownLibc = launcher.resolvePlatformSupport({
    platform: 'linux',
    arch: 'x64',
    glibcVersion: null,
    libEntries: [],
  });
  assert.equal(linuxUnknownLibc.ok, false);
  assert.match(linuxUnknownLibc.error, /could not verify glibc/i);

  // 4. Missing optional dependency (--omit=optional) diagnostic
  const missingOpt = launcher.resolveNativeBinary({
    nodeVersion: '22.0.0',
    platform: 'darwin',
    arch: 'arm64',
    resolvePkg: () => {
      throw new Error('MODULE_NOT_FOUND');
    },
  });
  assert.equal(missingOpt.ok, false);
  assert.match(missingOpt.error, /--omit=optional/);
  assert.match(missingOpt.error, /@prebase\/cli-darwin-arm64/);

  // 5. Missing binary inside installed platform package
  const fakeLauncherPkg = JSON.stringify({
    name: '@prebase/cli',
    version: '0.1.0',
    optionalDependencies: { '@prebase/cli-darwin-arm64': '0.1.0' },
  });
  const missingBin = launcher.resolveNativeBinary({
    nodeVersion: '22.0.0',
    platform: 'darwin',
    arch: 'arm64',
    launcherPkgJsonPath: '/tmp/launcher/package.json',
    resolvePkg: () => '/tmp/fake-pkg/package.json',
    readFileSync: (p) =>
      p === '/tmp/launcher/package.json'
        ? fakeLauncherPkg
        : JSON.stringify({ name: '@prebase/cli-darwin-arm64', version: '0.1.0' }),
    lstatSync: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(missingBin.ok, false);
  assert.match(missingBin.error, /expected native executable is missing/i);

  // 6. F19: Native package version mismatch refused before execution
  const versionMismatch = launcher.resolveNativeBinary({
    nodeVersion: '22.0.0',
    platform: 'darwin',
    arch: 'arm64',
    launcherPkgJsonPath: '/tmp/launcher/package.json',
    resolvePkg: () => '/tmp/fake-pkg/package.json',
    readFileSync: (p) =>
      p === '/tmp/launcher/package.json'
        ? fakeLauncherPkg
        : JSON.stringify({ name: '@prebase/cli-darwin-arm64', version: '0.0.9' }),
    lstatSync: () => ({ isFile: () => true }),
  });
  assert.equal(versionMismatch.ok, false);
  assert.match(versionMismatch.error, /version mismatch/i);
  assert.match(versionMismatch.error, /0\.0\.9/);
  assert.match(versionMismatch.error, /0\.1\.0/);

  // 7. F19: Native package name mismatch & non-regular binary refused
  const nameMismatch = launcher.resolveNativeBinary({
    nodeVersion: '22.0.0',
    platform: 'darwin',
    arch: 'arm64',
    launcherPkgJsonPath: '/tmp/launcher/package.json',
    resolvePkg: () => '/tmp/fake-pkg/package.json',
    readFileSync: (p) =>
      p === '/tmp/launcher/package.json'
        ? fakeLauncherPkg
        : JSON.stringify({ name: '@prebase/cli-linux-x64-gnu', version: '0.1.0' }),
    lstatSync: () => ({ isFile: () => true }),
  });
  assert.equal(nameMismatch.ok, false);
  assert.match(nameMismatch.error, /name.*does not match/i);

  const nonRegularBin = launcher.resolveNativeBinary({
    nodeVersion: '22.0.0',
    platform: 'darwin',
    arch: 'arm64',
    launcherPkgJsonPath: '/tmp/launcher/package.json',
    resolvePkg: () => '/tmp/fake-pkg/package.json',
    readFileSync: (p) =>
      p === '/tmp/launcher/package.json'
        ? fakeLauncherPkg
        : JSON.stringify({ name: '@prebase/cli-darwin-arm64', version: '0.1.0' }),
    lstatSync: () => ({ isFile: () => false }),
  });
  assert.equal(nonRegularBin.ok, false);
  assert.match(nonRegularBin.error, /not a regular file/i);
}

async function testInstalledArgForwardingAndSignalCleanup() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return;
  }
  const key = `${process.platform}-${process.arch}`;
  const spec = launcher.PLATFORM_PACKAGES[key];
  if (!spec) {
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prebase-launcher-test-'));
  try {
    const pkgDir = path.join(tmpRoot, 'node_modules', '@prebase', 'cli');
    const platDir = path.join(tmpRoot, 'node_modules', ...spec.pkg.split('/'));
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(platDir, 'bin'), { recursive: true });
    fs.copyFileSync(LAUNCHER_PATH, path.join(pkgDir, 'bin', 'prebase.js'));
    fs.copyFileSync(
      path.join(ROOT, 'packaging', 'npm', 'prebase-cli', 'package.json'),
      path.join(pkgDir, 'package.json')
    );
    fs.writeFileSync(
      path.join(platDir, 'package.json'),
      JSON.stringify({ name: spec.pkg, version: '0.1.0' })
    );

    const fakeBin = path.join(platDir, 'bin', spec.bin);
    const pidFile = path.join(tmpRoot, 'child.pid');
    const markerFile = path.join(tmpRoot, 'child.sig');
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.argv[2];
if (mode === '--echo-args') {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(3) }));
  process.stderr.write('stderr-channel-ok\\n');
  process.exit(0);
}
if (mode === '--exit-code') {
  process.exit(Number.parseInt(process.argv[3] || '1', 10));
}
if (mode === '--wait-signal') {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  const stop = (sig) => {
    fs.writeFileSync(${JSON.stringify(markerFile)}, sig);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  setInterval(() => {}, 1000);
}
`,
      { mode: 0o755 }
    );

    const copiedLauncher = path.join(pkgDir, 'bin', 'prebase.js');
    // Test 1: Special characters, spaces, unicode, leading dash, shell metacharacters (never shell-evaluated)
    const trickyArgs = [
      '--echo-args',
      '--json',
      'path with spaces/café file.ts',
      '$(echo PWNED); rm -rf /',
      '"quoted" & `backticks`',
      '-n',
    ];
    const argRes = spawnSync(process.execPath, [copiedLauncher, ...trickyArgs], {
      encoding: 'utf8',
    });
    assert.equal(argRes.status, 0);
    assert.equal(argRes.stderr, 'stderr-channel-ok\n');
    const parsed = JSON.parse(argRes.stdout);
    assert.deepEqual(parsed.argv, trickyArgs.slice(1));

    // Test 2: Nonzero exit code forwarding
    const exitRes = spawnSync(process.execPath, [copiedLauncher, '--exit-code', '42'], {
      encoding: 'utf8',
    });
    assert.equal(exitRes.status, 42);

    // Test 3: SIGTERM sent to launcher PID forwards to native child and reaps cleanly (no orphan)
    const child = spawn(process.execPath, [copiedLauncher, '--wait-signal'], {
      stdio: 'ignore',
    });
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    assert.equal(fs.existsSync(pidFile), true, 'Fake native child did not start');
    const nativePid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    child.kill('SIGTERM');

    const exitPromise = new Promise((resolve) => {
      child.on('exit', (code, sig) => resolve({ code, sig }));
    });
    const res = await exitPromise;
    assert.equal(res.code, 0, `Expected clean exit 0 after SIGTERM, got ${JSON.stringify(res)}`);
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'SIGTERM');
    let alive = true;
    try {
      process.kill(nativePid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, 'Native child process was orphaned after launcher exit!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  testPureLauncherLogic();
  await testInstalledArgForwardingAndSignalCleanup();
  console.log('[PASS] npm launcher unit, diagnostic, argument forwarding & signal cleanup tests verified');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
