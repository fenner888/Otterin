import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Advisories are identified by their GitHub advisory URL (GHSA ID). npm reassigns the numeric
// `source` id and rewrites `range` when it re-issues an advisory, so those are not stable keys.
const APPROVED_ADVISORIES = Object.freeze([
  Object.freeze({
    name: 'image-size',
    severity: 'high',
    url: 'https://github.com/advisories/GHSA-w3rx-r6r6-pgpr',
    maxAffectedVersion: '2.0.2',
  }),
  Object.freeze({
    name: 'image-size',
    severity: 'high',
    url: 'https://github.com/advisories/GHSA-5p2g-fcmc-qvqq',
    maxAffectedVersion: '2.0.2',
  }),
]);
const EXCEPTION_EXPIRES_AT = Date.UTC(2026, 10, 30);
const EXCEPTION_EXPIRY_LABEL = '2026-11-30';

// Expo SDK 54 uses tar to unpack its own prebuild templates at build time, not in the app.
// Recheck and remove this exception when Expo ships a tar-8-compatible CLI.
const EXPO_CLI_PATH = 'node_modules/expo/node_modules/@expo/cli';
const EXPO_TAR_PATH = 'node_modules/expo/node_modules/tar';
const EXPO_TAR_HIGH_ADVISORIES = new Set([
  'GHSA-25mm-r35j-6hgm',
  'GHSA-3wwj-8j6r-q339',
  'GHSA-4pf9-5fpx-xmr6',
  'GHSA-6wwr-g865-f46r',
  'GHSA-72fp-85cc-g945',
  'GHSA-7c32-79xj-j3jp',
  'GHSA-9239-v992-p74f',
  'GHSA-98v3-7xjr-fg83',
  'GHSA-9hmx-4f52-v64x',
  'GHSA-ffhw-4r4q-5cwv',
  'GHSA-gvrf-jx37-rjv5',
  'GHSA-hqgx-p3r3-2cfg',
  'GHSA-jmj2-9c5q-vw73',
  'GHSA-mhqm-9wj8-w7r4',
  'GHSA-mpg7-vg3p-wc3m',
  'GHSA-qv2w-fc3h-pm27',
  'GHSA-rgjp-p5j7-w36x',
  'GHSA-wpwg-r92p-fjjh',
  'GHSA-xm6h-2993-3ch9',
].map((id) => `https://github.com/advisories/${id}`));
const EXPO_TAR_KNOWN_MODERATE = 'https://github.com/advisories/GHSA-p96f-8xj2-g85p';

function fail(message) {
  console.error(`Dependency audit gate failed: ${message}`);
  process.exit(1);
}

