import { act, fireEvent, render, within } from '@testing-library/react-native';
import { AppState, Modal } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { ComputerBridgeError, readBotMailbox, requestBotMailbox, type BotMailboxRead } from '@auth/computerBridge';
import { BotMailboxSettings } from '@components/BotMailboxSettings';
import { confirmAction } from '@lib/confirm';

jest.mock('@auth/computerBridge', () => ({
  ComputerBridgeError: jest.requireActual('@auth/computerBridge').ComputerBridgeError,
  readBotMailbox: jest.fn(),
  requestBotMailbox: jest.fn(),
}));
jest.mock('@lib/confirm', () => ({ confirmAction: jest.fn() }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@components/PrivacyShield', () => ({ PrivacyShield: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));

beforeEach(() => {
  jest.spyOn(AppState, 'addEventListener').mockImplementation(() => ({ remove: jest.fn() }));
  jest.mocked(readBotMailbox).mockReset().mockImplementation(async (bridgeId) => ({
    kind: 'legacy',
    mailbox: await requestBotMailbox(bridgeId, { action: 'list' }),
  }));
});

afterEach(() => jest.restoreAllMocks());

it('measures the safe area inside the modal for a long paired computer name', async () => {
  const computerName = 'ip-172-16-4-2.us-west-2.compute.internal';
  const screen = render(
    <BotMailboxSettings computers={[{
      bridgeId: 'bridge-test', computerName, pairedAt: 0,
      permissions: ['session:create'], transportKind: 'tailscale_vpn',
    }]} />,
  );
  await act(async () => fireEvent.press(screen.getByText(`Manage Bot mailbox · ${computerName}`)));
  const modal = within(screen.UNSAFE_getByType(Modal));
  const provider = within(modal.UNSAFE_getByType(SafeAreaProvider));
  const safeArea = within(provider.UNSAFE_getByType(SafeAreaView));
  expect(safeArea.getByRole('header', { name: `Bot mailbox · ${computerName}` })).toBeTruthy();
});

const computer = (bridgeId: string, computerName: string) => ({
  bridgeId, computerName, pairedAt: 0, permissions: [], transportKind: 'tailscale_vpn' as const,
});
const mailboxRead = (configured: boolean): BotMailboxRead => ({
  kind: 'legacy',
  mailbox: { configured, phoneManagement: false, tag: 'mailbox', grants: [], workspaces: [], pending: [] },
});

it('does not show Off until an explicit disabled reply, then refreshes on foreground', async () => {
  jest.mocked(readBotMailbox).mockResolvedValueOnce(mailboxRead(false)).mockResolvedValueOnce(mailboxRead(true));
  const screen = render(<BotMailboxSettings computers={[computer('bridge-a', 'First Mac')]} />);
  fireEvent.press(screen.getByText('Manage Bot mailbox · First Mac'));
  expect(screen.getByText('Loading mailbox…')).toBeTruthy();
  expect(screen.queryByText(/^Off/)).toBeNull();
  expect(await screen.findByText(/^Off/)).toBeTruthy();
  const callback = jest.mocked(AppState.addEventListener).mock.calls.filter(([type]) => type === 'change').at(-1)?.[1];
  await act(async () => callback?.('active'));
  expect(screen.getByText('Enabled')).toBeTruthy();
  expect(readBotMailbox).toHaveBeenCalledTimes(2);
});

it.each([
  ['unavailable', /Could not reach Connector/],
  ['permission_denied', /Start sessions is not allowed/],
  ['authorization_failed', /unavailable or not permitted/],
  ['unsupported_method', 'Update Connector on the computer, then try again in Settings → Bot mailbox.'],
] as const)('reports %s without saying Off', async (code, label) => {
  jest.mocked(readBotMailbox).mockRejectedValueOnce(new ComputerBridgeError('failed', code));
  const screen = render(<BotMailboxSettings computers={[computer('bridge-a', 'First Mac')]} />);
  fireEvent.press(screen.getByText('Manage Bot mailbox · First Mac'));
  expect(await screen.findByRole('alert')).toHaveTextContent(label);
  expect(screen.queryByText(/^Off/)).toBeNull();
});

it('ignores a pending reply from a previously selected computer', async () => {
  let completeFirst: (result: BotMailboxRead) => void = () => {};
  jest.mocked(readBotMailbox)
    .mockImplementationOnce(() => new Promise((resolve) => { completeFirst = resolve; }))
    .mockResolvedValueOnce(mailboxRead(true));
  const screen = render(<BotMailboxSettings computers={[computer('bridge-a', 'First Mac'), computer('bridge-b', 'Second Mac')]} />);
  fireEvent.press(screen.getByText('Manage Bot mailbox · First Mac'));
  fireEvent.press(screen.getByText('Close Bot mailbox'));
  fireEvent.press(screen.getByText('Manage Bot mailbox · Second Mac'));
  expect(await screen.findByText('Enabled')).toBeTruthy();
  await act(async () => completeFirst(mailboxRead(false)));
  expect(screen.getByText('Enabled')).toBeTruthy();
  expect(screen.queryByText(/^Off/)).toBeNull();
});

it('distinguishes same-name requests, warns about replacement, and removes each card at its expiry', async () => {
  jest.useFakeTimers();
  try {
    const now = Date.now();
    const command = jest.mocked(requestBotMailbox);
    command.mockClear().mockResolvedValueOnce({
      configured: true, phoneManagement: true, tag: 'otterin-test', grants: [], pending: [],
      workspaces: [{ id: `workspace_${'a'.repeat(43)}`, name: 'Workspace' }],
      accessRequests: [
        {
          id: '1'.repeat(64), name: 'Frankie', nameFromBot: true, expiresAt: now + 1_000,
          sessionSuffix: 'first123', checkedInAt: now - 299_000, replacesGrant: true, creatorGroup: 0,
        },
        {
          id: '2'.repeat(64), name: 'Frankie', nameFromBot: true, expiresAt: now + 2_000,
          sessionSuffix: 'second12', checkedInAt: now - 298_000, creatorGroup: 0,
        },
        {
          id: '3'.repeat(64), name: 'Other Bot', nameFromBot: true, expiresAt: now + 2_000, creatorGroup: 1,
        },
      ],
    });
    const screen = render(<BotMailboxSettings computers={[{
      bridgeId: 'bridge-test', computerName: 'Test Mac', pairedAt: 0,
      permissions: ['session:create'], transportKind: 'tailscale_vpn',
    }]} />);
    fireEvent.press(screen.getByText('Manage Bot mailbox · Test Mac'));
    await act(async () => fireEvent.press(screen.getByText('Refresh grants and start requests')));
    expect(screen.getByText(/^Session …first123 · /)).toBeTruthy();
    expect(screen.getByText(/^Session …second12 · /)).toBeTruthy();
    expect(screen.getByText("Allowing replaces this Bot's current grant")).toBeTruthy();
    expect(screen.getByText('Two requests come from the same Bot; allow them one at a time')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow all' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Allow Other Bot' })).toBeEnabled();
    act(() => { jest.advanceTimersByTime(1_000); });
    expect(screen.queryByText(/^Session …first123 · /)).toBeNull();
    expect(screen.getByText(/^Session …second12 · /)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow all' })).toBeEnabled();
    command.mockRejectedValueOnce(new Error('Rejected'));
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Allow all' })));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not update the Bot access request. Refresh and try again.');
    act(() => { jest.advanceTimersByTime(1_000); });
    expect(screen.queryByText('Frankie wants access')).toBeNull();
    expect(command).toHaveBeenCalledTimes(2);
  } finally {
    jest.mocked(requestBotMailbox).mockReset();
    jest.useRealTimers();
  }
});
jest.mock('@theme/index', () => ({
  useTheme: () => ({ tokens: { textLow: { hex: 'low' } } }),
}));

