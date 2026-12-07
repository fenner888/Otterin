import { createRequire } from 'node:module';

import { getPathFromState } from 'expo-router/build/fork/getPathFromState';
import { appendQueryAndHash } from 'expo-router/build/fork/getPathFromState-forks';

describe('Expo Router query-string compatibility', () => {
  it('serializes query params through both router forks', () => {
    expect(getPathFromState({ routes: [{ name: 'search', params: { q: 'a & b' } }] })).toBe(
      '/search?q=a%20%26%20b',
    );
    expect(appendQueryAndHash('/search', { q: 'a & b', '#': 'results' })).toBe(
      '/search?q=a%20%26%20b#results',
    );
  });

  it('parses through the CommonJS decoder with tolerant percent decoding', () => {
    const requireFromRouter = createRequire(require.resolve('expo-router/package.json'));
    const queryString = requireFromRouter('query-string') as {
      parse: (query: string) => Record<string, unknown>;
    };

    expect(queryString.parse('q=caf%C3%A9+and+tea&incomplete=%C2')).toEqual({
      q: 'café and tea',
      incomplete: '\uFFFD',
    });
  });
});
