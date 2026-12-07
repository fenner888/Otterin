import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

it('extracts the SDK 54 Expo prebuild template, preserving renames and its checksum', async () => {
  const expoPackage = require.resolve('expo/package.json');
  const requireFromExpo = createRequire(expoPackage);
  const cliRoot = dirname(requireFromExpo.resolve('@expo/cli/package.json'));
  const { extractLocalNpmTarballAsync } = requireFromExpo(
    join(cliRoot, 'build', 'src', 'utils', 'npm.js'),
  ) as {
    extractLocalNpmTarballAsync(path: string, options: { cwd: string; name: string }): Promise<string>;
  };
  const template = join(dirname(expoPackage), 'template.tgz');
  const cwd = mkdtempSync(join(tmpdir(), 'otterin-expo-template-'));
  try {
    const checksum = await extractLocalNpmTarballAsync(template, { cwd, name: 'Otterin' });

    expect(checksum).toBe(createHash('md5').update(readFileSync(template)).digest('hex'));
    expect(existsSync(join(cwd, '.gitignore'))).toBe(true);
    expect(existsSync(join(cwd, 'ios', 'Otterin.xcodeproj', 'project.pbxproj'))).toBe(true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
