import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import type { PairedComputerSummary } from '@auth/pairedComputers';

const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockComputers: PairedComputerSummary[];

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-router', () => ({
  useRouter: () => ({ back: jest.fn(), canGoBack: () => false, push: mockPush, replace: mockReplace }),
}));
jest.mock('@theme/index', () => ({
  setThemePreference: jest.fn(),
  useThemePreference: () => 'system',
  useTheme: () => ({
    tokens: {
      textMid: { hex: 'mid' },
      textLow: { hex: 'low' },
      finished: { hex: 'finished' },
      brand: { hex: 'brand' },
      brandText: { hex: 'brand-text' },
      textAlwaysWhite: { hex: 'white' },
    },
  }),
}));
jest.mock('@auth/ConnectionContext', () => ({
  useConnections: () => ({
    computers: mockComputers,
    hasComputerConnection: mockComputers.length > 0,
    connectionError: null,
    disconnectAll: jest.fn(),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ clear: jest.fn() }),
}));
jest.mock('@lib/localUserData', () => ({
  purgeUserScopedStorage: jest.fn(async () => undefined),
}));
jest.mock('@lib/confirm', () => ({ confirmAction: jest.fn() }));

import { confirmAction } from '@lib/confirm';
import SettingsScreen from '../../src/app/(main)/settings';

describe('Local-only Settings', () => {
  beforeEach(() => {
    mockComputers = [];
    mockPush.mockClear();
    mockReplace.mockClear();
  });

  it('renders Local settings without removed Cloud sections', () => {
    const screen = render(<SettingsScreen />);

    for (const section of [
      'Connections',
      'Local devices',
      'Appearance',
      'Haptic feedback',
      'Refresh speed',
      'Privacy',
      'About',
    ]) {
      expect(screen.getByText(section)).toBeTruthy();
    }
    for (const removedSection of [
      'Connection mode',
      'Devin Cloud',
      'Integrations & MCP',
      'Default session tags',
      'Account',
      'Usage & limits',
      'Products',
      'Resources',
      'Polling',
    ]) {
      expect(screen.queryByText(removedSection)).toBeNull();
    }
    fireEvent.press(screen.getByLabelText('Fast refresh speed'));
    expect(
      screen.getByText(
        'Session lists check for paired computers every 15s. Open sessions update every 1s.',
      ),
    ).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Wipe all local data'));
    expect(confirmAction).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'This removes paired-computer keys and cached session data from this iPhone. Your local sessions are not affected.',
      }),
      expect.any(Function),
    );
  });

  it.each([false, true])('opens the Bot mailbox with computer paired: %s', (paired) => {
    if (paired) mockComputers = [{
      bridgeId: 'bridge-a', computerName: 'Test Mac', pairedAt: 0,
      permissions: ['session:create'], transportKind: 'tailscale_vpn',
    }];
    const screen = render(<SettingsScreen />);

    expect(screen.getByRole('header', { name: 'Bot mailbox' })).toBeTruthy();
    expect(Boolean(screen.queryByRole('button', { name: 'Manage Bot mailbox · Test Mac' }))).toBe(paired);
    fireEvent.press(screen.getByRole('button', { name: 'Saved shortcuts and workspace status' }));
    expect(mockPush).toHaveBeenCalledWith('/(main)/bots');

    fireEvent.press(screen.getByRole('button', { name: 'Local devices' }));
    expect(mockPush).toHaveBeenLastCalledWith(paired ? '/(main)/computer' : '/(onboarding)/computer');

    fireEvent.press(screen.getByRole('button', { name: 'Go back' }));
    expect(mockReplace).toHaveBeenCalledWith(paired ? '/(main)' : '/(onboarding)');
  });
});
