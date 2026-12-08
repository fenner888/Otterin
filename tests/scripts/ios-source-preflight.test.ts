import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(__dirname, '..', '..');
const script = 'scripts/release/verify-ios-source.mjs';
const localSessions = 'src/app/(main)/sessions.tsx';
const cloudSessions = 'src/app/cloud/index.tsx';
const sourceFiles = [
  script,
  'app.json',
  'package-lock.json',
  'src/auth/computerPairing.ts',
  'bridge/src/schemas.ts',
  'src/auth/deviceSigning.ts',
  'modules/devinx-device-crypto/ios/DevinXDeviceCryptoModule.swift',
  localSessions,
  cloudSessions,
];

let checkout: string;

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
}

function commitSource() {
  git('add', '-A', '--', ...sourceFiles);
  git(
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'Fixture source',
  );
}

function preflight() {
  return spawnSync(process.execPath, [script], { cwd: checkout, encoding: 'utf8' });
}

beforeEach(() => {
  checkout = mkdtempSync(join(tmpdir(), 'ios-source-preflight-'));
  for (const file of sourceFiles) {
    const path = join(checkout, file);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(root, file), path);
  }
  git('init', '-q');
  commitSource();
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
});

afterEach(() => {
  rmSync(checkout, { recursive: true, force: true });
});

it('verifies the current source tree and emits its provenance receipt', () => {
  const { status, stdout, stderr } = preflight();
  expect(stderr).toBe('');
  expect(status).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({
    sourceCommit: git('rev-parse', 'HEAD'),
    mainCommit: git('rev-parse', 'origin/main'),
    pairingProtocol: 2,
    lockfileBlob: git('rev-parse', 'HEAD:package-lock.json'),
  });
});

it('fails if the Local sessions screen is missing', () => {
  rmSync(join(checkout, localSessions));
  commitSource();
  const { status, stderr } = preflight();
  expect(status).not.toBe(0);
  expect(stderr).toContain(localSessions);
});

it('fails if the Cloud sessions screen no longer labels its Local switch', () => {
  const path = join(checkout, cloudSessions);
  const source = readFileSync(path, 'utf8');
  writeFileSync(
    path,
    source.replace('>Local</Text>', '>Device</Text>').replace('>Cloud</Text>', '>Local</Text>'),
  );
  commitSource();
  const { status, stderr } = preflight();
  expect(status).not.toBe(0);
  expect(stderr).toContain('Local mode switch is missing from the Cloud sessions screen.');
});
