import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { EffectCallback, ReactNode } from 'react';
import { Clipboard, Linking } from 'react-native';

import { ComputerBridgeError, readBotMailbox, readBotWorkspaceStatus, requestBotMailbox, requestBotWorkspaceStatus } from '@auth/computerBridge';
import type { BotMailboxRead } from '@auth/computerBridge';
import { DEVIN_BOT_LINKS_KEY } from '@lib/localUserData';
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
  requestBotMailbox: jest.fn(),
  ComputerBridgeError: jest.requireActual('@auth/computerBridge').ComputerBridgeError,
}));

const grantId = 'b8d37271-4433-476b-bc56-753662215daa';
const nonce = 'd42039b3-aca6-4c30-885e-8bb10124ddac';
const workspaceId = `workspace_${'A'.repeat(43)}`;
const mac = { bridgeId: 'main-mac', computerName: 'Test Mac' };
const approvedMailbox = (): Extract<BotMailboxRead, { kind: 'modern' }> => ({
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
const screenForBots = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <BotsScreen />
  </QueryClientProvider>,
);

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.clearAllMocks();
});

const botUrl = 'https://app.devin.ai/org/test-team/bots/123';

it('directs users back to Bot mailbox when saved shortcuts cannot load', async () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('Storage unavailable'));
  const screen = screenForBots();

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not load saved Bot links. Reopen Bot mailbox to try again.',
  );
});

