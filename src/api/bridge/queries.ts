import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { AppState } from 'react-native';

import { useConnections } from '@auth/ConnectionContext';
import {
  ComputerBridgeError,
  getComputerBridgeFeatures,
  invalidateComputerBridgeFeatures,
  getComputerBridgeHealth,
  cancelComputerSession,
  getComputerSessionActivity,
  getComputerSessionElicitation,
  getComputerSessionPermission,
  getComputerCreateOptions,
  createComputerSession,
  promptComputerSession,
  respondToComputerSessionElicitation,
  respondToComputerSessionPermission,
  openComputerBridges,
  type ComputerLoadedSession,
  type ComputerBridgeConnection,
  type ComputerSessionSummary,
  type ComputerElicitationAnswer,
  type ComputerPermissionAnswer,
} from '@auth/computerBridge';
import type { PairedComputerSummary } from '@auth/pairedComputers';
import { useAppPreferences } from '@store/preferences';
import { localRefreshIntervals } from '@lib/polling';

const MAXIMUM_PAGES_PER_COMPUTER = 5;
const MAXIMUM_SESSIONS_PER_COMPUTER = 5_000;
export const computerSessionAccessQueryKey = ['computerSessionAccess'] as const;

export interface ComputerSessionListItem extends ComputerSessionSummary {
  bridgeId: string;
  computerName: string;
  canLoad: boolean;
}

export type ComputerDiscoveryState =
  | 'ready'
  | 'session_discovery_off'
  | 'authorization_failed'
  | 'unavailable'
  | 'invalid_response'
  | 'too_many_sessions'
  | 'busy';

export interface ComputerDiscoveryStatus {
  bridgeId: string;
  computerName: string;
  state: ComputerDiscoveryState;
}

export interface ComputerSessionBoard {
  sessions: ComputerSessionListItem[];
  computers: ComputerDiscoveryStatus[];
  lastSuccessfulAt?: number;
}

export function computerSessionsQueryKey(computers: PairedComputerSummary[]) {
  return ['computerSessions', ...computers.map((computer) => computer.bridgeId).sort()] as const;
}

function stateForError(error: unknown): ComputerDiscoveryState {
  if (!(error instanceof ComputerBridgeError)) return 'unavailable';
  if (
    error.code === 'not_paired' ||
    error.code === 'permission_denied' ||
    error.code === 'authorization_failed'
  ) {
    return 'authorization_failed';
  }
  if (error.code === 'invalid_response') return 'invalid_response';
  if (error.code === 'too_many_sessions') return 'too_many_sessions';
  if (error.code === 'busy' || error.code === 'rate_limited') return 'busy';
  return 'unavailable';
}

