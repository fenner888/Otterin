import type { ReactNode } from 'react';
import { render } from '@testing-library/react-native';

import RootLayout from '../../src/app/_layout';

const mockRedirect = jest.fn();
let mockSegments: string[];

jest.mock('../../global.css', () => ({}));
jest.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => {
    mockRedirect(href);
    return null;
  },
  Stack: Object.assign(() => null, { Screen: () => null }),
  useSegments: () => mockSegments,
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => jest.fn()),
}));
jest.mock('@theme/index', () => ({
  loadThemePreference: jest.fn(),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
  useTheme: () => ({ name: 'dark', tokens: { surface0: { hex: 'surface' } } }),
}));
jest.mock('@auth/ConnectionContext', () => ({
  ConnectionProvider: ({ children }: { children: ReactNode }) => children,
  useConnections: () => ({ isConfigured: false, isLoading: false }),
}));
jest.mock('@auth/cloudAccess', () => ({
  initializeCloudAccess: jest.fn(),
  useCloudAccess: { subscribe: () => jest.fn() },
}));
jest.mock('@components/PrivacyShield', () => ({ PrivacyShield: () => null }));

beforeEach(() => mockRedirect.mockClear());

it.each(['settings', 'bots', 'privacy'])('keeps %s open without a paired computer', (screen) => {
  mockSegments = ['(main)', screen];

  render(<RootLayout />);

  expect(mockRedirect).not.toHaveBeenCalled();
});

it('still redirects from local sessions to onboarding without a paired computer', () => {
  mockSegments = ['(main)', 'sessions'];

  render(<RootLayout />);

  expect(mockRedirect).toHaveBeenCalledWith('/(onboarding)');
});
