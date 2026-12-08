import React from 'react';
import { Linking, Pressable, Text } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

const mockReact = React;
const mockPressable = Pressable;
const mockText = Text;

const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockRefreshComputers = jest.fn(async () => {});
const mockGetComputerBridgeVersion = jest.fn<
  Promise<{ kind: 'supported'; version: string } | { kind: 'legacy' }>,
  []
>(async () => ({ kind: 'supported', version: '0.1.2' }));
let mockComputers: Array<{
  bridgeId: string;
  computerName: string;
  pairedAt: number;
  permissions: Array<'bridge:health' | 'session:metadata:read'>;
  transportKind: 'tailscale_vpn';
}> = [];
const mockPairComputer = jest.fn(
  async (_payload: string, options: { onStatus?: (status: string) => void }) => {
    options.onStatus?.('waiting_for_approval');
    return {
      bridgeId: 'bridge_1234567890',
      computerName: 'My Mac',
      pairedAt: 1_800_000_000_000,
      permissions: ['bridge:health', 'session:metadata:read'],
    };
  },
);
const mockGetPermission = jest.fn(async () => 'authorized');
const mockRequestPermission = jest.fn(async () => 'authorized');

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ replace: mockReplace, back: mockBack }),
  useSegments: () => ['(onboarding)'],
}));

jest.mock('react-native-safe-area-context', () => {
  const actual = jest.requireActual('react-native-safe-area-context');
  return {
    ...actual,
    useSafeAreaInsets: () => ({ top: 47, right: 0, bottom: 34, left: 0 }),
  };
});

jest.mock('../../src/auth/ConnectionContext', () => ({
  useConnections: () => ({ computers: mockComputers, refreshComputers: mockRefreshComputers }),
}));

jest.mock('../../src/auth/computerBridge', () => {
  const actual = jest.requireActual('../../src/auth/computerBridge');
  return {
    ...actual,
    getComputerBridgeVersion: () => mockGetComputerBridgeVersion(),
  };
});

jest.mock('../../src/auth/computerPairing', () => ({
  pairComputerFromQrPayload: (payload: string, options: { onStatus?: (status: string) => void }) =>
    mockPairComputer(payload, options),
}));

jest.mock('../../src/auth/deviceSigning', () => ({
  getQrScannerPermissionStatus: () => mockGetPermission(),
  isQrScannerAvailable: () => true,
  requestQrScannerPermission: () => mockRequestPermission(),
}));
jest.mock('../../src/api/bridge/presentation', () => ({
  useComputerGrants: () => undefined,
}));

jest.mock('../../src/components/connections/DevinXQrScanner', () => {
  return {
    OtterinQrScanner: ({ onCode }: { onCode: (payload: string) => void }) =>
      mockReact.createElement(
        mockPressable,
        { testID: 'qr-scanner', onPress: () => onCode('{"pairing":"offer"}') },
        mockReact.createElement(mockText, null, 'Camera preview'),
      ),
  };
});

jest.mock('../../src/theme/index', () => ({
  useTheme: () => ({
    tokens: {
      textMid: { hex: '#777777' },
      brandText: { hex: '#0088ff' },
      textLow: { hex: '#666666' },
      brand: { hex: '#0088ff' },
      finished: { hex: '#00aa66' },
      textAlwaysWhite: { hex: '#ffffff' },
    },
  }),
}));

import ComputerConnectionScreen from '../../src/app/(onboarding)/computer';
import {
  CONNECTOR_RELEASE_PAGE,
  CONNECTOR_UPDATE_NOTICE,
  MAC_CONNECTOR_UPDATE_STEPS,
  WINDOWS_CONNECTOR_STORE_PAGE,
  WINDOWS_CONNECTOR_UPDATE_STEPS,
} from '../../src/lib/connectorSetup';