function runAudit() {
  const npmCli = process.env.npm_execpath;
  const executable = npmCli ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = npmCli
    ? [npmCli, 'audit', '--json', '--audit-level=high']
    : ['audit', '--json', '--audit-level=high'];
  const result = spawnSync(executable, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    fail(`npm audit could not run: ${result.error.message}`);
  }

  try {
    return JSON.parse(result.stdout);
  } catch {
    fail(`npm audit returned invalid JSON${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
  }
}

function advisoryLeaves(packageName, vulnerabilities, trail = []) {
  if (trail.includes(packageName)) {
    return [];
  }
  const vulnerability = vulnerabilities[packageName];
  if (!vulnerability || !Array.isArray(vulnerability.via) || vulnerability.via.length === 0) {
    fail(`npm audit did not provide a complete advisory chain for ${packageName}`);
  }

  return vulnerability.via.flatMap((entry) =>
    typeof entry === 'string'
      ? advisoryLeaves(entry, vulnerabilities, [...trail, packageName])
      : [entry],
  );
}

function compareVersions(a, b) {
  const [aParts, bParts] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) {
    if (aParts[i] !== bParts[i]) return aParts[i] - bParts[i];
  }
  return 0;
}

// Returns the highest inclusive upper bound across every `||` clause, or null when any clause
// lacks a `<=` bound or contains anything other than `>=`/`<=` semver comparators.
function rangeUpperBound(range) {
  if (typeof range !== 'string' || range.trim() === '') return null;
  let highest = null;
  for (const clause of range.split('||')) {
    const tokens = clause.trim().split(/\s+/);
    let upper = null;
    for (let i = 0; i < tokens.length; i += 1) {
      let match = /^(>=|<=)(\d+\.\d+\.\d+)$/.exec(tokens[i]);
      if (!match && /^(>=|<=)$/.test(tokens[i]) && /^\d+\.\d+\.\d+$/.test(tokens[i + 1] ?? '')) {
        match = [null, tokens[i], tokens[i + 1]];
        i += 1;
      }
      if (!match) return null;
      if (match[1] === '<=') {
        if (upper !== null) return null;
        upper = match[2];
      }
    }
    if (upper === null) return null;
    if (highest === null || compareVersions(upper, highest) > 0) highest = upper;
  }
  return highest;
}

function isApprovedAdvisory(advisory) {
  return APPROVED_ADVISORIES.some(
    (approved) =>
      advisory?.name === approved.name &&
      advisory?.severity === approved.severity &&
      advisory?.url === approved.url &&
      rangeUpperBound(advisory?.range) === approved.maxAffectedVersion,
  );
}

function hasOnlyExpoCliTar(vulnerabilities) {
  const tar = vulnerabilities.tar;
  const cli = vulnerabilities['@expo/cli'];
  if (
    tar?.nodes?.length !== 1 || tar.nodes[0] !== EXPO_TAR_PATH ||
    tar.effects?.length !== 1 || tar.effects[0] !== '@expo/cli' ||
    cli?.nodes?.length !== 1 || cli.nodes[0] !== EXPO_CLI_PATH ||
    !cli.via?.includes('tar') ||
    !tar.via?.every((advisory) =>
      advisory?.name === 'tar' &&
      (advisory.severity === 'high' && EXPO_TAR_HIGH_ADVISORIES.has(advisory.url) ||
        advisory.severity === 'moderate' && advisory.url === EXPO_TAR_KNOWN_MODERATE),
    )
  ) {
    return false;
  }

  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  if (
    packages?.[EXPO_TAR_PATH]?.version !== '7.5.24' ||
    !packages[EXPO_CLI_PATH]?.dependencies?.tar
  ) {
    return false;
  }
  return Object.entries(packages).every(([path, pkg]) => {
    if (path !== EXPO_TAR_PATH && (path.endsWith('/tar') || pkg.name === 'tar')) return false;
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].every(
      (field) => Object.entries(pkg[field] ?? {}).every(([name, spec]) =>
        (path === EXPO_CLI_PATH && field === 'dependencies' && name === 'tar') ||
        (name !== 'tar' && !/^npm:tar(?:@|$)/.test(spec)),
      ),
    );
  });
}

const report = runAudit();
const vulnerabilities = report?.vulnerabilities;
if (!vulnerabilities || typeof vulnerabilities !== 'object') {
  fail('npm audit omitted its vulnerability report');
}

const blocking = Object.entries(vulnerabilities).filter(([, vulnerability]) =>
  ['high', 'critical'].includes(vulnerability?.severity),
);
if (blocking.length === 0) {
  console.log('Dependency audit gate passed with zero high or critical vulnerabilities.');
  process.exit(0);
}

const unexpected = [];
const expoTarApproved = ['high', 'critical'].includes(vulnerabilities.tar?.severity) &&
  hasOnlyExpoCliTar(vulnerabilities);
let usesExpoTarException = false;
let usesImageSizeException = false;
for (const [packageName] of blocking) {
  const leaves = advisoryLeaves(packageName, vulnerabilities);
  if (leaves.length === 0) {
    unexpected.push({ packageName, advisory: 'no advisory leaf found' });
    continue;
  }
  const remaining = expoTarApproved && (packageName === 'tar' || packageName === '@expo/cli')
    ? leaves.filter((advisory) => !vulnerabilities.tar.via.includes(advisory))
    : leaves;
  if (remaining.length < leaves.length) {
    usesExpoTarException = true;
    // npm also reports moderate sibling leaves on entries made high by the tar chain.
    if (remaining.every(({ severity }) => severity === 'low' || severity === 'moderate')) continue;
  }
  for (const advisory of remaining) {
    if (!isApprovedAdvisory(advisory)) {
      unexpected.push({ packageName, advisory });
    } else {
      usesImageSizeException = true;
    }
  }
}
if (unexpected.length > 0) {
  fail(`unexpected high/critical advisory data:\n${JSON.stringify(unexpected, null, 2)}`);
}
if (usesImageSizeException && Date.now() >= EXCEPTION_EXPIRES_AT) {
  fail(
    'The exact image-size toolchain advisories still require a reviewed upstream-compatible ' +
      `resolution; the temporary exception expired on ${EXCEPTION_EXPIRY_LABEL}`,
  );
}

if (usesImageSizeException) {
  console.warn(
    'Dependency audit gate passed with a temporary exception for two exact image-size advisories.',
  );
}
if (usesExpoTarException) {
  console.warn('Dependency audit gate passed with the scoped Expo CLI tar build-time exception.');
}
