import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { EffectCallback, ReactNode } from 'react';

import { readBotMailbox, readBotWorkspaceStatus, requestBotWorkspaceStatus } from '@auth/computerBridge';
import BotsScreen from '../../src/app/(main)/bots';

const mockPush = jest.fn();
const mockConnections = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
  useFocusEffect: (callback: EffectCallback) => jest.requireActual('react').useEffect(callback, [callback]),
}));
jest.mock('@components/sessions/CloudSessionChrome', () => ({
  CloudSessionHeader: () => null,
  CloudSessionButton: ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) => {
    const { Pressable, Text } = jest.requireActual('react-native');
    return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}><Text>{label}</Text></Pressable>;
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@auth/ConnectionContext', () => ({ useConnections: () => mockConnections() }));
jest.mock('@auth/computerBridge', () => ({
  readBotMailbox: jest.fn(),
  requestBotWorkspaceStatus: jest.fn(),
  readBotWorkspaceStatus: jest.fn(),
  ComputerBridgeError: class extends Error {},
}));

const grantId = 'b8d37271-4433-476b-bc56-753662215daa';
const nonce = 'd42039b3-aca6-4c30-885e-8bb10124ddac';
const workspaceId = `workspace_${'A'.repeat(43)}`;
const mac = { bridgeId: 'main-mac', computerName: 'Test Mac' };
const screenForBots = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <BotsScreen />
  </QueryClientProvider>,
);

beforeEach(() => jest.clearAllMocks());

it('offers pairing as the next step before prerequisites exist', () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const screen = screenForBots();
  expect(screen.getByText(/First, pair this iPhone/)).toBeTruthy();
  fireEvent.press(screen.getByRole('button', { name: 'Pair a computer' }));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(onboarding)/computer', params: { returnTo: 'bots' },
  });
  expect(readBotMailbox).not.toHaveBeenCalled();
});

it('discovers Frankie without mappings and displays the result from the selected Connector nonce', async () => {
  jest.useFakeTimers();
  mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
  jest.mocked(readBotMailbox).mockResolvedValue({
    kind: 'modern',
    mailbox: {
      configured: true, phoneManagement: false, tag: 'otterin-test',
      pending: [], workspaces: [{ id: workspaceId, name: 'swe-2-demo' }],
      grants: [{
        grantId, botId: 'bot-123', userId: 'creator', cloudSessionId: 'devin-bot',
        workspaceId, name: 'Frankie', workspaceName: 'swe-2-demo', start: false, status: true, expiresAt: Date.now() + 60_000,
      }],
    },
  });
  jest.mocked(requestBotWorkspaceStatus).mockResolvedValue({ status: 'waiting', nonce });
  jest.mocked(readBotWorkspaceStatus).mockResolvedValue({ status: 'active', checkedAt: Date.now() });
  try {
    const screen = screenForBots();
    fireEvent.press(await screen.findByRole('button', { name: 'Frankie' }));
    expect(screen.getByText('swe-2-demo · Read status')).toBeTruthy();
    expect(screen.queryByText(/bot-123/)).toBeNull();
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Check workspace status' })));
    expect(requestBotWorkspaceStatus).toHaveBeenCalledWith(mac.bridgeId, grantId);
    expect(screen.queryByText(/^Last verified/)).toBeNull();
    await act(async () => jest.advanceTimersByTime(3000));
    await waitFor(() => expect(readBotWorkspaceStatus).toHaveBeenCalledWith(mac.bridgeId, nonce));
    expect(screen.getByText(/^Last verified: Active/)).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});