async function discoverComputer(
  computer: PairedComputerSummary,
  bridge: ComputerBridgeConnection,
): Promise<{ sessions: ComputerSessionListItem[]; status: ComputerDiscoveryStatus }> {
  try {
    const health = await bridge.getHealth();
    if (!health.capabilities.sessionList) {
      return {
        sessions: [],
        status: {
          bridgeId: computer.bridgeId,
          computerName: computer.computerName,
          state: 'session_discovery_off',
        },
      };
    }

    const sessions: ComputerSessionListItem[] = [];
    const sessionIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < MAXIMUM_PAGES_PER_COMPUTER; pageNumber += 1) {
      const page = await bridge.listSessions(cursor ? { cursor } : {});
      for (const session of page.sessions) {
        if (sessionIds.has(session.id) || sessions.length >= MAXIMUM_SESSIONS_PER_COMPUTER) {
          throw new ComputerBridgeError(
            'The paired local device returned an invalid session sequence.',
            'invalid_response',
          );
        }
        sessionIds.add(session.id);
        sessions.push({
          ...session,
          bridgeId: computer.bridgeId,
          computerName: computer.computerName,
          canLoad: health.capabilities.sessionLoad,
        });
      }
      if (!page.nextCursor) break;
      if (pageNumber === MAXIMUM_PAGES_PER_COMPUTER - 1) {
        throw new ComputerBridgeError(
          'The paired local device exceeded the bounded session page limit.',
          'too_many_sessions',
        );
      }
      if (cursors.has(page.nextCursor)) {
        throw new ComputerBridgeError(
          'The paired local device repeated a session cursor.',
          'invalid_response',
        );
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return {
      sessions,
      status: {
        bridgeId: computer.bridgeId,
        computerName: computer.computerName,
        state: 'ready',
      },
    };
  } catch (error) {
    return {
      sessions: [],
      status: {
        bridgeId: computer.bridgeId,
        computerName: computer.computerName,
        state: stateForError(error),
      },
    };
  }
}

function updatedAtMilliseconds(session: ComputerSessionListItem): number {
  if (!session.updatedAt) return 0;
  const parsed = Date.parse(session.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function loadComputerSessionBoard(
  computers: PairedComputerSummary[],
  previousBoard?: ComputerSessionBoard,
): Promise<ComputerSessionBoard> {
  if (computers.length === 0) return { sessions: [], computers: [] };
  let bridges: Map<string, ComputerBridgeConnection>;
  try {
    bridges = await openComputerBridges(computers.map((computer) => computer.bridgeId));
  } catch (error) {
    return {
      sessions: [],
      computers: computers.map((computer) => ({
        bridgeId: computer.bridgeId,
        computerName: computer.computerName,
        state: stateForError(error),
      })),
      lastSuccessfulAt: previousBoard?.lastSuccessfulAt,
    };
  }
  const results = await Promise.all(
    computers.map((computer) => {
      const bridge = bridges.get(computer.bridgeId);
      if (!bridge) {
        return {
          sessions: [],
          status: {
            bridgeId: computer.bridgeId,
            computerName: computer.computerName,
            state: 'authorization_failed' as const,
          },
        };
      }
      return discoverComputer(computer, bridge);
    }),
  );
  const sessions = results.flatMap((result) => {
    if (result.status.state !== 'unavailable' && result.status.state !== 'busy') {
      return result.sessions;
    }
    return (
      previousBoard?.sessions.filter((session) => session.bridgeId === result.status.bridgeId) ?? []
    );
  });
  const lastSuccessfulAt = results.every(
    ({ status }) => status.state === 'ready' || status.state === 'session_discovery_off',
  )
    ? Date.now()
    : previousBoard?.lastSuccessfulAt;
  return {
    sessions: sessions.sort(
      (left, right) => updatedAtMilliseconds(right) - updatedAtMilliseconds(left),
    ),
    computers: results.map((result) => result.status),
    lastSuccessfulAt,
  };
}

export async function loadComputerSessionWithRecovery(
  computer: PairedComputerSummary,
  sessionId: string,
  options?: { timestamps?: boolean },
): Promise<ComputerLoadedSession> {
  const bridges = await openComputerBridges([computer.bridgeId]);
  const bridge = bridges.get(computer.bridgeId);
  if (!bridge) {
    throw new ComputerBridgeError(
      'This iPhone is no longer authorized by the paired local device.',
      'authorization_failed',
    );
  }

  try {
    return await bridge.loadSession(sessionId, options);
  } catch (error) {
    if (!(error instanceof ComputerBridgeError) || error.code !== 'authorization_failed') {
      throw error;
    }

    const recovery = await discoverComputer(computer, bridge);
    const handleWasRehydrated =
      recovery.status.state === 'ready' &&
      recovery.sessions.some((session) => session.id === sessionId && session.canLoad);
    if (!handleWasRehydrated) throw error;
    return bridge.loadSession(sessionId, options);
  }
}

export function useComputerSessions() {
  const queryClient = useQueryClient();
  const { computers } = useConnections();
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  const enabled = computers.length > 0;
  const queryKey = computerSessionsQueryKey(computers);

  return useQuery({
    queryKey,
    queryFn: () =>
      loadComputerSessionBoard(computers, queryClient.getQueryData<ComputerSessionBoard>(queryKey)),
    enabled,
    staleTime: 15_000,
    gcTime: 5 * 60_000,
    refetchInterval: () =>
      AppState.currentState === 'active'
        ? localRefreshIntervals(pollingMode).sessionList
        : false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
  });
}

export function useComputerSessionDetail(
  bridgeId: string,
  sessionId: string,
  enabled = true,
  options: { timestamps?: boolean } = {},
) {
  const { computers } = useConnections();
  const computer = computers.find((candidate) => candidate.bridgeId === bridgeId);

  return useQuery<ComputerLoadedSession, ComputerBridgeError>({
    queryKey: ['computerSession', bridgeId, sessionId, options.timestamps === true],
    queryFn: () => {
      if (!computer) {
        throw new ComputerBridgeError(
          'This iPhone is no longer paired with that local device.',
          'not_paired',
        );
      }
      return loadComputerSessionWithRecovery(computer, sessionId, options);
    },
    enabled: enabled && computer !== undefined,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: (failureCount, error) => failureCount < 1 && error.code === 'busy',
    retryDelay: 300,
  });
}

export function useComputerSessionActivity(bridgeId: string, sessionId: string, enabled = true) {
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  return useQuery({
    queryKey: ['computerSessionActivity', bridgeId, sessionId],
    queryFn: () => getComputerSessionActivity(bridgeId, sessionId),
    enabled,
    staleTime: 750,
    gcTime: 60_000,
    refetchInterval: () =>
      AppState.currentState === 'active' ? localRefreshIntervals(pollingMode).activity : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useComputerSessionElicitation(bridgeId: string, sessionId: string, enabled = true) {
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  return useQuery({
    queryKey: ['computerSessionElicitation', bridgeId, sessionId],
    queryFn: () => getComputerSessionElicitation(bridgeId, sessionId),
    enabled,
    staleTime: 500,
    gcTime: 60_000,
    refetchInterval: () =>
      AppState.currentState === 'active' ? localRefreshIntervals(pollingMode).activity : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useRespondComputerSessionElicitation(bridgeId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ComputerElicitationAnswer) =>
      respondToComputerSessionElicitation(bridgeId, { ...input, sessionId }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['computerSessionElicitation', bridgeId, sessionId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['computerSessionActivity', bridgeId, sessionId],
        }),
        queryClient.invalidateQueries({ queryKey: ['computerSession', bridgeId, sessionId] }),
      ]);
    },
  });
}

export function useComputerSessionPermission(bridgeId: string, sessionId: string, enabled = true) {
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  return useQuery({
    queryKey: ['computerSessionPermission', bridgeId, sessionId],
    queryFn: () => getComputerSessionPermission(bridgeId, sessionId),
    enabled,
    staleTime: 500,
    gcTime: 60_000,
    refetchInterval: () =>
      AppState.currentState === 'active' ? localRefreshIntervals(pollingMode).activity : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useRespondComputerSessionPermission(bridgeId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ComputerPermissionAnswer) =>
      respondToComputerSessionPermission(bridgeId, { ...input, sessionId }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['computerSessionPermission', bridgeId, sessionId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['computerSessionActivity', bridgeId, sessionId],
        }),
      ]);
    },
  });
}