it('shows the exact start prompt before signing a phone approval', async () => {
  const command = jest.mocked(requestBotMailbox);
  const pending = {
    id: 'a'.repeat(64),
    botId: 'bot-test',
    workspaceName: 'Test workspace',
    prompt: 'Inspect the workspace documentation.',
    expiresAt: Date.now() + 60_000,
  };
  const state = {
    configured: true,
    phoneManagement: false,
    tag: 'otterin-test',
    grants: [],
    workspaces: [],
    pending: [pending],
  };
  command.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, pending: [] });
  const screen = render(
    <BotMailboxSettings
      computers={[
        {
          bridgeId: 'bridge-test',
          computerName: 'Test Mac',
          pairedAt: 0,
          permissions: ['session:create'],
          transportKind: 'tailscale_vpn',
        },
      ]}
    />,
  );
  expect(command).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('Manage Bot mailbox · Test Mac'));
  await act(async () => fireEvent.press(screen.getByText('Refresh grants and start requests')));
  expect(screen.getByText(pending.prompt)).toBeTruthy();
  expect(screen.queryByText('Save grant')).toBeNull();
  fireEvent.press(screen.getByText('Approve local start'));
  expect(command).toHaveBeenCalledTimes(1);
  await act(async () => jest.mocked(confirmAction).mock.calls[0]![1]());
  expect(command).toHaveBeenLastCalledWith('bridge-test', {
    action: 'decide',
    requestId: pending.id,
    approve: true,
  });
  expect(screen.getByText('No starts awaiting approval.')).toBeTruthy();
});

