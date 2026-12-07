const { readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const router = dirname(require.resolve('expo-router/package.json'));
const original = 'const queryString = __importStar(require("query-string"));';
const replacement = 'const queryString = require("query-string").default;';

for (const file of ['getPathFromState.js', 'getPathFromState-forks.js']) {
  const path = join(router, 'build', 'fork', file);
  const source = readFileSync(path, 'utf8');
  if (source.includes(replacement)) continue;
  if (!source.includes(original)) {
    throw new Error(`Expo Router's query-string import changed: ${file}`);
  }
  writeFileSync(path, source.replace(original, replacement));
}
