import type { NetworkInterfaceInfo } from 'node:os';

import { parseDesktopBridgeArguments, safeTerminalText } from '../../bridge/src/cli';
import type { HttpsBridgeListenerOptions } from '../../bridge/src/listener';
import { AcpOperationError } from '../../bridge/src/acp';
import type { KeychainSecretStore } from '../../bridge/src/macos-keychain';
import {
  discoverPrivateLanAddresses,
  privateTransportKind,
  privateTransportLabel,
  validateAdvertisedLanHost,
  type NetworkInterfaceMap,
} from '../../bridge/src/network';
import {
  DesktopBridgeRunner,
  RecoverableSessionDiscoveryAdapter,
  type AcpSessionLifecycle,
  type BridgeListenerLifecycle,
  type DesktopBridgeRunnerDependencies,
} from '../../bridge/src/runner';
import { TerminalQrRenderer } from '../../bridge/src/terminal-qr';
import { OpenSslTlsIdentityGenerator, tlsIdentityFromPem } from '../../bridge/src/tls-identity';

class MemorySecretStore implements KeychainSecretStore {
  value: string | null = null;

  async get(): Promise<string | null> {
    return this.value;
  }

  async set(value: string): Promise<void> {
    this.value = value;
  }

  async delete(): Promise<void> {
    this.value = null;
  }
}

function interfaceRecord(
  address: string,
  options: { internal?: boolean; family?: 'IPv4' | 'IPv6' } = {},
): NetworkInterfaceInfo {
  const family = options.family ?? 'IPv4';
  return {
    address,
    netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
    family,
    mac: '00:00:00:00:00:00',
    internal: options.internal ?? false,
    cidr: family === 'IPv4' ? `${address}/24` : `${address}/64`,
    ...(family === 'IPv6' ? { scopeid: 0 } : {}),
  } as NetworkInterfaceInfo;
}

function interfaces(): NetworkInterfaceMap {
  return {
    en0: [interfaceRecord('192.168.1.141')],
    utun3: [interfaceRecord('100.127.166.87')],
    lo0: [interfaceRecord('127.0.0.1', { internal: true })],
    en6: [interfaceRecord('fe80::1', { family: 'IPv6' })],
  };
}

