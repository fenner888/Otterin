import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { AppState, Modal, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  listCloudRepositories,
  listCloudSessions,
  sendCloudHandoff,
  type CloudRepository,
} from '@api/cloudSessions';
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
  listCloudRepositories: jest.fn(),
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

const otterinRepo: CloudRepository = {
  provider_repository_id: 'repo-otterin',
  git_connection_id: 'conn-gh',
  git_connection_host: 'github.com',
  repo_name: 'Otterin',
  repo_path: 'mark/otterin',
  repo_full_name: 'mark/otterin',
};

const pushRepo: CloudRepository = {
  provider_repository_id: 'repo-push',
  git_connection_id: 'conn-gh',
  git_connection_host: 'github.com',
  repo_name: 'Push',
  repo_path: 'mark/push',
  repo_full_name: 'mark/push',
};

function renderSheet(workspaceName = 'otterin') {
  const onClose = jest.fn();
  const screen = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })}
    >
      <ComputerHandoffSheet workspaceName={workspaceName} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { screen, onClose };
}

async function setup() {
  const { screen, onClose } = renderSheet('otterin');
  await screen.findByText('mark/otterin');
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
    jest.mocked(listCloudRepositories).mockResolvedValue({
      items: [otterinRepo, pushRepo],
      has_next_page: false,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    act(() => {
      useCloudAccess.setState({ botMappings: [] });
    });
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
    'mark/otterin',
    'gitlab.example.com/group/subgroup/otterin',
    `gitlab.example.com/${'subgroup/'.repeat(20)}otterin`,
  ])('accepts valid repository path %s', (repository) => {
      expect(
        buildCloudHandoff({
          branch: 'main',
          repository,
          workspaceName: 'otterin',
          summary: 'Continue.',
        }),
      ).toContain(`Repository: ${repository}\n`);
    },
  );

  it.each(['otterin', 'mark/../otterin', 'mark/otterin\nextra', 'mark/otterin extra'])(
    'rejects invalid repository %j',
    (repository) => {
      expect(
        buildCloudHandoff({
          branch: 'main',
          repository,
          workspaceName: 'otterin',
          summary: 'Continue.',
        }),
      ).toBeUndefined();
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

  it('covers the handoff modal while the app is inactive', async () => {
    const { screen } = await setup();
    const modal = within(screen.UNSAFE_getByType(Modal));
    act(() => onAppStateChange?.('inactive'));
    expect(modal.getByLabelText('App content hidden')).toBeTruthy();
    act(() => onAppStateChange?.('active'));
    expect(modal.queryByLabelText('App content hidden')).toBeNull();
  });

  it('measures safe-area insets inside the modal', async () => {
    const { screen } = await setup();
    const modal = within(screen.UNSAFE_getByType(Modal));
    const safeArea = within(modal.UNSAFE_getByType(SafeAreaProvider));
    expect(safeArea.getByRole('header', { name: 'Hand off to Cloud' })).toBeTruthy();
  });

  it('waits for confirmation and sends only the preview to a new Cloud session', async () => {
    const { screen, onClose } = await setup();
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

  it('lets the user search, paginate, and pick a different repository from Devin', async () => {
    const extraRepo: CloudRepository = {
      provider_repository_id: 'repo-edge',
      git_connection_id: 'conn-gh',
      git_connection_host: 'github.com',
      repo_name: 'edge-board',
      repo_path: 'mark/edge-board',
      repo_full_name: 'mark/edge-board',
    };
    jest
      .mocked(listCloudRepositories)
      .mockResolvedValueOnce({
        items: [otterinRepo, pushRepo],
        has_next_page: true,
        end_cursor: 'page-2',
      })
      .mockResolvedValueOnce({
        items: [extraRepo],
        has_next_page: false,
      });

    const { screen } = renderSheet('otterin');
    await screen.findByText('Choose a repository');
    fireEvent.press(screen.getByRole('button', { name: 'Repository' }));
    expect(screen.getByRole('header', { name: 'Choose repository' })).toBeTruthy();
    expect(screen.getByText('Matches workspace')).toBeTruthy();

    fireEvent.press(screen.getByRole('button', { name: 'Load more repositories' }));
    await screen.findByText('mark/edge-board');

    fireEvent.changeText(screen.getByLabelText('Search repositories'), 'edge');
    expect(screen.queryByText('mark/push')).toBeNull();
    expect(screen.getByText('mark/edge-board')).toBeTruthy();

    fireEvent.press(screen.getByText('mark/edge-board'));
    expect(screen.getByRole('header', { name: 'Hand off to Cloud' })).toBeTruthy();
    fireEvent.changeText(screen.getByLabelText('Branch'), '  feature/handoff ');
    fireEvent.changeText(screen.getByLabelText('Handoff summary'), 'Continue tests.');
    expect(
      screen.getByText(
        'Continue this task from Otterin.\nLocal workspace: otterin\nRepository: mark/edge-board\nBranch: feature/handoff\n\nContinue tests.',
      ),
    ).toBeTruthy();
  });

  it('does not auto-select when multiple repositories match the workspace name', async () => {
    const secondOtterin: CloudRepository = {
      provider_repository_id: 'repo-otterin-2',
      git_connection_id: 'conn-gh',
      repo_name: 'otterin',
      repo_path: 'other/otterin',
      repo_full_name: 'other/otterin',
    };
    jest.mocked(listCloudRepositories).mockResolvedValue({
      items: [otterinRepo, secondOtterin],
      has_next_page: false,
    });

    const { screen } = renderSheet('otterin');
    await screen.findByText('Choose a repository');
    expect(screen.queryByText('mark/otterin')).toBeNull();
  });

  it('offers retry and manual entry fallback when repositories fail to load', async () => {
    jest
      .mocked(listCloudRepositories)
      .mockRejectedValueOnce(new Error('Could not load repositories from Devin.'));

    const { screen } = renderSheet('custom-app');
    await screen.findByText('Choose a repository');
    fireEvent.press(screen.getByRole('button', { name: 'Repository' }));
    expect(screen.getByText('Could not load repositories from Devin.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    fireEvent.changeText(screen.getByLabelText('Manual repository'), '  mark/custom-app ');
    fireEvent.press(screen.getByRole('button', { name: 'Use repository' }));
    expect(screen.getByText('mark/custom-app')).toBeTruthy();
  });

  it('requires a selected Bot session before a confirmed transfer', async () => {
    const { screen } = await setup();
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
    const { screen } = await setup();
    fireEvent.press(screen.getByText('Existing Bot session'));
    await screen.findByText('Frankie task');
    expect(screen.queryByText('Ended task')).toBeNull();
    expect(screen.queryByText('Expired task')).toBeNull();
    expect(screen.queryByText('Expired contract task')).toBeNull();
    expect(screen.queryByText('Unmapped task')).toBeNull();
  });
});