describe('Computer connection onboarding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockComputers = [];
    mockGetComputerBridgeVersion.mockResolvedValue({ kind: 'supported', version: '0.1.2' });
    mockGetPermission.mockResolvedValue('authorized');
    mockRequestPermission.mockResolvedValue('authorized');
  });

  it('shows the real pairing instructions and starts the scanner after permission', async () => {
    const screen = render(<ComputerConnectionScreen />);

    expect(screen.getByText('Pair a computer')).toBeTruthy();
    expect(screen.getByText('Name this computer')).toBeTruthy();
    expect(screen.getByText('Open Tailscale setup guide')).toBeTruthy();
    expect(screen.getByText('Set up Otterin Connector')).toBeTruthy();
    expect(screen.getByText('Send assisted setup prompt')).toBeTruthy();
    expect(screen.getByText('Mac release')).toBeTruthy();
    expect(screen.getByText('Windows Store')).toBeTruthy();
    expect(screen.getByText(/Tailscale alone does not expose Devin sessions/)).toBeTruthy();
    expect(screen.queryByText('Pairing transport pending')).toBeNull();

    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner')).toBeTruthy());
    expect(
      screen.getByText('Point your camera at the code shown in Otterin Connector.'),
    ).toBeTruthy();
    expect(screen.getByText('Hold the code inside the frame.')).toBeTruthy();
    expect(screen.getByLabelText('Cancel QR scanning')).toBeTruthy();
    expect(mockGetPermission).toHaveBeenCalledTimes(1);
  });

  it('offers one Tailscale path without a same-Wi-Fi fallback', () => {
    const screen = render(<ComputerConnectionScreen />);

    expect(screen.getByText(/Tailscale supplies the private network/)).toBeTruthy();
    expect(screen.getByText(/Connector supplies the local Devin service/)).toBeTruthy();
    expect(screen.queryByText('Same Wi-Fi')).toBeNull();
    expect(screen.getByLabelText('Scan Otterin Connector pairing code')).toBeTruthy();
  });

  it('shows local pairing without a Cloud alternative', () => {
    const screen = render(<ComputerConnectionScreen />);

    expect(screen.getByText('Pair a computer')).toBeTruthy();
    expect(screen.queryByText(/Devin Cloud|Connect Devin Cloud/)).toBeNull();
  });

  it('shows an official update action for a legacy Connector', async () => {
    mockComputers = [
      {
        bridgeId: 'bridge_1234567890',
        computerName: 'My Mac',
        pairedAt: 1_800_000_000_000,
        permissions: ['bridge:health', 'session:metadata:read'],
        transportKind: 'tailscale_vpn',
      },
    ];
    mockGetComputerBridgeVersion.mockResolvedValueOnce({ kind: 'legacy' });

    const screen = render(<ComputerConnectionScreen />);

    await waitFor(() => expect(screen.getByText('Connector update required')).toBeTruthy());
    expect(screen.getByLabelText('Open official Otterin Connector update for Mac')).toBeTruthy();
    expect(screen.getByLabelText('Open Otterin Connector update in Microsoft Store')).toBeTruthy();
    expect(screen.getByText(/0.1.2 or later/)).toBeTruthy();
  });

  it('keeps the local-device name reachable above the keyboard and supports dismissal', () => {
    const screen = render(<ComputerConnectionScreen />);

    expect(screen.getByTestId('computer-connection-keyboard-viewport')).toBeTruthy();
    expect(screen.getByTestId('computer-connection-scroll').props.keyboardDismissMode).toBe(
      'interactive',
    );
    expect(screen.getByTestId('computer-connection-scroll').props.keyboardShouldPersistTaps).toBe(
      'handled',
    );
    expect(screen.getByLabelText('Paired local-device name').props.returnKeyType).toBe('done');
  });

  it.each(['compatible', 'unavailable'] as const)(
    'keeps manual update help and official links visible when Connector is %s',
    async (status) => {
      mockComputers = [
        {
          bridgeId: 'bridge_1234567890',
          computerName: 'My Mac',
          pairedAt: 1_800_000_000_000,
          permissions: ['bridge:health', 'session:metadata:read'],
          transportKind: 'tailscale_vpn',
        },
      ];
      if (status === 'unavailable') {
        mockGetComputerBridgeVersion.mockRejectedValueOnce(new Error('offline'));
      } else {
        mockGetComputerBridgeVersion.mockResolvedValueOnce({ kind: 'supported', version: '0.1.9' });
      }
      const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
      try {
        const screen = render(<ComputerConnectionScreen />);
        await waitFor(() => expect(mockGetComputerBridgeVersion).toHaveBeenCalled());
        expect(screen.getByText('Updating Otterin Connector')).toBeTruthy();
        expect(screen.queryByText('Connector update required')).toBeNull();
        expect(screen.getByText(CONNECTOR_UPDATE_NOTICE)).toBeTruthy();
        expect(screen.getByText(MAC_CONNECTOR_UPDATE_STEPS)).toBeTruthy();
        expect(screen.getByText(WINDOWS_CONNECTOR_UPDATE_STEPS)).toBeTruthy();
        fireEvent.press(screen.getByLabelText('Open official Otterin Connector update for Mac'));
        expect(openURL).toHaveBeenLastCalledWith(CONNECTOR_RELEASE_PAGE);
        fireEvent.press(screen.getByLabelText('Open Otterin Connector update in Microsoft Store'));
        expect(openURL).toHaveBeenLastCalledWith(WINDOWS_CONNECTOR_STORE_PAGE);
      } finally {
        openURL.mockRestore();
      }
    },
  );

  it('requests first-use permission and sends a scanned payload directly to pairing', async () => {
    mockGetPermission.mockResolvedValueOnce('notDetermined');
    const screen = render(<ComputerConnectionScreen />);

    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner')).toBeTruthy());
    expect(mockRequestPermission).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('qr-scanner'));
    await waitFor(() => expect(mockPairComputer).toHaveBeenCalledTimes(1));
    expect(mockPairComputer).toHaveBeenCalledWith(
      '{"pairing":"offer"}',
      expect.objectContaining({ computerName: 'My computer', signal: expect.any(Object) }),
    );
    await waitFor(() => expect(mockRefreshComputers).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith('/(main)');
  });

  it('does not mount the camera when permission is denied', async () => {
    mockGetPermission.mockResolvedValueOnce('denied');
    const screen = render(<ComputerConnectionScreen />);

    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() =>
      expect(
        screen.getByText('Camera access is required to scan the Otterin Connector pairing code.'),
      ).toBeTruthy(),
    );
    expect(screen.queryByTestId('qr-scanner')).toBeNull();
    expect(screen.getByText('Open Settings')).toBeTruthy();
    expect(mockPairComputer).not.toHaveBeenCalled();
  });

  it('shows a useful private-network recovery message when the connector is unreachable', async () => {
    mockPairComputer.mockRejectedValueOnce({ code: 'ERR_PINNED_HTTPS_NETWORK' });
    const screen = render(<ComputerConnectionScreen />);

    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner')).toBeTruthy());
    fireEvent.press(screen.getByTestId('qr-scanner'));

    await waitFor(() =>
      expect(
        screen.getByText(/Confirm Tailscale is connected on this iPhone and local device/),
      ).toBeTruthy(),
    );
  });

  it.each([
    ['pairing_version_incompatible', /different connection version/],
    ['pairing_code_expired', /pairing code expired/],
    ['pairing_code_invalid', /not a supported Otterin pairing code/],
  ])('shows specific recovery guidance for %s and permits another scan', async (code, message) => {
    mockPairComputer.mockRejectedValueOnce({ code });
    const screen = render(<ComputerConnectionScreen />);
    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner')).toBeTruthy());
    fireEvent.press(screen.getByTestId('qr-scanner'));
    await waitFor(() => expect(screen.getByText(message)).toBeTruthy());
    expect(mockRefreshComputers).not.toHaveBeenCalled();
    fireEvent.press(screen.getByLabelText('Scan Otterin Connector pairing code'));
    await waitFor(() => expect(screen.getByTestId('qr-scanner')).toBeTruthy());
  });
});