describe('Desktop Bridge development runner', () => {
  it('merges the live ACP catalog with history-only recent model markers', async () => {
    const catalogRefreshes: boolean[] = [];
    const current: AcpSessionLifecycle = {
      start: async () => {},
      stop: async () => {},
      isSessionListSupported: () => true,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCreateSupported: () => true,
      listModelCatalog: async (forceRefresh = false) => {
        catalogRefreshes.push(forceRefresh);
        return {
          defaultModelId: 'adaptive',
          models: [
            { id: 'adaptive', name: 'Adaptive', description: 'Recommended' },
            { id: 'deepseek-v4', name: 'DeepSeek V4 Pro', supportsImages: false },
            { id: 'gpt-5-6-sol-medium', name: 'GPT-5.6 Sol Medium Thinking' },
          ],
        };
      },
      createSession: async () => 'session-created',
    };
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace(current);
    adapter.setHistory({
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      listCreateOptions: async () => ({
        workspaces: [{ path: '/tmp/project' }],
        models: [{ id: 'gpt-5-6-sol-medium' }],
      }),
    });

    await expect(adapter.listCreateOptions(true)).resolves.toEqual({
      workspaces: [{ path: '/tmp/project' }],
      models: [
        {
          id: 'adaptive',
          name: 'Adaptive',
          description: 'Recommended',
          recent: false,
          recommended: true,
        },
        {
          id: 'deepseek-v4',
          name: 'DeepSeek V4 Pro',
          supportsImages: false,
          recent: false,
          recommended: false,
        },
        {
          id: 'gpt-5-6-sol-medium',
          name: 'GPT-5.6 Sol Medium Thinking',
          recent: true,
          recommended: false,
        },
      ],
      defaultModelId: 'adaptive',
      catalogSource: 'live',
    });
    expect(catalogRefreshes).toEqual([true]);
  });

  it('preserves recent options when a requested live refresh is unavailable', async () => {
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCreateSupported: () => true,
      listModelCatalog: async () => {
        throw new Error('live catalog unavailable');
      },
      createSession: async () => 'session-created',
    });
    adapter.setHistory({
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      listCreateOptions: async () => ({
        workspaces: [{ path: '/tmp/project' }],
        models: [{ id: 'recent-model' }],
      }),
    });

    await expect(adapter.listCreateOptions()).resolves.toMatchObject({
      models: [{ id: 'recent-model', recent: true }],
      catalogSource: 'recent',
    });
    await expect(adapter.listCreateOptions(true)).resolves.toMatchObject({
      workspaces: [{ path: '/tmp/project' }],
      models: [{ id: 'recent-model', recent: true }],
      defaultModelId: null,
      catalogSource: 'recent',
    });
  });

  it('discovers Windows create options from ACP when no reviewed history store exists', async () => {
    const listSessions = jest.fn(async (input?: unknown) => {
      const cursor = (input as { cursor?: string } | undefined)?.cursor;
      return cursor
        ? {
            sessions: [
              { sessionId: 'session-3', cwd: '/workspaces/beta' },
              { sessionId: 'session-4', cwd: '/workspaces/alpha' },
            ],
          }
        : {
            sessions: [
              { sessionId: 'session-1', cwd: '/workspaces/alpha' },
              { sessionId: 'session-2', cwd: '/workspaces/beta' },
            ],
            nextCursor: 'page-2',
          };
    });
    const createSession = jest.fn(async () => 'session-created');
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions,
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCreateSupported: () => true,
      listModelCatalog: async () => ({
        defaultModelId: 'adaptive',
        models: [
          { id: 'adaptive', name: 'Adaptive' },
          { id: 'swe-1.7', name: 'SWE-1.7', badge: 'free_promo', costTier: 'free' },
        ],
      }),
      createSession,
    });

    expect(adapter.isSessionCreateSupported()).toBe(true);
    await expect(adapter.listCreateOptions(true)).resolves.toEqual({
      workspaces: [{ path: '/workspaces/alpha' }, { path: '/workspaces/beta' }],
      models: [
        { id: 'adaptive', name: 'Adaptive', recent: false, recommended: true },
        {
          id: 'swe-1.7',
          name: 'SWE-1.7',
          badge: 'free_promo',
          costTier: 'free',
          recent: false,
          recommended: false,
        },
      ],
      defaultModelId: 'adaptive',
      catalogSource: 'live',
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
    await expect(
      adapter.createSession('/workspaces/alpha', 'swe-1.7', 'Review this workspace.'),
    ).resolves.toBe('session-created');
    expect(createSession).toHaveBeenCalledWith(
      '/workspaces/alpha',
      'swe-1.7',
      'Review this workspace.',
    );
  });

  it('keeps ACP-only creation available with Devin default when model discovery is unavailable', async () => {
    const createSession = jest.fn(async () => 'session-created');
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-1', cwd: '/workspaces/alpha' }],
      }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCreateSupported: () => true,
      createSession,
    });

    expect(adapter.isSessionCreateSupported()).toBe(true);
    await expect(adapter.listCreateOptions(true)).resolves.toEqual({
      workspaces: [{ path: '/workspaces/alpha' }],
      models: [],
      defaultModelId: null,
      catalogSource: 'recent',
    });
    await expect(
      adapter.createSession('/workspaces/alpha', null, 'Use Devin\'s default model.'),
    ).resolves.toBe('session-created');
    expect(createSession).toHaveBeenCalledWith(
      '/workspaces/alpha',
      null,
      'Use Devin\'s default model.',
    );
  });

  it('keeps Windows workspaces online when live model discovery fails', async () => {
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [
          { sessionId: 'session-1', cwd: 'C:\\Users\\tester\\project-one' },
          { sessionId: 'session-2', cwd: 'C:\\Users\\tester\\project-two' },
        ],
      }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('not used');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCreateSupported: () => true,
      listModelCatalog: async () => {
        throw new Error('ACP model catalog is unavailable');
      },
      createSession: async () => 'session-created',
    });

    await expect(adapter.listCreateOptions(true)).resolves.toEqual({
      workspaces: [
        { path: 'C:\\Users\\tester\\project-one' },
        { path: 'C:\\Users\\tester\\project-two' },
      ],
      models: [],
      defaultModelId: null,
      catalogSource: 'recent',
    });
  });

  it('securely rehydrates listed and loaded session state after ACP replacement', async () => {
    const replacementList = jest.fn(async (input?: unknown) => {
      const cursor = (input as { cursor?: string } | undefined)?.cursor;
      return cursor
        ? { sessions: [{ sessionId: 'session-kept', cwd: '/tmp/kept' }] }
        : {
            sessions: [{ sessionId: 'session-other', cwd: '/tmp/other' }],
            nextCursor: 'page-2',
          };
    });
    const replacementLoad = jest.fn(async (sessionId: string) => ({
      sessionId,
      cwd: '/tmp/kept',
      messages: [],
      truncated: false,
    }));
    const replacementPrompt = jest
      .fn<Promise<void>, [string, string, string?]>()
      .mockResolvedValue();
    const replacement: AcpSessionLifecycle = {
      start: jest.fn<Promise<void>, []>().mockResolvedValue(),
      stop: jest.fn<Promise<void>, []>().mockResolvedValue(),
      isSessionListSupported: () => true,
      listSessions: replacementList,
      isSessionLoadSupported: () => true,
      loadSession: replacementLoad,
      isSessionPromptSupported: () => true,
      promptSession: replacementPrompt,
    };
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace(replacement);

    await expect(
      adapter.promptSession('session-kept', 'Continue.', 'swe-1.7-high'),
    ).resolves.toBeUndefined();
    expect(replacementList).toHaveBeenCalledTimes(2);
    expect(replacementLoad).toHaveBeenCalledWith('session-kept');
    expect(replacementPrompt).toHaveBeenCalledWith('session-kept', 'Continue.', 'swe-1.7-high');

    await expect(adapter.promptSession('session-kept', 'Again.')).resolves.toBeUndefined();
    expect(replacementList).toHaveBeenCalledTimes(2);
    expect(replacementLoad).toHaveBeenCalledTimes(2);
    expect(replacementPrompt).toHaveBeenLastCalledWith('session-kept', 'Again.');

    await expect(adapter.loadSession('session-missing')).rejects.toThrow(
      'not available in the current ACP process',
    );
    expect(replacementLoad).toHaveBeenCalledTimes(2);
  });

  it('continues a Desktop-owned session without mutating the locked original', async () => {
    const createContinuation = jest.fn(async () => 'session-continuation');
    const locked: AcpSessionLifecycle = {
      start: async () => {},
      stop: async () => {},
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-locked', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new AcpOperationError('session_in_use', 'session load', -32600);
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {
        throw new Error('Locked original must not be prompted');
      },
      createContinuation,
    };
    const history = {
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => ({
        sessionId: 'session-locked',
        cwd: '/tmp/project',
        messages: [
          { source: 'user' as const, text: 'Original question' },
          { source: 'devin' as const, text: 'Original answer' },
        ],
        truncated: false,
      }),
    };
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace(locked);
    adapter.setHistory(history);

    await expect(
      adapter.promptSession('session-locked', 'Continue.', 'swe-1.7-high'),
    ).resolves.toEqual({
      continuedSessionId: 'session-continuation',
    });
    expect(createContinuation).toHaveBeenCalledWith(
      '/tmp/project',
      expect.stringContaining('## User\n\nOriginal question'),
      'Continue.',
      'swe-1.7-high',
      undefined,
      undefined,
      'session-locked',
    );
  });

  it('releases ACP ownership after a read-only fallback load', async () => {
    const releaseSessionOwnership = jest.fn<Promise<void>, [string]>().mockResolvedValue();
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-readable', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => true,
      loadSession: async () => ({
        sessionId: 'session-readable',
        cwd: '/tmp/project',
        messages: [{ source: 'devin', text: 'Done.' }],
        truncated: false,
      }),
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      releaseSessionOwnership,
    });

    await expect(adapter.loadSession('session-readable')).resolves.toMatchObject({
      sessionId: 'session-readable',
    });
    expect(releaseSessionOwnership).toHaveBeenCalledWith('session-readable');
  });

  it('serves an active-turn snapshot without loading or releasing ACP ownership', async () => {
    const loaded = {
      sessionId: 'session-active',
      cwd: '/tmp/project',
      messages: [{ source: 'user' as const, text: 'Run this.' }],
      truncated: false,
    };
    const loadSession = jest.fn(async () => {
      throw new Error('ACP load must not be called');
    });
    const releaseSessionOwnership = jest.fn<Promise<void>, [string]>().mockResolvedValue();
    const cancelSession = jest.fn();
    const getActiveTurnSnapshot = jest.fn((sessionId: string) =>
      sessionId === 'session-active' ? loaded : null,
    );
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-active', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => true,
      loadSession,
      getActiveTurnSnapshot,
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
      isSessionCancelSupported: () => true,
      cancelSession,
      releaseSessionOwnership,
    });

    await expect(adapter.loadSession('session-active')).resolves.toMatchObject(loaded);
    expect(loadSession).not.toHaveBeenCalled();
    expect(releaseSessionOwnership).not.toHaveBeenCalled();
    await adapter.cancelSession('session-active');
    expect(cancelSession).toHaveBeenCalledWith('session-active');
  });

  it('prefers successful history loads without consulting active ACP snapshots', async () => {
    const getActiveTurnSnapshot = jest.fn(() => null);
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-history', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('ACP load must not be called');
      },
      getActiveTurnSnapshot,
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
    });
    adapter.setHistory({
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => ({
        sessionId: 'session-history',
        cwd: '/tmp/project',
        messages: [],
        truncated: false,
      }),
    });

    await expect(adapter.loadSession('session-history')).resolves.toMatchObject({
      sessionId: 'session-history',
    });
    expect(getActiveTurnSnapshot).not.toHaveBeenCalled();
  });

  it('serves SQLite liveness from session.activity when ACP reports inactive', async () => {
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-tui', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => false,
      loadSession: async () => {
        throw new Error('unreachable');
      },
      isSessionPromptSupported: () => false,
      promptSession: async () => {},
      isSessionActivitySupported: () => true,
      getSessionActivity: async () => ({
        sessionId: 'session-tui',
        kind: 'thinking',
        label: 'Idle',
        active: false,
        updatedAt: 0,
      }),
    });
    adapter.setHistory({
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('unreachable');
      },
      getSessionLiveness: async () => ({ active: true, kind: 'executing', updatedAt: 1_234 }),
    });

    expect(adapter.isSessionActivitySupported()).toBe(true);
    await expect(adapter.getSessionActivity('session-tui')).resolves.toMatchObject({
      kind: 'executing',
      label: 'Running a command',
      active: true,
      updatedAt: 1_234,
    });
  });

  it('prefers live ACP activity over SQLite liveness', async () => {
    const adapter = new RecoverableSessionDiscoveryAdapter();
    adapter.replace({
      isSessionListSupported: () => true,
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-live', cwd: '/tmp/project' }],
      }),
      isSessionLoadSupported: () => false,
      loadSession: async () => {
        throw new Error('unreachable');
      },
      isSessionPromptSupported: () => false,
      promptSession: async () => {},
      isSessionActivitySupported: () => true,
      getSessionActivity: async () => ({
        sessionId: 'session-live',
        kind: 'editing',
        label: 'Custom live label',
        active: true,
        updatedAt: 5_000,
      }),
    });
    adapter.setHistory({
      start: async () => {},
      stop: async () => {},
      isSessionLoadSupported: () => true,
      loadSession: async () => {
        throw new Error('unreachable');
      },
      getSessionLiveness: async () => ({ active: true, kind: 'executing', updatedAt: 1_234 }),
    });

    await expect(adapter.getSessionActivity('session-live')).resolves.toMatchObject({
      kind: 'editing',
      label: 'Custom live label',
      active: true,
      updatedAt: 5_000,
    });
  });

  it('discovers only active private IPv4 addresses and requires an exact interface match', () => {
    expect(discoverPrivateLanAddresses(interfaces())).toEqual(['100.127.166.87', '192.168.1.141']);
    expect(validateAdvertisedLanHost('192.168.1.141', interfaces())).toBe('192.168.1.141');
    expect(privateTransportKind('100.127.166.87')).toBe('tailscale_vpn');
    expect(privateTransportKind('fd7a:115c:a1e0::f501:a690')).toBe('tailscale_vpn');
    expect(privateTransportLabel('100.127.166.87')).toBe('Tailscale/VPN');
    expect(privateTransportKind('192.168.1.141')).toBe('local_network');
    expect(privateTransportLabel('192.168.1.141')).toBe('Same Wi-Fi');
    expect(() => validateAdvertisedLanHost('8.8.8.8', interfaces())).toThrow('private');
    expect(() => validateAdvertisedLanHost('192.168.1.200', interfaces())).toThrow('not active');
  });

  it('strictly parses non-secret CLI options and rejects duplicates or relative CLI paths', () => {
    expect(
      parseDesktopBridgeArguments([
        '--host',
        '192.168.1.141',
        '--port',
        '45832',
        '--devin-cli',
        '/usr/local/bin/devin',
      ]),
    ).toEqual({
      help: false,
      options: {
        host: '192.168.1.141',
        port: 45_832,
        devinCliPath: '/usr/local/bin/devin',
      },
    });
    expect(parseDesktopBridgeArguments(['--help'])).toEqual({ help: true });
    expect(() =>
      parseDesktopBridgeArguments(['--host', '192.168.1.141', '--host', '192.168.1.142']),
    ).toThrow('more than once');
    expect(() =>
      parseDesktopBridgeArguments(['--host', '192.168.1.141', '--devin-cli', './devin']),
    ).toThrow('invalid');
    expect(() => parseDesktopBridgeArguments(['--token', 'secret'])).toThrow('Unknown');
  });

  it('neutralizes terminal control and bidirectional formatting characters in device names', () => {
    expect(safeTerminalText('\u001b[31mFrank\u202Eevil\u2066 iPhone')).toBe(
      '[31mFrank evil iPhone',
    );
    expect(safeTerminalText('\u0000\u200b')).toBe('Unnamed iPhone');
  });

  it('renders an ephemeral TLS-bound QR offer without persisting its pairing secret', async () => {
    const secretStore = new MemorySecretStore();
    const renderedPayloads: string[] = [];
    const listenerStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    let listenerOptions: HttpsBridgeListenerOptions | undefined;
    const dependencies: DesktopBridgeRunnerDependencies = {
      platform: 'macos',
      secretStore,
      tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
      qrRenderer: { render: (payload) => renderedPayloads.push(payload) },
      createListener: (options) => {
        listenerOptions = options;
        const identity = tlsIdentityFromPem(options.tlsCertificatePem, options.tlsPrivateKeyPem);
        return {
          start: async () => ({
            host: '0.0.0.0',
            port: 45_831,
            certificateFingerprint: identity.certificateFingerprint,
          }),
          stop: listenerStop,
        };
      },
      createAcpClient: () => {
        throw new Error('ACP should not be created without an explicit CLI path');
      },
    };
    const runner = new DesktopBridgeRunner({ advertisedHost: '192.168.1.141' }, dependencies);

    const started = await runner.start();
    const offer = JSON.parse(renderedPayloads[0] ?? '{}') as Record<string, unknown>;

    expect(started).toMatchObject({
      endpoint: 'https://192.168.1.141:45831/',
      sessionDiscoveryEnabled: false,
      transportKind: 'local_network',
    });
    expect(offer).toMatchObject({
      bridgeEndpoint: started.endpoint,
      tlsCertificateFingerprint: listenerOptions
        ? tlsIdentityFromPem(listenerOptions.tlsCertificatePem, listenerOptions.tlsPrivateKeyPem)
            .certificateFingerprint
        : '',
    });
    expect(typeof offer.pairingSecret).toBe('string');
    expect(Buffer.byteLength(renderedPayloads[0] ?? '', 'utf8')).toBeLessThan(2_048);
    expect(secretStore.value).not.toContain(String(offer.pairingSecret));
    expect(listenerOptions).toMatchObject({
      host: '192.168.1.141',
      allowLan: true,
      allowedHosts: ['192.168.1.141'],
    });

    const stdoutWrite = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      new TerminalQrRenderer().render(renderedPayloads[0] ?? '');
      expect(stdoutWrite).toHaveBeenCalledTimes(1);
    } finally {
      stdoutWrite.mockRestore();
    }

    await runner.stop();
    expect(listenerStop).toHaveBeenCalledTimes(1);
  });

  it('stops the listener before deleting all Connector identity and device state', async () => {
    const secretStore = new MemorySecretStore();
    const listenerStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    const runner = new DesktopBridgeRunner(
      { advertisedHost: '192.168.1.141' },
      {
        platform: 'macos',
        secretStore,
        tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
        qrRenderer: { render: jest.fn() },
        createListener: (options) => {
          const identity = tlsIdentityFromPem(options.tlsCertificatePem, options.tlsPrivateKeyPem);
          return {
            start: async () => ({
              host: '192.168.1.141',
              port: 45_831,
              certificateFingerprint: identity.certificateFingerprint,
            }),
            stop: listenerStop,
          };
        },
        createAcpClient: () => {
          throw new Error('ACP should not be created without an explicit CLI path');
        },
      },
    );

    await runner.start();
    expect(secretStore.value).not.toBeNull();
    await runner.resetPersistentState();

    expect(listenerStop).toHaveBeenCalledTimes(1);
    expect(secretStore.value).toBeNull();
  });

  it('binds a proxied bridge to loopback while advertising its Tailscale address', async () => {
    let listenerOptions: HttpsBridgeListenerOptions | undefined;
    const dependencies: DesktopBridgeRunnerDependencies = {
      platform: 'windows',
      secretStore: new MemorySecretStore(),
      tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
      qrRenderer: { render: jest.fn() },
      createListener: (options) => {
        listenerOptions = options;
        const identity = tlsIdentityFromPem(options.tlsCertificatePem, options.tlsPrivateKeyPem);
        return {
          start: async () => ({
            host: '127.0.0.1',
            port: 45_832,
            certificateFingerprint: identity.certificateFingerprint,
          }),
          stop: async () => {},
        };
      },
      createAcpClient: () => {
        throw new Error('ACP should not be created');
      },
    };
    const runner = new DesktopBridgeRunner(
      {
        advertisedHost: '100.127.166.87',
        bindHost: '127.0.0.1',
        port: 45_831,
        bindPort: 45_832,
      },
      dependencies,
    );

    await expect(runner.start()).resolves.toMatchObject({
      endpoint: 'http://100.127.166.87:45831/',
      transportKind: 'tailscale_vpn',
    });
    expect(listenerOptions).toMatchObject({
      host: '127.0.0.1',
      port: 45_832,
      advertisedPort: 45_831,
      allowLan: false,
      allowedHosts: ['100.127.166.87'],
    });
    await runner.stop();
  });

  it('starts ACP only when explicitly configured and cleans it up after listener failure', async () => {
    const secretStore = new MemorySecretStore();
    const acpStart = jest.fn<Promise<void>, []>().mockResolvedValue();
    const acpStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    const listenerStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    const acp: AcpSessionLifecycle = {
      start: acpStart,
      stop: acpStop,
      isSessionListSupported: () => true,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => false,
      loadSession: async () => {
        throw new Error('Session loading is disabled');
      },
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
    };
    const createAcpClient = jest.fn<AcpSessionLifecycle, [string]>(() => acp);
    const createListener = jest.fn<BridgeListenerLifecycle, [HttpsBridgeListenerOptions]>(() => ({
      start: async () => ({
        host: '0.0.0.0',
        port: 45_831,
        certificateFingerprint: 'A'.repeat(43),
      }),
      stop: listenerStop,
    }));
    const runner = new DesktopBridgeRunner(
      { advertisedHost: '192.168.1.141', devinCliPath: '/usr/local/bin/devin' },
      {
        platform: 'macos',
        secretStore,
        tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
        qrRenderer: { render: jest.fn() },
        createListener,
        createAcpClient,
      },
    );

    await expect(runner.start()).rejects.toThrow('TLS identity changed');
    expect(createAcpClient).toHaveBeenCalledWith('/usr/local/bin/devin');
    expect(acpStart).toHaveBeenCalledTimes(1);
    expect(acpStop).toHaveBeenCalledTimes(1);
    expect(listenerStop).toHaveBeenCalledTimes(1);
  });

  it('restarts ACP session discovery after the child becomes unavailable', async () => {
    const firstStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    let firstAvailable = true;
    const first: AcpSessionLifecycle = {
      start: jest.fn<Promise<void>, []>().mockResolvedValue(),
      stop: firstStop,
      isSessionListSupported: () => firstAvailable,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => firstAvailable,
      loadSession: async () => ({ sessionId: 'session', cwd: '/', messages: [], truncated: false }),
      isSessionPromptSupported: () => firstAvailable,
      promptSession: async () => {},
    };
    const replacementStart = jest.fn<Promise<void>, []>().mockResolvedValue();
    const replacement: AcpSessionLifecycle = {
      start: replacementStart,
      stop: jest.fn<Promise<void>, []>().mockResolvedValue(),
      isSessionListSupported: () => true,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => true,
      loadSession: async () => ({ sessionId: 'session', cwd: '/', messages: [], truncated: false }),
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
    };
    const createAcpClient = jest
      .fn<AcpSessionLifecycle, [string]>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replacement);
    const runner = new DesktopBridgeRunner(
      { advertisedHost: '100.127.166.87', devinCliPath: '/usr/local/bin/devin' },
      {
        platform: 'macos',
        secretStore: new MemorySecretStore(),
        tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
        qrRenderer: { render: jest.fn() },
        createListener: (options) => {
          const identity = tlsIdentityFromPem(options.tlsCertificatePem, options.tlsPrivateKeyPem);
          return {
            start: async () => ({
              host: '100.127.166.87',
              port: 45_831,
              certificateFingerprint: identity.certificateFingerprint,
            }),
            stop: async () => {},
          };
        },
        createAcpClient,
      },
    );

    await runner.start();
    await expect(runner.recoverSessionDiscovery()).resolves.toBe(true);
    expect(createAcpClient).toHaveBeenCalledTimes(1);

    firstAvailable = false;
    await expect(runner.recoverSessionDiscovery()).resolves.toBe(true);
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(replacementStart).toHaveBeenCalledTimes(1);
    expect(createAcpClient).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  it('keeps pairing available while initial ACP startup recovers in place', async () => {
    const renderedPayloads: string[] = [];
    const firstStop = jest.fn<Promise<void>, []>().mockResolvedValue();
    const first: AcpSessionLifecycle = {
      start: jest.fn<Promise<void>, []>().mockRejectedValue(new Error('ACP is still starting')),
      stop: firstStop,
      isSessionListSupported: () => false,
      listSessions: async () => {
        throw new Error('Session discovery is unavailable');
      },
      isSessionLoadSupported: () => false,
      loadSession: async () => {
        throw new Error('Session loading is unavailable');
      },
      isSessionPromptSupported: () => false,
      promptSession: async () => {
        throw new Error('Session prompting is unavailable');
      },
    };
    const replacement: AcpSessionLifecycle = {
      start: jest.fn<Promise<void>, []>().mockResolvedValue(),
      stop: jest.fn<Promise<void>, []>().mockResolvedValue(),
      isSessionListSupported: () => true,
      listSessions: async () => ({ sessions: [] }),
      isSessionLoadSupported: () => true,
      loadSession: async () => ({ sessionId: 'session', cwd: '/', messages: [], truncated: false }),
      isSessionPromptSupported: () => true,
      promptSession: async () => {},
    };
    const createAcpClient = jest
      .fn<AcpSessionLifecycle, [string]>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replacement);
    const runner = new DesktopBridgeRunner(
      {
        advertisedHost: '100.127.166.87',
        devinCliPath: '/usr/local/bin/devin',
      },
      {
        platform: 'windows',
        secretStore: new MemorySecretStore(),
        tlsIdentityGenerator: new OpenSslTlsIdentityGenerator({ validityDays: 1 }),
        qrRenderer: { render: (payload) => renderedPayloads.push(payload) },
        createListener: (options) => {
          const identity = tlsIdentityFromPem(options.tlsCertificatePem, options.tlsPrivateKeyPem);
          return {
            start: async () => ({
              host: '100.127.166.87',
              port: 45_831,
              certificateFingerprint: identity.certificateFingerprint,
            }),
            stop: async () => {},
          };
        },
        createAcpClient,
      },
    );

    await expect(runner.start()).resolves.toMatchObject({
      sessionDiscoveryEnabled: false,
      transportKind: 'tailscale_vpn',
    });
    expect(renderedPayloads).toHaveLength(1);
    expect(firstStop).toHaveBeenCalledTimes(1);
    await expect(runner.recoverSessionDiscovery()).resolves.toBe(true);
    expect(createAcpClient).toHaveBeenCalledTimes(2);
    await runner.stop();
  });
});
