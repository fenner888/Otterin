import type { ReactNode } from 'react';
import { Image, View } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
}));
jest.mock('@theme/index', () => ({
  useTheme: () => ({ name: 'dark' }),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@auth/keychain', () => ({ deleteSecret: jest.fn() }));

import ICON_WELCOME from '../../assets/brand/icon-welcome.png';
import WelcomeScreen from '../../src/app/(onboarding)/index';
import { useCloudAccess } from '@auth/cloudAccess';
import { deleteSecret } from '@auth/keychain';

describe('Welcome screen', () => {
  it('renders the app icon hidden from accessibility alongside the wordmark', () => {
    const screen = render(<WelcomeScreen />);
    const logo = screen
      .UNSAFE_getAllByType(Image)
      .find(({ props }) => props.testID === 'welcome-app-icon');
    const branding = screen
      .UNSAFE_getAllByType(View)
      .find(({ props }) => props.testID === 'welcome-branding');

    expect(logo?.props.source).toEqual(ICON_WELCOME);
    expect(logo?.props.accessible).toBe(false);
    expect(branding?.props.accessibilityElementsHidden).toBe(true);
    expect(screen.queryByLabelText('Cloud access')).toBeNull();
    expect(screen.queryByText('Bots')).toBeNull();
  });

  it('opens Settings from the welcome screen before pairing', () => {
    const screen = render(<WelcomeScreen />);

    fireEvent.press(screen.getByRole('button', { name: 'Settings' }));

    expect(mockPush).toHaveBeenCalledWith('/(main)/settings');
  });

  it('lets an opted-in user retry Cloud sign-out without pairing a computer', async () => {
    useCloudAccess.setState({ enabled: true, ready: true });
    jest.mocked(deleteSecret).mockRejectedValueOnce(new Error('Keychain unavailable'));
    const screen = render(<WelcomeScreen />);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cloud access'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/Cloud credentials could not be removed/);
    await act(async () => {
      fireEvent.press(screen.getByText('Retry removing credentials'));
    });
    expect(screen.queryByText('Retry removing credentials')).toBeNull();
    expect(screen.queryByLabelText('Cloud access')).toBeNull();
    expect(deleteSecret).toHaveBeenLastCalledWith('otterin.cloud.pat.v1');
    expect(deleteSecret).toHaveBeenCalledTimes(2);
  });
});