it('validates grant fields inline and only submits a valid grant', async () => {
  const command = jest.mocked(requestBotMailbox);
  command.mockClear();
  const workspace = { id: `workspace_${'a'.repeat(43)}`, name: 'Test workspace' };
  command.mockResolvedValue({
    configured: true,
    phoneManagement: true,
    tag: 'otterin-test',
    grants: [],
    workspaces: [workspace],
    pending: [],
  });
  const screen = render(
    <BotMailboxSettings
      computers={[
        {
          bridgeId: 'bridge-test',
          computerName: 'Test Mac',
          pairedAt: 0,
          permissions: ['session:create'],
          transportKind: 'tailscale_vpn',
        },
      ]}
    />,
  );
  fireEvent.press(screen.getByText('Manage Bot mailbox · Test Mac'));
  await act(async () => fireEvent.press(screen.getByText('Refresh grants and start requests')));
  fireEvent.press(screen.getByText('Add manually'));
  const save = () => screen.getByRole('button', { name: 'Save grant' });

  fireEvent.changeText(screen.getByLabelText('Bot ID'), 'frankie');
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/^Bot ID must start with bot-/);
  fireEvent.press(save());
  expect(command).toHaveBeenCalledTimes(1);

  fireEvent.changeText(screen.getByLabelText('Bot ID'), 'bot-frankie');
  fireEvent.changeText(screen.getByLabelText('Devin creator user ID'), 'invalid creator');
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/^Devin creator user ID must contain/);
  fireEvent.changeText(screen.getByLabelText('Devin creator user ID'), 'service-user-test');
  fireEvent.changeText(screen.getByLabelText('Cloud session ID'), 'not-a-session-id');
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent(/^Cloud session ID must start with devin-/);
  fireEvent.changeText(screen.getByLabelText('Cloud session ID'), 'devin-test');
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Choose an available workspace.');
  fireEvent.press(screen.getByText(`Test workspace · ${workspace.id.slice(-8)}`));
  fireEvent.changeText(screen.getByLabelText('Expires in days'), '31');
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Enter an expiry from 1 to 30 days.');
  fireEvent.changeText(screen.getByLabelText('Expires in days'), '30');
  fireEvent.press(screen.getByText('Read workspace status'));
  expect(save()).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Choose at least one action.');
  fireEvent.press(screen.getByText('Request starts (approval required)'));

  expect(save()).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => fireEvent.press(save()));
  expect(command).toHaveBeenLastCalledWith('bridge-test', {
    action: 'grant',
    grant: {
      botId: 'bot-frankie',
      userId: 'service-user-test',
      cloudSessionId: 'devin-test',
      workspaceId: workspace.id,
      status: false,
      start: true,
      durationDays: 30,
    },
  });
});

it('shows Bot access requests and signs Allow all with the most recent workspace and least scope', async () => {
  const command = jest.mocked(requestBotMailbox);
  command.mockClear();
  const workspaces = [
    { id: `workspace_${'a'.repeat(43)}`, name: 'Recent workspace' },
    { id: `workspace_${'b'.repeat(43)}`, name: 'Older workspace' },
  ];
  const accessRequests = [
    { id: '1'.repeat(64), name: 'Frankie', nameFromBot: true, expiresAt: Date.now() + 60_000 },
    { id: '2'.repeat(64), name: 'Mailbox title', nameFromBot: false, expiresAt: Date.now() + 60_000 },
  ];
  const state = {
    configured: true, phoneManagement: true, tag: 'otterin-test', grants: [],
    pending: [], workspaces, accessRequests,
  };
  command.mockResolvedValueOnce({ ...state, phoneManagement: false })
    .mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, accessRequests: [] });
  const screen = render(
    <BotMailboxSettings computers={[{
      bridgeId: 'bridge-test', computerName: 'Test Mac', pairedAt: 0,
      permissions: ['session:create'], transportKind: 'tailscale_vpn',
    }]} />,
  );
  fireEvent.press(screen.getByText('Manage Bot mailbox · Test Mac'));
  const refresh = () => act(async () => fireEvent.press(screen.getByText('Refresh grants and start requests')));
  await refresh();
  expect(screen.getByText('Frankie wants access')).toBeTruthy();
  expect(screen.getByText('Name given by the Bot')).toBeTruthy();
  expect(screen.getByText('Mailbox title wants access')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow all' })).toBeNull();
  await refresh();
  expect(screen.getByRole('button', { name: 'Allow Frankie' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Dismiss Frankie' })).toBeEnabled();
  expect(screen.queryByText('Save grant')).toBeNull();
  fireEvent.press(screen.getByText('Add manually'));
  expect(screen.getByText('Save grant')).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByText('Allow all')));
  expect(command).toHaveBeenLastCalledWith('bridge-test', {
    action: 'allow_all_access',
    requestIds: accessRequests.map(({ id }) => id),
    scope: { workspaceId: workspaces[0]!.id, status: true, start: false, durationDays: 1 },
  });
});
