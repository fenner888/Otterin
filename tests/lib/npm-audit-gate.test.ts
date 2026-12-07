import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const gate = resolve(__dirname, '../../scripts/security/npm-audit-gate.mjs');
const cliPath = 'node_modules/expo/node_modules/@expo/cli';
const tarPath = 'node_modules/expo/node_modules/tar';

function runGate(change: (fixture: ReturnType<typeof auditFixture>) => void = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'otterin-audit-gate-'));
  try {
    const fixture = auditFixture();
    change(fixture);
    const npmCli = join(directory, 'mock-npm.cjs');
    writeFileSync(npmCli, `console.log(JSON.stringify(${JSON.stringify(fixture.report)}));`);
    writeFileSync(join(directory, 'package-lock.json'), JSON.stringify(fixture.lock));
    return spawnSync(process.execPath, [gate], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: npmCli },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function auditFixture() {
  const tarAdvisory = {
    name: 'tar',
    severity: 'high',
    url: 'https://github.com/advisories/GHSA-7c32-79xj-j3jp',
  };
  const siblingAdvisory = { name: 'minimatch', severity: 'moderate' };
  return {
    report: {
      vulnerabilities: {
        tar: { severity: 'high', nodes: [tarPath], effects: ['@expo/cli'], via: [tarAdvisory] },
        '@expo/cli': { severity: 'high', nodes: [cliPath], via: ['tar', siblingAdvisory] },
      },
    },
    lock: {
      packages: {
        '': { dependencies: { expo: '54.0.35' } as Record<string, string> },
        [cliPath]: { dependencies: { tar: '^7.5.2' } },
        [tarPath]: { version: '7.5.24' },
      },
    },
    tarAdvisory,
    siblingAdvisory,
  };
}

describe('npm audit gate for the Expo CLI toolchain', () => {
  it('rejects a formerly allowlisted tar advisory even when scoped to the Expo CLI', () => {
    const result = runGate();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Dependency audit gate failed: unexpected high/critical advisory data');
    expect(result.stderr).toContain('GHSA-7c32-79xj-j3jp');
  });

  it.each([
    ['another installed tar', ({ report }) => report.vulnerabilities.tar.nodes.push('node_modules/tar')],
    ['another tar consumer', ({ report }) => report.vulnerabilities.tar.effects.push('app')],
    ['a root tar alias', ({ lock }) => { lock.packages[''].dependencies.decoder = 'npm:tar@7.5.24'; }],
    ['an unreviewed tar advisory', ({ tarAdvisory }) => { tarAdvisory.url += '-unknown'; }],
    ['a critical tar advisory', ({ tarAdvisory }) => { tarAdvisory.severity = 'critical'; }],
    ['an unrelated high advisory', ({ siblingAdvisory }) => { siblingAdvisory.severity = 'high'; }],
  ] satisfies [string, Parameters<typeof runGate>[0]][])('rejects %s', (_name, change) => {
    const result = runGate(change);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Dependency audit gate failed: unexpected high/critical advisory data');
  });
});
