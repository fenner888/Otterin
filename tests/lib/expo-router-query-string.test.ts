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
});