it('shows an existing saved shortcut without pairing or requesting workspace access', async () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const saved = JSON.stringify({ 'bot-123': { url: botUrl, name: 'Frankie' } });
  await AsyncStorage.setItem(DEVIN_BOT_LINKS_KEY, saved);
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  try {
    const screen = screenForBots();

    fireEvent.press(await screen.findByRole('button', { name: 'Open Frankie in Devin' }));

    expect(open).toHaveBeenCalledWith(botUrl);
    expect(await AsyncStorage.getItem(DEVIN_BOT_LINKS_KEY)).toBe(saved);
    expect(screen.queryByRole('button', { name: 'Check workspace status' })).toBeNull();
    expect(readBotMailbox).not.toHaveBeenCalled();
    expect(requestBotWorkspaceStatus).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it('saves and reopens a user-provided Bot link for a returning unpaired iPhone without using Connector', async () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  try {
    const screen = screenForBots();
    fireEvent.press(await screen.findByRole('button', { name: 'Add a Devin Bot link' }));
    fireEvent.changeText(screen.getByLabelText('Devin Bot URL'), botUrl);
    fireEvent.changeText(screen.getByLabelText('Bot name (optional)'), 'My Bot');
    fireEvent.press(screen.getByRole('button', { name: 'Save link' }));
    expect(await screen.findByRole('button', { name: 'Open My Bot in Devin' })).toBeTruthy();
    screen.unmount();

    const returning = screenForBots();
    fireEvent.press(await returning.findByRole('button', { name: 'Open My Bot in Devin' }));
    expect(open).toHaveBeenCalledWith(botUrl);
    expect(readBotMailbox).not.toHaveBeenCalled();
    expect(requestBotMailbox).not.toHaveBeenCalled();
    expect(requestBotWorkspaceStatus).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it('keeps a shortcut saved by a newer Bots screen when saving from an older screen', async () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const older = screenForBots();
  const add = { name: 'Add a Devin Bot link' };
  await older.findByRole('button', add);

  await AsyncStorage.setItem(DEVIN_BOT_LINKS_KEY, JSON.stringify({
    'bot-123': { url: botUrl, name: 'First Bot' },
  }));

  fireEvent.press(older.getByRole('button', add));
  fireEvent.changeText(older.getByLabelText('Devin Bot URL'), 'https://app.devin.ai/org/test-team/bots/456');
  fireEvent.changeText(older.getByLabelText('Bot name (optional)'), 'Second Bot');
  fireEvent.press(older.getByRole('button', { name: 'Save link' }));
  await older.findByRole('button', { name: 'Open Second Bot in Devin' });
  expect(older.getByRole('button', { name: 'Open First Bot in Devin' })).toBeTruthy();
  expect(await AsyncStorage.getItem(DEVIN_BOT_LINKS_KEY)).toBe(JSON.stringify({
    'bot-123': { url: botUrl, name: 'First Bot' },
    'bot-456': { url: 'https://app.devin.ai/org/test-team/bots/456', name: 'Second Bot' },
  }));
});

it.each([botUrl, 'https://app.devin.ai/bots/123'])('saves %s by the grant Bot ID and opens while the Mac is offline', async (url) => {
  mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
  const approved = approvedMailbox();
  jest.mocked(readBotMailbox).mockResolvedValue(approved);
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  try {
    const screen = screenForBots();
    fireEvent.press(await screen.findByRole('button', { name: 'Frankie' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Save Frankie link' }));
    const input = screen.getByLabelText('Devin Bot URL');
    const save = () => fireEvent.press(screen.getByRole('button', { name: 'Save link' }));
    fireEvent.changeText(input, url.replace(/123$/, 'other'));
    save();
    expect(screen.getByText(/belongs to a different Bot/)).toBeTruthy();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    fireEvent.changeText(input, url);
    save();
    expect(await screen.findByRole('button', { name: 'Open Frankie in Devin' })).toBeTruthy();
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(DEVIN_BOT_LINKS_KEY, JSON.stringify({
      'bot-123': { url, name: 'Frankie' },
    }));
    expect(screen.getByText(/^Approved/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check workspace status' })).toBeEnabled();
    screen.unmount();

    jest.mocked(readBotMailbox).mockRejectedValue(new ComputerBridgeError('Offline', 'unavailable'));
    const offline = screenForBots();
    expect(await offline.findByText(/Could not reach Connector/)).toBeTruthy();
    const reads = jest.mocked(readBotMailbox).mock.calls.length;
    fireEvent.press(await offline.findByRole('button', { name: 'Open Frankie in Devin' }));
    expect(open).toHaveBeenCalledWith(url);
    expect(readBotMailbox).toHaveBeenCalledTimes(reads);
    expect(requestBotMailbox).not.toHaveBeenCalled();
    expect(requestBotWorkspaceStatus).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it.each([
  'https://app.devin.ai.evil.test/org/test-team/bots/123',
  'http://app.devin.ai/org/test-team/bots/123',
  'https://app.devin.ai/org/test-team/sessions/123',
  `${botUrl}?token=secret`,
])('rejects an invalid Bot link: %s', async (url) => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const screen = screenForBots();
  fireEvent.press(await screen.findByRole('button', { name: 'Add a Devin Bot link' }));
  fireEvent.changeText(screen.getByLabelText('Devin Bot URL'), url);
  fireEvent.press(screen.getByRole('button', { name: 'Save link' }));
  expect(screen.getByText(/^Invalid Bot link/)).toBeTruthy();
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
});

it('offers pairing as the next step before prerequisites exist', async () => {
  mockConnections.mockReturnValue({ computers: [], isLoading: false });
  const screen = screenForBots();
  expect(screen.getByText(/To check workspace status, first pair this iPhone/)).toBeTruthy();
  await screen.findByRole('button', { name: 'Add a Devin Bot link' });
  fireEvent.press(screen.getByRole('button', { name: 'Pair a computer' }));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(onboarding)/computer', params: { returnTo: 'bots' },
  });
  expect(readBotMailbox).not.toHaveBeenCalled();
});

it.each(['no read-status scope', 'expired'] as const)('does not request status with a grant that has %s', async (restriction) => {
  mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
  const approved = approvedMailbox();
  const grant = approved.mailbox.grants[0]!;
  if (restriction === 'expired') grant.expiresAt = Date.now() - 1;
  else grant.status = false;
  jest.mocked(readBotMailbox).mockResolvedValue(approved);
  const screen = screenForBots();

  fireEvent.press(await screen.findByRole('button', { name: 'Frankie' }));
  const check = screen.queryByRole('button', { name: 'Check workspace status' });
  if (restriction === 'expired') {
    expect(check).toBeDisabled();
    if (check) fireEvent.press(check);
  } else {
    expect(check).toBeNull();
  }
  expect(requestBotWorkspaceStatus).not.toHaveBeenCalled();
});

it('discovers Frankie without mappings and displays the result from the selected Connector nonce', async () => {
  jest.useFakeTimers();
  mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
  jest.mocked(readBotMailbox).mockResolvedValue(approvedMailbox());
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

it.each([
  ['expired', /renew access on Connector/],
  ['revoked', /Review access on Connector/],
  ['denied', /Check its permissions on the computer/],
] as const)('keeps a grant inactive after a %s status failure', async (reason, recovery) => {
  jest.useFakeTimers();
  try {
    mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
    const approved = approvedMailbox();
    jest.mocked(readBotMailbox).mockResolvedValue(approved);
    jest.mocked(requestBotWorkspaceStatus)
      .mockResolvedValueOnce({ status: 'active', checkedAt: Date.now() })
      .mockResolvedValueOnce({ status: 'waiting', nonce });
    jest.mocked(readBotWorkspaceStatus).mockResolvedValueOnce({ status: 'failed', reason });
    const screen = screenForBots();
    fireEvent.press(await screen.findByRole('button', { name: 'Frankie' }));
    const check = () => screen.getByRole('button', { name: 'Check workspace status' });
    await act(async () => fireEvent.press(check()));
    expect(screen.getByText(/^Approved/)).toBeTruthy();
    expect(screen.getByText(/^Last verified: Active/)).toBeTruthy();

    let finishRead!: (result: BotMailboxRead) => void;
    jest.mocked(readBotMailbox).mockClear().mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    await act(async () => fireEvent.press(check()));
    await act(async () => jest.advanceTimersByTime(3000));
    expect(readBotMailbox).toHaveBeenCalledTimes(1);
    expect(readBotMailbox).toHaveBeenCalledWith(mac.bridgeId);
    expect(screen.queryByText(/^Approved/)).toBeNull();
    expect(screen.getByText(/^Inactive/)).toHaveTextContent(recovery);
    expect(check()).toBeDisabled();

    await act(async () => finishRead({ ...approved, mailbox: { ...approved.mailbox, grants: [] } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Test Mac' })).toBeEnabled());
    expect(screen.getByText(/^Inactive/)).toHaveTextContent(recovery);
    expect(screen.getByText(/^Last verified: Active/)).toBeTruthy();
    expect(check()).toBeDisabled();
  } finally {
    jest.useRealTimers();
  }
});

it('keeps a permission-denied request inactive until a new read confirms access', async () => {
  mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
  const approved = approvedMailbox();
  const denied = new ComputerBridgeError('Start sessions denied', 'permission_denied');
  jest.mocked(readBotMailbox).mockResolvedValue(approved);
  jest.mocked(requestBotWorkspaceStatus).mockRejectedValueOnce(denied);
  const screen = screenForBots();
  fireEvent.press(await screen.findByRole('button', { name: 'Frankie' }));
  const check = () => screen.getByRole('button', { name: 'Check workspace status' });
  jest.mocked(readBotMailbox).mockRejectedValueOnce(denied);
  await act(async () => fireEvent.press(check()));
  expect(await screen.findByText(/^Inactive/)).toHaveTextContent(/Check its permissions/);
  expect(check()).toBeDisabled();
  expect(screen.queryByText(/^Approved/)).toBeNull();

  const refresh = () => screen.getByRole('button', { name: 'Refresh Test Mac' });
  await waitFor(() => expect(refresh()).toBeEnabled());
  fireEvent.press(refresh());
  expect(await screen.findByText(/^Approved/)).toBeTruthy();
  expect(check()).toBeEnabled();
});

it('copies the first-use message and follows check-in through approval without manual refresh', async () => {
  jest.useFakeTimers();
  const copied = jest.spyOn(Clipboard, 'setString').mockImplementation(() => {});
  try {
    mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
    const approved = approvedMailbox();
    const empty = { ...approved, mailbox: { ...approved.mailbox, grants: [] } };
    jest.mocked(readBotMailbox).mockResolvedValue(empty);
    const screen = screenForBots();
    fireEvent.press(await screen.findByRole('button', { name: 'Connect a bot' }));
    expect(copied).toHaveBeenCalledWith(expect.stringContaining(empty.mailbox.tag));
    expect(screen.getByText(/Paste it into your bot’s chat/)).toBeTruthy();
    expect(screen.queryByText(/Mailbox tag:/)).toBeNull();

    jest.mocked(readBotMailbox).mockResolvedValue({ ...empty, mailbox: {
      ...empty.mailbox, accessRequests: [{
        id: 'a'.repeat(64), name: 'Frankie', nameFromBot: true, expiresAt: Date.now() + 60_000,
      }],
    } });
    await act(async () => jest.advanceTimersByTime(10_000));
    expect(await screen.findByText('Frankie · Pending approval')).toBeTruthy();
    expect(screen.getByText(/Otterin Connector → Bot access/)).toBeTruthy();
    jest.mocked(readBotMailbox).mockResolvedValue(approved);
    await act(async () => jest.advanceTimersByTime(10_000));
    expect(await screen.findByRole('button', { name: 'Frankie' })).toBeTruthy();
    const reads = jest.mocked(readBotMailbox).mock.calls.length;
    await act(async () => jest.advanceTimersByTime(15_000));
    expect(readBotMailbox).toHaveBeenCalledTimes(reads);
    expect(requestBotWorkspaceStatus).not.toHaveBeenCalled();
  } finally {
    copied.mockRestore();
    jest.useRealTimers();
  }
});

it('keeps watching the last mailbox state after 429 and resumes after a full rate window', async () => {
  jest.useFakeTimers();
  try {
    mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
    const approved = approvedMailbox();
    const empty = { ...approved, mailbox: { ...approved.mailbox, grants: [] } };
    jest.mocked(readBotMailbox).mockResolvedValue(empty);
    const screen = screenForBots();
    await screen.findByRole('button', { name: 'Connect a bot' });
    const read = jest.mocked(readBotMailbox);
    read.mockClear().mockRejectedValueOnce(new ComputerBridgeError('Limited', 'rate_limited'));
    await act(async () => jest.advanceTimersByTime(5000));
    expect(read).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(5000));
    expect(await screen.findByText(/Connector is busy/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect a bot' })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValue(approvedMailbox());
    await act(async () => jest.advanceTimersByTime(59_000));
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Watching for a check-in/)).toBeTruthy();
    await act(async () => jest.advanceTimersByTime(1000));
    expect(await screen.findByRole('button', { name: 'Frankie' })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it('stops watching an empty mailbox at five minutes and offers a retry', async () => {
  jest.useFakeTimers();
  try {
    mockConnections.mockReturnValue({ computers: [mac], isLoading: false });
    const empty = approvedMailbox();
    empty.mailbox.grants = [];
    jest.mocked(readBotMailbox).mockResolvedValue(empty);
    const screen = screenForBots();
    await screen.findByRole('button', { name: 'Connect a bot' });
    await act(async () => jest.advanceTimersByTime(300_000));
    const retry = await screen.findByRole('button', { name: 'Check again' });
    const reads = jest.mocked(readBotMailbox).mock.calls.length;
    await act(async () => jest.advanceTimersByTime(10_000));
    expect(readBotMailbox).toHaveBeenCalledTimes(reads);
    jest.mocked(readBotMailbox).mockResolvedValue(approvedMailbox());
    fireEvent.press(retry);
    expect(await screen.findByRole('button', { name: 'Frankie' })).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});
