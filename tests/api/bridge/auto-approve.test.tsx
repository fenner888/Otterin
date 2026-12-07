import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ComputerBridgeError } from '@auth/computerBridge';
import {
  useComputerBridgeFeatures,
  useCreateComputerSession,
  usePromptComputerSession,
} from '@api/bridge/queries';

const mockGetFeatures = jest.fn();
const mockClearFeatures = jest.fn();
const mockPrompt = jest.fn();
const mockCreate = jest.fn();

jest.mock('@auth/ConnectionContext', () => ({ useConnections: jest.fn() }));
jest.mock('@auth/computerBridge', () => ({
  ComputerBridgeError: class extends Error {
    readonly code: string;

    constructor(message: string, code: string) {
      super(message);
      this.code = code;
    }
  },
  getComputerBridgeFeatures: (bridgeId: string) => mockGetFeatures(bridgeId),
  invalidateComputerBridgeFeatures: (bridgeId: string) => mockClearFeatures(bridgeId),
  promptComputerSession: () => mockPrompt(),
  createComputerSession: () => mockCreate(),
}));

const bridgeId = 'bridge_auto_approve';

describe('auto-approve feature refresh', () => {
  it.each(['prompt', 'create'] as const)('refreshes the grant after a rejected %s', async (method) => {
    jest.clearAllMocks();
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const rejection = new ComputerBridgeError('Not authorized', 'authorization_failed');
    mockPrompt.mockRejectedValue(rejection);
    mockCreate.mockRejectedValue(rejection);
    mockGetFeatures
      .mockResolvedValueOnce({ autoApproveGranted: true })
      .mockResolvedValueOnce({ autoApproveGranted: false });
    const hook = renderHook(
      () => ({
        features: useComputerBridgeFeatures(bridgeId),
        prompt: usePromptComputerSession(bridgeId, 'session-id'),
        create: useCreateComputerSession(bridgeId),
      }),
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => expect(hook.result.current.features.data?.autoApproveGranted).toBe(true));
    await act(async () => {
      const input = { text: 'Continue.', autoApprove: true };
      const mutation =
        method === 'prompt'
          ? hook.result.current.prompt.mutateAsync(input)
          : hook.result.current.create.mutateAsync({ ...input, workspaceId: 'workspace-id' });
      await expect(mutation).rejects.toBe(rejection);
    });

    expect(mockClearFeatures).toHaveBeenCalledWith(bridgeId);
    expect(mockGetFeatures).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(hook.result.current.features.data?.autoApproveGranted).toBe(false));
    hook.unmount();
    queryClient.clear();
  });
});
