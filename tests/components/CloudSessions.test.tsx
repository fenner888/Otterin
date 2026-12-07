import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react-native';
import React from 'react';
import { Text as MockText } from 'react-native';

import { cloudOrganizationFingerprint, useCloudAccess } from '@auth/cloudAccess';
import { readBotMailbox } from '@auth/computerBridge';
import CloudSessionDetailScreen from '../../src/app/cloud/[id]';
import CloudLayout from '../../src/app/cloud/_layout';
import CloudSessionsScreen from '../../src/app/cloud/index';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@theme/index', () => ({
  useTheme: () => ({
    tokens: { brand: { hex: 'brand' }, textMid: { hex: 'mid' }, surface0: { hex: 'surface' } },
  }),
}));
const mockComputers = jest.fn((): { bridgeId: string }[] => []);
jest.mock('@auth/ConnectionContext', () => ({
  useConnections: () => ({ isConfigured: true, isLoading: false, computers: mockComputers() }),
}));
jest.mock('@auth/cloudAccess', () => ({
  ...jest.requireActual('@auth/cloudAccess'),
  cloudOrganizationFingerprint: jest.fn(),
}));
jest.mock('@auth/computerBridge', () => ({ readBotMailbox: jest.fn() }));
jest.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <MockText>{href}</MockText>,
  Stack: Object.assign(({ children }: { children: React.ReactNode }) => children, {
    Screen: () => null,
  }),
  useLocalSearchParams: () => ({ id: 'example' }),
  useRouter: () => ({ back: jest.fn(), push: jest.fn() }),
}));
jest.mock('@api/cloudSessions', () => ({
  ...jest.requireActual('@api/cloudSessions'),
  listCloudSessions: jest.fn(),
  listCloudMessages: jest.fn(),
  getCloudSession: jest.fn(),
}));

import { getCloudSession, listCloudMessages, listCloudSessions } from '@api/cloudSessions';

describe('Cloud sessions navigation', () => {
  afterEach(() => {
    cleanup();
    useCloudAccess.setState({ ready: false, enabled: false, botMappings: [] });
    mockComputers.mockReturnValue([]);
    jest.clearAllMocks();
  });

  it('redirects Cloud deep links to Local and gates both screens while disabled', () => {
    useCloudAccess.setState({ ready: true, enabled: false });
    const screen = render(
      <QueryClientProvider client={new QueryClient()}>
        <CloudLayout />
        <CloudSessionsScreen />
        <CloudSessionDetailScreen />
      </QueryClientProvider>,
    );
    expect(screen.getByText('/(main)/sessions')).toBeTruthy();
    expect(listCloudSessions).not.toHaveBeenCalled();
    expect(getCloudSession).not.toHaveBeenCalled();
    expect(listCloudMessages).not.toHaveBeenCalled();
  });

  it('shows Bot-attributed and unattributed sessions separately after opt-in', async () => {
    useCloudAccess.setState({
      ready: true,
      enabled: true,
      botMappings: [{ label: 'Known Bot', id: 'service-user-known' }],
    });
    jest.mocked(listCloudSessions).mockResolvedValue({
      items: [
        { session_id: 'a', bot_id: 'bot-123', status: 'running', url: '', title: 'Bot task' },
        {
          session_id: 'b',
          service_user_id: 'service-user-unknown',
          status: 'exit',
          url: '',
          title: 'Cloud task',
        },
        {
          session_id: 'c',
          user_id: 'service-user-known',
          status: 'claimed',
          url: '',
          title: 'Mapped Bot task',
        },
      ],
      has_next_page: false,
    });
    const screen = render(
      <QueryClientProvider client={new QueryClient()}>
        <CloudSessionsScreen />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Bot · bot-123')).toBeTruthy();
    expect(screen.getByText('Bot task')).toBeTruthy();
    expect(screen.getByText('Cloud task')).toBeTruthy();
    expect(screen.getByText('Bot · Known Bot')).toBeTruthy();
    expect(screen.queryByText('Bot · service-user-unknown')).toBeNull();
    expect(screen.getByText('Working')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
  });

  it('labels only the live Connector grant matching the Cloud organization, session, and creator', async () => {
    useCloudAccess.setState({ ready: true, enabled: true });
    mockComputers.mockReturnValue([{ bridgeId: 'paired-bridge' }]);
    const fingerprint = 'f'.repeat(64);
    jest.mocked(cloudOrganizationFingerprint).mockResolvedValue(fingerprint);
    const grant = {
      botId: 'bot-123', userId: 'creator', status: true, start: false, workspaceId: `workspace_${'a'.repeat(43)}`,
      grantId: 'b8d37271-4433-476b-bc56-753662215daa', expiresAt: Date.now() + 60_000,
    };
    jest.mocked(readBotMailbox).mockResolvedValue({
      kind: 'modern',
      mailbox: {
        configured: true, phoneManagement: false, tag: 'mailbox', organizationFingerprint: fingerprint,
        workspaces: [], pending: [],
        grants: [
          { ...grant, cloudSessionId: 'devin-approved', name: 'Frankie' },
          { ...grant, cloudSessionId: 'devin-other', name: 'Wrong creator' },
        ],
      },
    });
    jest.mocked(listCloudSessions).mockResolvedValue({
      items: [
        { session_id: 'approved', user_id: 'creator', title: 'Dedicated mailbox session', url: '', status: 'running' },
        { session_id: 'other', user_id: 'different', title: 'Unrelated session', url: '', status: 'running' },
      ],
      has_next_page: false,
    });
    const screen = render(
      <QueryClientProvider client={new QueryClient()}>
        <CloudSessionsScreen />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Bot · Frankie')).toBeTruthy();
    expect(screen.getByText('Unrelated session')).toBeTruthy();
    expect(screen.queryByText('Bot · Wrong creator')).toBeNull();
    expect(readBotMailbox).toHaveBeenCalledWith('paired-bridge');
  });
});
