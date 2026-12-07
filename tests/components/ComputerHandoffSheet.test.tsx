import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { AppState, Modal, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { listCloudSessions, sendCloudHandoff } from '@api/cloudSessions';
import { useCloudAccess } from '@auth/cloudAccess';
import { ComputerHandoffSheet } from '@components/sessions/ComputerHandoffSheet';
import { buildCloudHandoff } from '@lib/cloudHandoff';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@theme/index', () => ({
  useTheme: () => ({ tokens: { textLow: { hex: 'low' } } }),
}));
jest.mock('@api/cloudSessions', () => ({
  ...jest.requireActual('@api/cloudSessions'),
  listCloudSessions: jest.fn(),
  sendCloudHandoff: jest.fn(),
}));

const session = {
  session_id: 'frankie-session',
  url: '',
  status: 'running',
  user_id: 'service-user-test',
  title: 'Frankie task',
};

function setup() {
  const onClose = jest.fn();
  const screen = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })}
    >
      <ComputerHandoffSheet workspaceName="otterin" onClose={onClose} />
    </QueryClientProvider>,
  );
  fireEvent.changeText(screen.getByLabelText('Repository'), '  mark/otterin ');
  fireEvent.changeText(screen.getByLabelText('Branch'), '  feature/handoff ');
  fireEvent.changeText(screen.getByLabelText('Handoff summary'), 'Continue tests.');
  return { screen, onClose };
}

describe('Local handoff preview', () => {
  let onAppStateChange: ((state: AppStateStatus) => void) | undefined;

  beforeEach(() => {
    jest.resetAllMocks();
    useCloudAccess.setState({ botMappings: [{ label: 'Frankie', id: 'service-user-test' }] });
    onAppStateChange = undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, callback) => {
      onAppStateChange = callback;
      return { remove: jest.fn() };
    });
    jest.mocked(sendCloudHandoff).mockResolvedValue(session);
    jest.mocked(listCloudSessions).mockResolvedValue({ items: [session], has_next_page: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    useCloudAccess.setState({ botMappings: [] });
  });

  it.each(['feature/release+build', 'team/café', 'feature/-release'])(
    'preserves the valid Git branch %s in the preview',
    (branch) => {
      expect(
        buildCloudHandoff({
          branch,
          repository: 'mark/otterin',
          workspaceName: 'otterin',
          summary: 'Continue.',
        }),
      ).toContain(`Branch: ${branch}\n`);
    },
  );

  it.each([
    'HEAD',
    '-branch',
    'foo..bar',
    'foo@{bar',
    'foo/.bar',
    'foo/bar.lock/baz',
    'foo//bar',
    'foo/bar.',
    'foo bar',
    'foo\\bar',
    'foo[bar',
    'foo\nbar',
  ])('rejects the invalid Git branch %j', (branch) => {
    expect(
      buildCloudHandoff({
        branch,
        repository: 'mark/otterin',
        workspaceName: 'otterin',
        summary: 'Continue.',
      }),
    ).toBeUndefined();
  });

  it('covers the handoff modal while the app is inactive', () => {
    const { screen } = setup();
    const modal = within(screen.UNSAFE_getByType(Modal));
    act(() => onAppStateChange?.('inactive'));
    expect(modal.getByLabelText('App content hidden')).toBeTruthy();
    act(() => onAppStateChange?.('active'));
    expect(modal.queryByLabelText('App content hidden')).toBeNull();
  });

  it('measures safe-area insets inside the modal', () => {
    const { screen } = setup();
    const modal = within(screen.UNSAFE_getByType(Modal));
    const safeArea = within(modal.UNSAFE_getByType(SafeAreaProvider));
    expect(safeArea.getByRole('header', { name: 'Hand off to Cloud' })).toBeTruthy();
  });

  it('waits for confirmation and sends only the preview to a new Cloud session', async () => {
    const { screen, onClose } = setup();
    const preview =
      'Continue this task from Otterin.\nLocal workspace: otterin\nRepository: mark/otterin\nBranch: feature/handoff\n\nContinue tests.';
    expect(screen.getByText(preview)).toBeTruthy();
    expect(listCloudSessions).not.toHaveBeenCalled();
    expect(sendCloudHandoff).not.toHaveBeenCalled();

    fireEvent.press(screen.getByRole('button', { name: 'Confirm handoff' }));
    expect(sendCloudHandoff).toHaveBeenCalledWith(preview, undefined, expect.any(AbortSignal));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/cloud/[id]',
      params: { id: session.session_id },
    });
  });

  it('requires a selected Bot session before a confirmed transfer', async () => {
    const { screen } = setup();
    fireEvent.press(screen.getByText('Existing Bot session'));
    await screen.findByText('Frankie task');
    expect(screen.getByText(`Frankie · ${session.session_id}`)).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Confirm handoff' }));
    expect(sendCloudHandoff).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('Frankie task'));
    fireEvent.press(screen.getByRole('button', { name: 'Confirm handoff' }));
    await waitFor(() =>
      expect(sendCloudHandoff).toHaveBeenCalledWith(
        expect.stringContaining('Continue tests.'),
        session.session_id,
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  });

  it('excludes ended or expired sessions but keeps sessions suspended for inactivity', async () => {
    jest.mocked(listCloudSessions).mockResolvedValue({
      items: [
        { ...session, session_id: 'ended', status: 'exit', title: 'Ended task' },
        { ...session, session_id: 'expired', status: 'expired', title: 'Expired task' },
        {
          ...session,
          session_id: 'contract',
          status: 'suspended',
          status_detail: 'contract_expired',
          title: 'Expired contract task',
        },
        { ...session, status: 'suspended', status_detail: 'inactivity' },
        {
          ...session,
          session_id: 'unmapped',
          user_id: 'unmapped',
          service_user_id: 'service-user-unmapped',
          title: 'Unmapped task',
        },
      ],
      has_next_page: false,
    });
    const { screen } = setup();
    fireEvent.press(screen.getByText('Existing Bot session'));
    await screen.findByText('Frankie task');
    expect(screen.queryByText('Ended task')).toBeNull();
    expect(screen.queryByText('Expired task')).toBeNull();
    expect(screen.queryByText('Expired contract task')).toBeNull();
    expect(screen.queryByText('Unmapped task')).toBeNull();
  });
});
