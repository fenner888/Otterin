import { act, fireEvent, render } from '@testing-library/react-native';

import { requestBotMailbox } from '@auth/computerBridge';
import { BotMailboxSettings } from '@components/BotMailboxSettings';
import { confirmAction } from '@lib/confirm';

jest.mock('@auth/computerBridge', () => ({ requestBotMailbox: jest.fn() }));
jest.mock('@lib/confirm', () => ({ confirmAction: jest.fn() }));
jest.mock('@components/PrivacyShield', () => ({ PrivacyShield: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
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
