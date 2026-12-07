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
