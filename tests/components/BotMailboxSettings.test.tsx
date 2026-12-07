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