export function useComputerSessionAccess(bridgeId: string, enabled = true) {
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  return useQuery({
    queryKey: [...computerSessionAccessQueryKey, bridgeId],
    queryFn: () => getComputerBridgeHealth(bridgeId),
    enabled,
    staleTime: 5_000,
    refetchInterval: () =>
      AppState.currentState === 'active'
        ? localRefreshIntervals(pollingMode).sessionList
        : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

function computerBridgeFeaturesQueryKey(bridgeId: string) {
  return ['computerBridgeFeatures', bridgeId] as const;
}

function refreshFeaturesAfterAutoApproveRejection(
  queryClient: QueryClient,
  bridgeId: string,
  error: unknown,
  autoApprove?: boolean,
): void {
  if (
    autoApprove === true &&
    error instanceof ComputerBridgeError &&
    error.code === 'authorization_failed'
  ) {
    invalidateComputerBridgeFeatures(bridgeId);
    queryClient.invalidateQueries({ queryKey: computerBridgeFeaturesQueryKey(bridgeId) }).catch(() => {});
  }
}

export function useComputerBridgeFeatures(bridgeId: string, enabled = true) {
  return useQuery({
    queryKey: computerBridgeFeaturesQueryKey(bridgeId),
    queryFn: () => getComputerBridgeFeatures(bridgeId),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function usePromptComputerSession(bridgeId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { text: string; modelId?: string; autoApprove?: boolean }) =>
      promptComputerSession(bridgeId, sessionId, input.text, input.modelId, input.autoApprove),
    onError: (error, input) =>
      refreshFeaturesAfterAutoApproveRejection(queryClient, bridgeId, error, input.autoApprove),
  });
}

export function useCancelComputerSession(bridgeId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => cancelComputerSession(bridgeId, sessionId),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['computerSession', bridgeId, sessionId] }),
        queryClient.invalidateQueries({ queryKey: ['computerSessionActivity', bridgeId, sessionId] }),
      ]);
    },
  });
}

export function useComputerCreateOptions(bridgeId: string, enabled = true) {
  const queryClient = useQueryClient();
  const queryKey = ['computerCreateOptions', bridgeId] as const;
  const query = useQuery({
    queryKey,
    queryFn: () => getComputerCreateOptions(bridgeId),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
  const refresh = useMutation({
    mutationKey: ['refreshComputerCreateOptions', bridgeId],
    mutationFn: () => getComputerCreateOptions(bridgeId, true),
    onSuccess: (options) => {
      queryClient.setQueryData(queryKey, options);
    },
  });
  return {
    ...query,
    refreshCatalog: refresh.mutateAsync,
    isRefreshingCatalog: refresh.isPending,
    refreshCatalogError: refresh.error,
  };
}

export function useCreateComputerSession(bridgeId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      modelId?: string | null;
      text: string;
      autoApprove?: boolean;
    }) => createComputerSession(bridgeId, input),
    onError: (error, input) =>
      refreshFeaturesAfterAutoApproveRejection(queryClient, bridgeId, error, input.autoApprove),
  });
}
