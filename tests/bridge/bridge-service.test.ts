import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';

import {
  AcpAutoApproveUnavailableError,
  AcpBusyError,
  AcpNotRunningError,
  AcpOperationError,
  type AcpLoadedSession,
  type AcpElicitationResponse,
  type AcpPendingElicitation,
  type AcpSessionActivity,
  type AcpSessionPage,
  type AcpSessionTurn,
} from '../../bridge/src/acp';
import { MailboxAccessSameCreatorError, MailboxAccessUnavailableError, type BotMailbox } from '../../bridge/src/bot-mailbox';
import type { DevinCreateOptions } from '../../bridge/src/devin-session-store';
import { FixedWindowRateLimiter } from '../../bridge/src/rate-limit';
import { InMemoryReplayGuard } from '../../bridge/src/replay';
import { RecoverableSessionDiscoveryAdapter } from '../../bridge/src/runner';
import { BridgeService, type SessionDiscoveryAdapter } from '../../bridge/src/service';
import { signingPayload, type DeviceStore } from '../../bridge/src/security';
import { SessionHandleRegistry } from '../../bridge/src/session-handles';
import { WorkspaceHandleRegistry } from '../../bridge/src/workspace-handles';
import {
  BRIDGE_PROTOCOL_VERSION,
  type BridgeMethod,
  type BridgePermission,
  type DeviceRecord,
  type SignedRequestEnvelope,
  sessionListBodySchema,
} from '../../bridge/src/schemas';

const NOW = 1_800_000_000_000;
const BRIDGE_ID = 'bridge_1234567890';
const DEVICE_ID = 'device_1234567890';

class FakeSessionAdapter implements SessionDiscoveryAdapter {
  supported = true;
  loadSupported = true;
  promptSupported = true;
  calls = 0;
  loadCalls = 0;
  page: AcpSessionPage = {
    sessions: [
      {
        sessionId: 'raw-private-session-id',
        cwd: '/Users/frank/Secret Project',
        additionalDirectories: ['/Users/frank/Private Library'],
        title: 'Private\nSession Title',
        updatedAt: '2026-07-10T12:00:00Z',
      },
    ],
    nextCursor: 'opaque-cursor',
  };
  pending: Promise<AcpSessionPage> | null = null;
  failure: Error | null = null;
  loaded: AcpLoadedSession = {
    sessionId: 'raw-private-session-id',
    cwd: '/Users/frank/Secret Project',
    messages: [
      { source: 'user', text: 'Please review this.' },
      { source: 'devin', text: 'The review is complete.' },
    ],
    truncated: false,
  };
  loadPending: Promise<AcpLoadedSession> | null = null;
  loadFailure: Error | null = null;
  activity: AcpSessionActivity | null = {
    active: true,
    kind: 'editing',
    label: 'Editing\nsrc/session.ts',
    updatedAt: NOW,
  };
  elicitationSupported = true;
  elicitation: AcpPendingElicitation | null = {
    id: `interaction_${'Q'.repeat(43)}`,
    sessionId: 'raw-private-session-id',
    message: 'Which implementation should I use?',
    title: 'Choose an approach',
    fields: [
      {
        key: 'approach',
        type: 'single_select',
        title: 'Approach',
        required: true,
        options: [
          { value: 'safe', label: 'Preserve the current API' },
          { value: 'migrate', label: 'Migrate the API' },
        ],
      },
    ],
    createdAt: NOW,
  };
  elicitationResponses: Array<{
    sessionId: string;
    interactionId: string;
    response: AcpElicitationResponse;
  }> = [];
  prompts: Array<{ sessionId: string; text: string; modelId?: string; autoApprove?: boolean }> = [];
  continuedSessionId: string | null = null;
  promptFailure: Error | null = null;
  createFailure: Error | null = null;
  cancelFailure: Error | null = null;
  cancelCalls: string[] = [];
  createSupported = true;
  createOptions: DevinCreateOptions = {
    workspaces: [{ path: '/Users/frank/Secret Project' }],
    models: [
      {
        id: 'gpt-5-6-sol-medium',
        name: 'GPT-5.6 Sol Medium Thinking',
        description: 'Recommended for coding',
        supportsImages: true,
        badge: 'new' as const,
        costTier: 'high' as const,
        costSummary: '$5 / MTok In · $30 / MTok Out',
        recent: true,
        recommended: true,
      },
    ],
    defaultModelId: 'gpt-5-6-sol-medium',
    catalogSource: 'live' as const,
  };
  createOptionRefreshes: boolean[] = [];
  creations: Array<{ cwd: string; modelId: string | null; text: string; autoApprove?: boolean }> = [];

  isSessionListSupported(): boolean {
    return this.supported;
  }

  async listSessions(_input?: unknown): Promise<AcpSessionPage> {
    this.calls += 1;
    if (this.failure) throw this.failure;
    if (this.pending) return this.pending;
    return this.page;
  }

  isSessionLoadSupported(): boolean {
    return this.loadSupported;
  }

  async loadSession(): Promise<AcpLoadedSession> {
    this.loadCalls += 1;
    if (this.loadFailure) throw this.loadFailure;
    if (this.loadPending) return this.loadPending;
    return this.loaded;
  }

  isSessionActivitySupported(): boolean {
    return true;
  }

  async getSessionActivity(): Promise<AcpSessionActivity | null> {
    return this.activity;
  }

  isSessionElicitationSupported(): boolean {
    return this.elicitationSupported;
  }

  getPendingElicitation(): AcpPendingElicitation | null {
    return this.elicitation;
  }

  respondToElicitation(
    sessionId: string,
    interactionId: string,
    response: AcpElicitationResponse,
  ): void {
    this.elicitationResponses.push({ sessionId, interactionId, response });
    this.elicitation = null;
  }

  getSessionTurn?: (sessionId: string) => AcpSessionTurn | null;

  isSessionPromptSupported(): boolean {
    return this.promptSupported;
  }

  async promptSession(
    sessionId: string,
    text: string,
    modelId?: string,
    autoApprove?: boolean,
  ): Promise<void | { continuedSessionId: string }> {
    this.prompts.push({
      sessionId,
      text,
      ...(modelId ? { modelId } : {}),
      ...(autoApprove !== undefined ? { autoApprove } : {}),
    });
    if (this.promptFailure) throw this.promptFailure;
    return this.continuedSessionId ? { continuedSessionId: this.continuedSessionId } : undefined;
  }

  isSessionCreateSupported(): boolean {
    return this.createSupported;
  }

  async listCreateOptions(forceRefresh = false) {
    this.createOptionRefreshes.push(forceRefresh);
    return this.createOptions;
  }

  async createSession(
    cwd: string,
    modelId: string | null,
    text: string,
    autoApprove?: boolean,
  ): Promise<string> {
    if (this.createFailure) throw this.createFailure;
    this.creations.push({
      cwd,
      modelId,
      text,
      ...(autoApprove !== undefined ? { autoApprove } : {}),
    });
    return 'raw-private-created-session-id';
  }

  isSessionCancelSupported(): boolean {
    return true;
  }

  isSessionAutoApproveSupported(): boolean {
    return true;
  }

  cancelSession(sessionId: string): void {
    this.cancelCalls.push(sessionId);
    if (this.cancelFailure) throw this.cancelFailure;
  }
}

describe('authenticated Desktop Bridge service', () => {
  const deviceKeys = generateKeyPairSync('ed25519');
  let device: DeviceRecord;
  let devices: DeviceStore;
  let adapter: FakeSessionAdapter;

  beforeEach(() => {
    device = {
      bridgeId: BRIDGE_ID,
      deviceId: DEVICE_ID,
      deviceName: 'Frank’s iPhone',
      publicKeySpki: deviceKeys.publicKey
        .export({ format: 'der', type: 'spki' })
        .toString('base64url'),
      status: 'active',
      pairedAt: NOW - 60_000,
      permissions: ['bridge:health', 'session:metadata:read'],
    };
    devices = { get: (deviceId) => (deviceId === DEVICE_ID ? device : undefined) };
    adapter = new FakeSessionAdapter();
  });

  function envelope(
    method: BridgeMethod,
    body: unknown,
    permissions?: BridgePermission[],
  ): SignedRequestEnvelope {
    if (permissions) device.permissions = permissions;
    const unsigned: Omit<SignedRequestEnvelope, 'signature'> = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      bridgeId: BRIDGE_ID,
      deviceId: DEVICE_ID,
      requestId: randomUUID(),
      issuedAt: NOW - 100,
      expiresAt: NOW + 10_000,
      nonce: randomBytes(24).toString('base64url'),
      method,
      body,
    };
    return {
      ...unsigned,
      signature: sign(
        null,
        Buffer.from(signingPayload(unsigned), 'utf8'),
        deviceKeys.privateKey,
      ).toString('base64url'),
    };
  }

  function service(overrides: Partial<ConstructorParameters<typeof BridgeService>[0]> = {}) {
    return new BridgeService({
      bridgeId: BRIDGE_ID,
      platform: 'macos',
      devices,
      replayGuard: new InMemoryReplayGuard(),
      rateLimiter: new FixedWindowRateLimiter(),
      sessionHandles: new SessionHandleRegistry(BRIDGE_ID, randomBytes(32)),
      workspaceHandles: new WorkspaceHandleRegistry(BRIDGE_ID, randomBytes(32)),
      sessions: adapter,
      ...overrides,
    });
  }

  const context = (peerKey = 'loopback-peer') => ({ peerKey, now: NOW });

  it('requires a signed phone with Start sessions permission before dispatching a mailbox command', async () => {
    const bridge = service();
    const list = { action: 'list' };
    expect((await bridge.handle(envelope('bot.mailbox', list), context())).status).toBe(404);
    const permissions = ['bridge:health', 'session:create'] as const;
    const invalid = envelope('bot.mailbox', { action: 'decide', requestId: 'invalid', approve: true }, [...permissions]);
    expect((await bridge.handle(invalid, context())).status).toBe(400);
    const signed = envelope('bot.mailbox', list);
    expect((await bridge.handle({ ...signed, body: { action: 'revoke', userId: 'other' } }, context())).status).toBe(404);
    expect((await bridge.handle(signed, context())).status).toBe(404);
  });

  it('discloses a mobile mailbox permission denial only to an authenticated phone', async () => {
    const mobileView = jest.fn().mockResolvedValue({
      configured: true, phoneManagement: false, tag: 'mailbox', grants: [], workspaces: [], pending: [],
    });
    const bridge = service({ mailbox: { mobileView } as unknown as BotMailbox });
    const list = { action: 'list' };
    const denied = envelope('bot.mailbox.mobile', list);
    expect(await bridge.handle(denied, context())).toEqual({
      status: 403, body: { error: 'permission_denied' },
    });
    expect(await bridge.handle({ ...denied, signature: 'invalid' }, context())).not.toMatchObject({ status: 403 });
    expect(mobileView).not.toHaveBeenCalled();
    const granted = envelope('bot.mailbox.mobile', list, ['bridge:health', 'session:create']);
    expect(await bridge.handle(granted, context())).toMatchObject({ status: 200, body: { configured: true } });
    expect(mobileView).toHaveBeenCalledWith(DEVICE_ID);
  });

  it.each([
    [new MailboxAccessUnavailableError(), 'mailbox_access_unavailable'],
    [new MailboxAccessSameCreatorError(), 'mailbox_access_same_creator'],
  ])('reports access decision failure %p as a mailbox conflict to the signed phone', async (error, code) => {
    const phoneCommand = jest.fn().mockRejectedValue(error);
    const bridge = service({ mailbox: { phoneCommand } as unknown as BotMailbox });
    const decision = { action: 'dismiss_access', requestId: 'a'.repeat(64) };
    expect(await bridge.handle(envelope(
      'bot.mailbox', decision, ['bridge:health', 'session:create'],
    ), context())).toEqual({ status: 409, body: { error: code } });
    expect(phoneCommand).toHaveBeenCalledWith(decision, DEVICE_ID);
  });

  it('accepts a signed phone request for access details without changing legacy mailbox requests', async () => {
    const view = { configured: true, phoneManagement: true, tag: 'mailbox', grants: [], workspaces: [], pending: [] };
    const phoneCommand = jest.fn().mockResolvedValue(view);
    const bridge = service({ mailbox: { phoneCommand } as unknown as BotMailbox });
    const command = { action: 'list' };
    expect(await bridge.handle(envelope(
      'bot.mailbox', { command, accessRequestDetails: true }, ['bridge:health', 'session:create'],
    ), context())).toEqual({ status: 200, body: view });
    expect(phoneCommand).toHaveBeenCalledWith(command, DEVICE_ID, true);
  });

  it('returns authenticated health with only enabled capabilities', async () => {
    const result = await service().handle(envelope('bridge.health', {}), context());

    expect(result).toEqual({
      status: 200,
      body: {
        protocolVersion: 2,
        status: 'ready',
        capabilities: {
          sessionList: true,
          sessionLoad: false,
          sessionPrompt: false,
        },
      },
    });
  });

  it('returns the authenticated connector platform without changing the QR contract', async () => {
    const result = await service({ platform: 'windows' }).handle(
      envelope('bridge.platform', {}),
      context(),
    );

    expect(result).toEqual({ status: 200, body: { platform: 'windows' } });
  });

  it('advertises structured question support through the additive feature handshake', async () => {
    await expect(service().handle(envelope('bridge.features', {}), context())).resolves.toEqual({
      status: 200,
      body: { sessionElicitation: true, activityTimeline: true },
    });

    const unavailable = new FakeSessionAdapter();
    unavailable.elicitationSupported = false;
    unavailable.loadSupported = false;
    await expect(
      service({ sessions: unavailable }).handle(envelope('bridge.features', {}), context()),
    ).resolves.toEqual({
      status: 200,
      body: { sessionElicitation: false, activityTimeline: false },
    });
  });

  it('returns the authenticated Connector version without changing the health contract', async () => {
    await expect(service().handle(envelope('bridge.version', {}), context())).resolves.toEqual({
      status: 200,
      body: { version: '0.1.24' },
    });
  });

  it('revokes the authenticated device through the server-authoritative registry', async () => {
    const revoke = jest.fn(async () => true);
    const bridge = service({ devices: { get: devices.get, revoke } });

    await expect(bridge.handle(envelope('device.revoke', {}), context())).resolves.toEqual({
      status: 200,
      body: { revoked: true },
    });
    expect(revoke).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('advertises and accepts prompting only for the authorized device and opaque handle', async () => {
    const bridge = service();
    const permissions: BridgePermission[] = [
      'bridge:health',
      'session:metadata:read',
      'session:content:read',
      'session:prompt:send',
    ];
    const health = await bridge.handle(envelope('bridge.health', {}, permissions), context());
    expect(health).toMatchObject({
      body: { capabilities: { sessionLoad: true, sessionPrompt: true } },
    });
    const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    await expect(
      bridge.handle(
        envelope(
          'session.prompt',
          {
            sessionId: handle,
            text: 'Continue the review.',
            modelId: 'gpt-5-6-sol-medium',
          },
          permissions,
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 200, body: { accepted: true } });
    expect(adapter.prompts).toEqual([
      {
        sessionId: 'raw-private-session-id',
        text: 'Continue the review.',
        modelId: 'gpt-5-6-sol-medium',
      },
    ]);
  });

  it('threads auto-approve and maps an unavailable mode to conflict', async () => {
    const bridge = service();
    const listed = await bridge.handle(
      envelope('session.list', {}, ['session:metadata:read']),
      context(),
    );
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    adapter.promptFailure = new AcpAutoApproveUnavailableError();

    await expect(
      bridge.handle(
        envelope(
          'session.prompt',
          { sessionId: handle, text: 'Continue.', autoApprove: true },
          ['session:prompt:send', 'session:auto-approve:configure'],
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 409, body: { error: 'auto_approve_unavailable' } });
    expect(adapter.prompts[0]).toMatchObject({ autoApprove: true });
  });

  it('requires a separate grant to enable auto-approve on follow-up prompts', async () => {
    const bridge = service();
    const listed = await bridge.handle(
      envelope('session.list', {}, ['session:metadata:read']),
      context(),
    );
    const sessionId = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;
    const body = { sessionId, text: 'Continue.', autoApprove: true };
    await expect(
      bridge.handle(envelope('session.prompt', body, ['session:prompt:send']), context()),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.prompts).toEqual([]);

    await expect(
      bridge.handle(
        envelope('session.prompt', { ...body, autoApprove: false }, ['session:prompt:send']),
        context(),
      ),
    ).resolves.toEqual({ status: 200, body: { accepted: true } });
    await expect(
      bridge.handle(
        envelope('session.prompt', body, [
          'session:prompt:send',
          'session:auto-approve:configure',
        ]),
        context(),
      ),
    ).resolves.toEqual({ status: 200, body: { accepted: true } });
    expect(adapter.prompts).toEqual([
      { sessionId: 'raw-private-session-id', text: 'Continue.', autoApprove: false },
      { sessionId: 'raw-private-session-id', text: 'Continue.', autoApprove: true },
    ]);
  });

  it('maps cancellation of an idle turn to conflict and conceals unknown handles', async () => {
    const bridge = service();
    const permissions: BridgePermission[] = ['session:metadata:read', 'session:prompt:send'];
    const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    adapter.cancelFailure = new AcpNotRunningError();

    await expect(
      bridge.handle(envelope('session.cancel', { sessionId: handle }, permissions), context()),
    ).resolves.toEqual({ status: 409, body: { error: 'conflict' } });
    await expect(
      bridge.handle(
        envelope('session.cancel', { sessionId: `local_${'Z'.repeat(43)}` }, permissions),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('reports a session lock when history must be loaded through ACP', async () => {
    const sessions = new RecoverableSessionDiscoveryAdapter();
    sessions.replace(adapter);
    adapter.loadFailure = new AcpOperationError('session_in_use', 'session load', -32015);
    const bridge = service({ sessions });
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;

    await expect(
      bridge.handle(envelope('session.load', { sessionId: handle }, ['session:content:read']), context()),
    ).resolves.toEqual({ status: 409, body: { error: 'session_in_use' } });
  });

  it('returns only an opaque handle when a locked session is continued', async () => {
    adapter.continuedSessionId = 'raw-private-continuation-id';
    const bridge = service();
    const permissions: BridgePermission[] = [
      'bridge:health',
      'session:metadata:read',
      'session:content:read',
      'session:prompt:send',
    ];
    const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    const result = await bridge.handle(
      envelope('session.prompt', { sessionId: handle, text: 'Continue.' }, permissions),
      context(),
    );

    expect(result).toMatchObject({
      status: 200,
      body: { accepted: true, sessionId: expect.stringMatching(/^local_[A-Za-z0-9_-]{43}$/) },
    });
    expect(JSON.stringify(result)).not.toContain('raw-private-continuation-id');
  });

  it.each(['supported', 'unsupported', 'history unavailable'] as const)(
    'reads a locked Windows session and handles %s continuation',
    async (scenario) => {
      const windowsSessions = new RecoverableSessionDiscoveryAdapter();
      const createContinuation = jest.fn(async () => {
        if (scenario === 'unsupported') throw new Error('ACP does not support embedded context');
        return 'raw-private-continuation-id';
      });
      Object.assign(adapter, { createContinuation });
      windowsSessions.replace(adapter);
      const loadSession = jest.fn(async () => adapter.loaded);
      windowsSessions.setHistory({
        start: async () => {},
        stop: async () => {},
        isSessionLoadSupported: () => true,
        loadSession,
      });
      adapter.loadFailure = new AcpOperationError('session_in_use', 'session load', -32015);
      const bridge = service({ platform: 'windows', sessions: windowsSessions });
      const permissions: BridgePermission[] = [
        'session:metadata:read',
        'session:content:read',
        'session:prompt:send',
      ];
      const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
      const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

      await expect(
        bridge.handle(envelope('session.load', { sessionId: handle }, permissions), context()),
      ).resolves.toMatchObject({ status: 200 });
      expect(adapter.loadCalls).toBe(0);
      if (scenario === 'history unavailable') {
        loadSession.mockRejectedValueOnce(new Error('The reviewed store is unavailable'));
      }
      const body = { sessionId: handle, text: 'Continue.' };
      const response = await bridge.handle(envelope('session.prompt', body, permissions), context());
      if (scenario === 'supported') {
        expect(response).toEqual({
          status: 200,
          body: { accepted: true, sessionId: expect.stringMatching(/^local_[A-Za-z0-9_-]{43}$/) },
        });
      } else {
        expect(response).toEqual({ status: 409, body: { error: 'session_in_use' } });
      }
      expect(adapter.loadCalls).toBe(1);
      expect(adapter.prompts).toEqual([]);
      if (scenario === 'history unavailable') {
        expect(createContinuation).not.toHaveBeenCalled();
      } else {
        expect(createContinuation).toHaveBeenCalledTimes(1);
        expect(createContinuation).toHaveBeenCalledWith(
          adapter.loaded.cwd,
          expect.stringContaining('## Devin\n\nThe review is complete.'),
          body.text,
          undefined,
          undefined,
          NOW + 15_000,
          adapter.loaded.sessionId,
        );
      }

      adapter.loadFailure = null;
      await expect(
        bridge.handle(envelope('session.prompt', body, permissions), context()),
      ).resolves.toEqual({ status: 200, body: { accepted: true } });
      expect(adapter.prompts).toEqual([{ sessionId: adapter.loaded.sessionId, text: body.text }]);
    },
  );

  it('returns a minimized conflict when ACP is finishing the previous prompt', async () => {
    adapter.promptFailure = new AcpBusyError();
    const bridge = service();
    const permissions: BridgePermission[] = ['session:metadata:read', 'session:prompt:send'];
    const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    const result = await bridge.handle(
      envelope('session.prompt', { sessionId: handle, text: 'Continue.' }, permissions),
      context(),
    );

    expect(result).toEqual({ status: 409, body: { error: 'conflict' } });
    expect(JSON.stringify(result)).not.toContain('ACP');
  });

  it('returns opaque, namespaced, minimized session metadata by default', async () => {
    const bridge = service();
    const first = await bridge.handle(envelope('session.list', {}), context());
    const second = await bridge.handle(envelope('session.list', {}), context());

    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      sessions: [
        {
          id: expect.stringMatching(/^local_[A-Za-z0-9_-]{43}$/),
          origin: 'computer',
          workspaceName: 'Secret Project',
          hasTitle: true,
          updatedAt: '2026-07-10T12:00:00Z',
        },
      ],
      nextCursor: 'opaque-cursor',
    });
    const serialized = JSON.stringify(first.body);
    expect(serialized).not.toContain('raw-private-session-id');
    expect(serialized).not.toContain('/Users/frank');
    expect(serialized).not.toContain('Private Library');
    expect(serialized).not.toContain('Private Session Title');
    expect((first.body as { sessions: Array<{ id: string }> }).sessions[0]?.id).toBe(
      (second.body as { sessions: Array<{ id: string }> }).sessions[0]?.id,
    );
  });

  it('reveals a sanitized title only with the content grant', async () => {
    const result = await service().handle(
      envelope('session.list', {}, [
        'bridge:health',
        'session:metadata:read',
        'session:content:read',
      ]),
      context(),
    );

    expect(result).toMatchObject({
      status: 200,
      body: { sessions: [{ title: 'Private Session Title' }] },
    });
  });

  it('returns 404 before dispatch when the device lacks the required grant', async () => {
    const result = await service().handle(
      envelope('session.list', {}, ['bridge:health']),
      context(),
    );

    expect(result).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.calls).toBe(0);
  });

  it('returns only opaque workspace handles and sanitized local model metadata', async () => {
    const result = await service().handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );

    expect(result).toEqual({
      status: 200,
      body: {
        workspaces: [
          {
            id: expect.stringMatching(/^workspace_[A-Za-z0-9_-]{43}$/),
            name: 'Secret Project',
          },
        ],
        models: [
          {
            id: 'gpt-5-6-sol-medium',
            name: 'GPT-5.6 Sol Medium Thinking',
            description: 'Recommended for coding',
            supportsImages: true,
            badge: 'new',
            costTier: 'high',
            costSummary: '$5 / MTok In · $30 / MTok Out',
            recent: true,
            recommended: true,
          },
        ],
        defaultModelId: 'gpt-5-6-sol-medium',
        catalogSource: 'live',
      },
    });
    expect(JSON.stringify(result)).not.toContain('/Users/frank');
    expect(adapter.createOptionRefreshes).toEqual([false]);
  });

  it('propagates a validated forced model-catalog refresh to the local ACP adapter', async () => {
    const result = await service().handle(
      envelope('session.create_options', { refresh: true }, ['session:metadata:read']),
      context(),
    );

    expect(result).toMatchObject({
      status: 200,
      body: {
        defaultModelId: 'gpt-5-6-sol-medium',
        catalogSource: 'live',
      },
    });
    expect(adapter.createOptionRefreshes).toEqual([true]);
  });

  it('delivers more than 200 validated model variants without truncation', async () => {
    adapter.createOptions.models = Array.from({ length: 385 }, (_, index) => ({
      id: `model-${index}`,
      name: `Model ${index}`,
      recent: false,
      recommended: index === 0,
    }));
    adapter.createOptions.defaultModelId = 'model-0';
    const result = await service().handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );
    expect(result.status).toBe(200);
    expect((result.body as { models: unknown[] }).models).toHaveLength(385);
  });

  it('fits 816 model variants while retaining every model ID in catalog order', async () => {
    const models = Array.from({ length: 816 }, (_, index) => ({
      id: `model-${index}`,
      name: `Model ${index}`,
      description: 'd'.repeat(400),
      costSummary: 'c'.repeat(180),
      recent: index === 814 || index === 815,
      recommended: index === 0,
    }));
    adapter.createOptions.models = models;
    adapter.createOptions.defaultModelId = 'model-0';

    const result = await service().handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );

    expect(result.status).toBe(200);
    const responseBody = result.body as {
      models: Array<{ id: string; description?: string; recommended: boolean }>;
      defaultModelId: string | null;
    };
    const serializedBytes = Buffer.byteLength(JSON.stringify(result.body), 'utf8');
    process.stdout.write(`816-model serialized response: ${serializedBytes} bytes\n`);
    expect(serializedBytes).toBeLessThanOrEqual(192 * 1024);
    expect(responseBody.models.map((model) => model.id)).toEqual(
      models.map((model) => model.id),
    );
    expect(responseBody.models.every((model) => model.description === undefined)).toBe(true);
    expect(responseBody.models.find((model) => model.id === responseBody.defaultModelId))
      .toMatchObject({ recommended: true });
  });

  it('fits 1000 long-named models while preserving priority models and catalog order', async () => {
    const recentIds = new Set(['model-900', 'model-999']);
    const models = Array.from({ length: 1_000 }, (_, index) => ({
      id: `model-${index}`,
      name: 'm'.repeat(160),
      description: 'd'.repeat(160),
      costSummary: 'c'.repeat(200),
      recent: recentIds.has(`model-${index}`),
      recommended: index === 0,
    }));
    adapter.createOptions.models = models;
    adapter.createOptions.defaultModelId = 'model-0';

    const result = await service().handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );

    expect(result.status).toBe(200);
    const responseBody = result.body as {
      models: Array<{ id: string; recent: boolean; recommended: boolean }>;
      defaultModelId: string | null;
    };
    const serializedBytes = Buffer.byteLength(JSON.stringify(result.body), 'utf8');
    expect(serializedBytes).toBeLessThanOrEqual(192 * 1024);
    const keptIds = new Set(responseBody.models.map((model) => model.id));
    expect(responseBody.models.map((model) => model.id)).toEqual(
      models.filter((model) => keptIds.has(model.id)).map((model) => model.id),
    );
    expect(responseBody.models.find((model) => model.id === 'model-0'))
      .toMatchObject({ recommended: true });
    expect(responseBody.models.filter((model) => model.recent).map((model) => model.id)).toEqual([
      'model-900',
      'model-999',
    ]);
    const allNonPriorityIds = models
      .filter((model) => !model.recent && !model.recommended)
      .map((model) => model.id);
    const keptNonPriorityIds = responseBody.models
      .filter((model) => !model.recent && !model.recommended)
      .map((model) => model.id);
    expect(keptNonPriorityIds).toEqual(
      allNonPriorityIds.slice(0, keptNonPriorityIds.length),
    );
  });

  it('trims trailing recent models when the priority catalog alone exceeds the budget', async () => {
    const models = Array.from({ length: 1_000 }, (_, index) => ({
      id: `model-${index}`,
      name: 'm'.repeat(160),
      description: 'd'.repeat(160),
      costSummary: 'c'.repeat(200),
      recent: index < 990,
      recommended: index === 0,
    }));
    adapter.createOptions.models = models;
    adapter.createOptions.defaultModelId = 'model-0';

    const result = await service().handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );

    expect(result.status).toBe(200);
    const responseBody = result.body as {
      models: Array<{ id: string; recent: boolean; recommended: boolean }>;
      defaultModelId: string | null;
    };
    expect(Buffer.byteLength(JSON.stringify(result.body), 'utf8')).toBeLessThanOrEqual(192 * 1024);
    expect(responseBody.models[0]?.id).toBe('model-0');
    expect(responseBody.models[0]?.recommended).toBe(true);
    expect(responseBody.models.length).toBeLessThan(models.length);
    expect(responseBody.models.map((model) => model.id)).toEqual(
      models.slice(0, responseBody.models.length).map((model) => model.id),
    );
    expect(responseBody.models.every((model) => model.recent || model.recommended)).toBe(true);
  });

  it('keeps workspace discovery and default-model creation usable without a model catalog', async () => {
    adapter.createOptions = {
      workspaces: [{ path: 'C:\\Users\\tester\\project' }],
      models: [],
      defaultModelId: null,
      catalogSource: 'recent',
    };
    const bridge = service({ platform: 'windows' });
    const options = await bridge.handle(
      envelope('session.create_options', { refresh: true }, ['session:metadata:read']),
      context(),
    );

    expect(options).toEqual({
      status: 200,
      body: {
        workspaces: [
          {
            id: expect.stringMatching(/^workspace_[A-Za-z0-9_-]{43}$/),
            name: 'project',
          },
        ],
        models: [],
        defaultModelId: null,
        catalogSource: 'recent',
      },
    });
    const workspaceId = (options.body as { workspaces: Array<{ id: string }> }).workspaces[0]?.id;

    await expect(
      bridge.handle(
        envelope(
          'session.create',
          { workspaceId, modelId: null, text: "Use Devin's default model." },
          ['session:create'],
        ),
        context(),
      ),
    ).resolves.toMatchObject({
      status: 200,
      body: { accepted: true, sessionId: expect.stringMatching(/^local_[A-Za-z0-9_-]{43}$/) },
    });
    expect(adapter.creations).toEqual([
      {
        cwd: 'C:\\Users\\tester\\project',
        modelId: null,
        text: "Use Devin's default model.",
      },
    ]);
  });

  it('rejects malformed model-catalog refresh input before dispatch', async () => {
    const result = await service().handle(
      envelope('session.create_options', { refresh: 'yes' }, ['session:metadata:read']),
      context(),
    );

    expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
    expect(adapter.createOptionRefreshes).toEqual([]);
  });

  it('creates a local session only with the separate create grant and validated options', async () => {
    const bridge = service();
    const options = await bridge.handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );
    const workspaceId = (options.body as { workspaces: Array<{ id: string }> }).workspaces[0]?.id;
    const body = { workspaceId, modelId: 'gpt-5-6-sol-medium', text: 'Build this safely.' };

    await expect(
      bridge.handle(envelope('session.create', body, ['session:metadata:read']), context()),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    const created = await bridge.handle(
      envelope('session.create', body, ['session:create']),
      context(),
    );

    expect(created).toMatchObject({
      status: 200,
      body: { accepted: true, sessionId: expect.stringMatching(/^local_[A-Za-z0-9_-]{43}$/) },
    });
    expect(adapter.creations).toEqual([
      {
        cwd: '/Users/frank/Secret Project',
        modelId: 'gpt-5-6-sol-medium',
        text: 'Build this safely.',
      },
    ]);
    expect(JSON.stringify(created)).not.toContain('raw-private-created-session-id');
  });

  it('maps unavailable auto-approve mode during session creation', async () => {
    const bridge = service();
    const options = await bridge.handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );
    const workspaceId = (options.body as { workspaces: Array<{ id: string }> }).workspaces[0]?.id;
    adapter.createFailure = new AcpAutoApproveUnavailableError();

    await expect(
      bridge.handle(
        envelope(
          'session.create',
          { workspaceId, modelId: null, text: 'Start.', autoApprove: true },
          ['session:create', 'session:auto-approve:configure'],
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 409, body: { error: 'auto_approve_unavailable' } });
  });

  it('requires a separate grant to enable auto-approve on creation', async () => {
    const bridge = service();
    const options = await bridge.handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );
    const workspaceId = (options.body as { workspaces: Array<{ id: string }> }).workspaces[0]?.id;
    const body = { workspaceId, modelId: null, text: 'Start.', autoApprove: true };
    await expect(
      bridge.handle(envelope('session.create', body, ['session:create']), context()),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.creations).toEqual([]);

    await expect(
      bridge.handle(
        envelope('session.create', { ...body, autoApprove: false }, ['session:create']),
        context(),
      ),
    ).resolves.toMatchObject({ status: 200, body: { accepted: true } });
    await expect(
      bridge.handle(
        envelope('session.create', body, ['session:create', 'session:auto-approve:configure']),
        context(),
      ),
    ).resolves.toMatchObject({ status: 200, body: { accepted: true } });
    expect(adapter.creations).toEqual([
      { cwd: '/Users/frank/Secret Project', modelId: null, text: 'Start.', autoApprove: false },
      { cwd: '/Users/frank/Secret Project', modelId: null, text: 'Start.', autoApprove: true },
    ]);
  });

  it('conceals stale workspace and model selections with 404 before ACP creation', async () => {
    const bridge = service();
    const options = await bridge.handle(
      envelope('session.create_options', {}, ['session:metadata:read']),
      context(),
    );
    const workspaceId = (options.body as { workspaces: Array<{ id: string }> }).workspaces[0]?.id;
    adapter.createOptions.models = [];

    await expect(
      bridge.handle(
        envelope(
          'session.create',
          { workspaceId, modelId: 'gpt-5-6-sol-medium', text: 'Do not dispatch.' },
          ['session:create'],
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    await expect(
      bridge.handle(
        envelope(
          'session.create',
          {
            workspaceId: `workspace_${'A'.repeat(43)}`,
            modelId: null,
            text: 'Do not dispatch.',
          },
          ['session:create'],
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.creations).toEqual([]);
  });

  it('loads only a previously listed opaque handle and minimizes replay content', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;

    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, [
        'bridge:health',
        'session:metadata:read',
        'session:content:read',
      ]),
      context(),
    );

    expect(result).toEqual({
      status: 200,
      body: {
        session: { id: handle, origin: 'computer', workspaceName: 'Secret Project' },
        messages: [
          { sequence: 1, source: 'user', text: 'Please review this.' },
          { sequence: 2, source: 'devin', text: 'The review is complete.' },
        ],
        truncated: false,
      },
    });
    expect(adapter.loadCalls).toBe(1);
    expect(JSON.stringify(result)).not.toContain('raw-private-session-id');
    expect(JSON.stringify(result)).not.toContain('/Users/frank');
  });

  it('omits empty replay entries and keeps message sequences contiguous', async () => {
    adapter.loaded.messages = [
      { source: 'user', text: 'Please review this.' },
      { source: 'devin', text: '' },
      { source: 'devin', text: '   ' },
      { source: 'devin', text: 'The review is complete.' },
    ];
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;

    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );

    expect(result).toEqual({
      status: 200,
      body: {
        session: { id: handle, origin: 'computer', workspaceName: 'Secret Project' },
        messages: [
          { sequence: 1, source: 'user', text: 'Please review this.' },
          { sequence: 2, source: 'devin', text: 'The review is complete.' },
        ],
        truncated: false,
      },
    });
  });

  it('conceals missing permission, unknown handles, and denied session scopes with 404', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    await expect(
      bridge.handle(envelope('session.load', { sessionId: handle }), context()),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    await expect(
      bridge.handle(
        envelope('session.load', { sessionId: `local_${'U'.repeat(43)}` }, [
          'session:content:read',
        ]),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    device.allowedSessionIds = [`local_${'D'.repeat(43)}`];
    await expect(
      bridge.handle(
        envelope('session.load', { sessionId: handle }, ['session:content:read']),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.loadCalls).toBe(0);
  });

  it('returns minimized live activity only for an authorized listed session', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    await expect(
      bridge.handle(
        envelope('session.activity', { sessionId: handle }, ['session:content:read']),
        context(),
      ),
    ).resolves.toEqual({
      status: 200,
      body: {
        active: true,
        kind: 'editing',
        label: 'Editing src/session.ts',
        updatedAt: NOW,
      },
    });
    await expect(
      bridge.handle(
        envelope('session.activity', { sessionId: handle }, ['bridge:health']),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    await expect(
      bridge.handle(
        envelope('session.activity', { sessionId: `local_${'U'.repeat(43)}` }, [
          'session:content:read',
        ]),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('returns and answers only the current validated session question', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    const readPermissions: BridgePermission[] = ['session:content:read'];

    await expect(
      bridge.handle(
        envelope('session.elicitation', { sessionId: handle }, readPermissions),
        context(),
      ),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        interaction: {
          id: `interaction_${'Q'.repeat(43)}`,
          message: 'Which implementation should I use?',
          fields: [{ key: 'approach', type: 'single_select' }],
        },
      },
    });
    const responsePermissions: BridgePermission[] = ['session:prompt:send'];
    await expect(
      bridge.handle(
        envelope(
          'session.elicitation.respond',
          {
            sessionId: handle,
            interactionId: `interaction_${'Q'.repeat(43)}`,
            action: 'accept',
            content: { approach: 'safe' },
          },
          responsePermissions,
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 200, body: { accepted: true } });
    expect(adapter.elicitationResponses).toEqual([
      {
        sessionId: 'raw-private-session-id',
        interactionId: `interaction_${'Q'.repeat(43)}`,
        response: { action: 'accept', content: { approach: 'safe' } },
      },
    ]);

    await expect(
      bridge.handle(
        envelope(
          'session.elicitation.respond',
          {
            sessionId: handle,
            interactionId: `interaction_${'Q'.repeat(43)}`,
            action: 'decline',
          },
          responsePermissions,
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('conceals session questions without the exact read or response permission', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    await expect(
      bridge.handle(
        envelope('session.elicitation', { sessionId: handle }, ['bridge:health']),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
    await expect(
      bridge.handle(
        envelope(
          'session.elicitation.respond',
          {
            sessionId: handle,
            interactionId: `interaction_${'Q'.repeat(43)}`,
            action: 'decline',
          },
          ['session:content:read'],
        ),
        context(),
      ),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('allows only one ACP session-load operation at a time', async () => {
    let resolveLoad: ((loaded: AcpLoadedSession) => void) | undefined;
    adapter.loadPending = new Promise((resolve) => {
      resolveLoad = resolve;
    });
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    const permissions: BridgePermission[] = ['session:content:read'];
    const first = bridge.handle(
      envelope('session.load', { sessionId: handle }, permissions),
      context('peer-one'),
    );
    await Promise.resolve();

    await expect(
      bridge.handle(
        envelope('session.load', { sessionId: handle }, permissions),
        context('peer-two'),
      ),
    ).resolves.toEqual({ status: 429, body: { error: 'busy' } });
    resolveLoad?.(adapter.loaded);
    await expect(first).resolves.toMatchObject({ status: 200 });
  });

  it('bounds escaped replay content below the local response limit and reports truncation', async () => {
    adapter.loaded.messages = [{ source: 'devin', text: '\\'.repeat(100_000) }];
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );

    expect(result).toMatchObject({ status: 200, body: { truncated: true } });
    expect(Buffer.byteLength(JSON.stringify(result.body), 'utf8')).toBeLessThanOrEqual(192 * 1024);
  });

  it('returns a generic availability error for invalid or failed session loads', async () => {
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';
    adapter.loaded = { ...adapter.loaded, sessionId: 'wrong-raw-session-id' };

    const mismatch = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );
    expect(mismatch).toEqual({ status: 503, body: { error: 'temporarily_unavailable' } });
    adapter.loaded = { ...adapter.loaded, sessionId: 'raw-private-session-id' };
    adapter.loadFailure = new Error('/private/path and raw ACP details');
    const failed = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );
    expect(failed).toEqual({ status: 503, body: { error: 'temporarily_unavailable' } });
    expect(JSON.stringify(failed)).not.toContain('/private/path');
  });

  it('rate-limits session history reads independently from write operations', async () => {
    const bridge = service({ sessionLoadLimit: 1, mutationLimit: 10, windowMs: 60_000 });
    const permissions: BridgePermission[] = [
      'bridge:health',
      'session:metadata:read',
      'session:content:read',
    ];
    const listed = await bridge.handle(envelope('session.list', {}, permissions), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    await expect(
      bridge.handle(envelope('session.load', { sessionId: handle }, permissions), context()),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      bridge.handle(envelope('session.load', { sessionId: handle }, permissions), context()),
    ).resolves.toEqual({ status: 429, body: { error: 'rate_limited' } });
  });

  it('limits session listings separately from cursor continuation pages', async () => {
    const pages = new Map<string | undefined, AcpSessionPage>([
      [undefined, { sessions: adapter.page.sessions, nextCursor: 'cursor-one' }],
      ['cursor-one', { sessions: adapter.page.sessions, nextCursor: 'cursor-two' }],
      ['cursor-two', { sessions: adapter.page.sessions }],
    ]);
    adapter.listSessions = async (input?: unknown) => {
      adapter.calls += 1;
      const cursor = sessionListBodySchema.parse(input).cursor;
      const page = pages.get(cursor);
      if (!page) throw new Error('Unexpected session list cursor.');
      return page;
    };
    const bridge = service({ sessionListLimit: 2, windowMs: 60_000 });
    const listThreePages = async () => {
      const statuses: number[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
        const result = await bridge.handle(
          envelope('session.list', cursor ? { cursor } : {}),
          context(),
        );
        statuses.push(result.status);
        cursor = (result.body as { nextCursor?: string }).nextCursor;
      }
      return { statuses, cursor };
    };

    const firstListing = await listThreePages();
    const secondListing = await listThreePages();

    expect(firstListing).toEqual({ statuses: [200, 200, 200], cursor: undefined });
    expect(secondListing).toEqual({ statuses: [200, 200, 200], cursor: undefined });
    await expect(
      bridge.handle(envelope('session.list', {}), context()),
    ).resolves.toEqual({ status: 429, body: { error: 'rate_limited' } });
    expect(adapter.calls).toBe(6);
  });

  it('rate-limits continuation pages separately while allowing a first page', async () => {
    const bridge = service({ sessionListContinuationLimit: 2, windowMs: 60_000 });
    const continuation = () =>
      bridge.handle(envelope('session.list', { cursor: 'opaque-cursor' }), context());

    await expect(continuation()).resolves.toMatchObject({ status: 200 });
    await expect(continuation()).resolves.toMatchObject({ status: 200 });
    await expect(continuation()).resolves.toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    });
    await expect(bridge.handle(envelope('session.list', {}), context())).resolves.toMatchObject({
      status: 200,
    });
  });

  it('rate-limits malformed requests by transport peer before authentication', async () => {
    const bridge = service({ peerLimit: 2, windowMs: 60_000 });

    await expect(bridge.handle({}, context())).resolves.toMatchObject({ status: 400 });
    await expect(bridge.handle({}, context())).resolves.toMatchObject({ status: 400 });
    await expect(bridge.handle({}, context())).resolves.toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    });
  });

  it('allows only one ACP session-list operation at a time', async () => {
    let resolvePage: ((page: AcpSessionPage) => void) | undefined;
    adapter.pending = new Promise((resolve) => {
      resolvePage = resolve;
    });
    const bridge = service();
    const first = bridge.handle(envelope('session.list', {}), context('peer-one'));
    await Promise.resolve();

    await expect(bridge.handle(envelope('session.list', {}), context('peer-two'))).resolves.toEqual(
      { status: 429, body: { error: 'busy' } },
    );
    resolvePage?.(adapter.page);
    await expect(first).resolves.toMatchObject({ status: 200 });
  });

  it('returns a generic availability error without leaking adapter failures', async () => {
    adapter.failure = new Error('/private/path and raw session details');

    const result = await service().handle(envelope('session.list', {}), context());
    expect(result).toEqual({ status: 503, body: { error: 'temporarily_unavailable' } });
    expect(JSON.stringify(result)).not.toContain('/private/path');
  });

  it('includes validated activity entries with remapped sequences on session.load', async () => {
    adapter.loaded = {
      sessionId: 'raw-private-session-id',
      cwd: '/Users/frank/Secret Project',
      messages: [
        { source: 'devin', text: '' },
        { source: 'user', text: 'Please review this.' },
        { source: 'devin', text: 'Done.' },
      ],
      truncated: false,
      activity: [
        {
          id: 'thought_1',
          afterSequence: 1,
          kind: 'thought',
          status: 'completed',
          title: 'Thought',
          detail: { type: 'text', text: 'private reasoning is attached but not dropped' },
          truncated: false,
        },
        {
          id: 'tool_abc',
          afterSequence: 3,
          kind: 'tool',
          toolKind: 'read',
          status: 'completed',
          title: 'Read file',
          paths: ['notes.txt'],
          truncated: false,
        },
      ],
    };
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;

    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );

    expect(result).toMatchObject({
      status: 200,
      body: {
        messages: [
          { sequence: 1, source: 'user', text: 'Please review this.' },
          { sequence: 2, source: 'devin', text: 'Done.' },
        ],
        activity: [
          { id: 'thought_1', afterSequence: 0 },
          { id: 'tool_abc', afterSequence: 2, paths: ['notes.txt'] },
        ],
      },
    });
  });

  it('trims oversized activity detail before dropping messages on session.load', async () => {
    const detail = { type: 'text' as const, text: 'd'.repeat(15 * 1024) };
    adapter.loaded = {
      sessionId: 'raw-private-session-id',
      cwd: '/Users/frank/Secret Project',
      messages: [
        { source: 'user', text: 'Please review this.' },
        { source: 'devin', text: 'Done.' },
      ],
      truncated: false,
      activity: Array.from({ length: 20 }, (_, index) => ({
        id: `tool_big_${index}`,
        afterSequence: 1,
        kind: 'tool' as const,
        toolKind: 'read' as const,
        status: 'completed' as const,
        title: `Read file ${index}`,
        detail,
        truncated: false,
      })),
    };
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;

    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );

    expect(result.status).toBe(200);
    const body = result.body as {
      messages: unknown[];
      activity: Array<{ detail?: unknown; truncated: boolean }>;
      truncated: boolean;
    };
    expect(body.messages).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(body), 'utf8')).toBeLessThanOrEqual(192 * 1024);
    expect(
      body.activity.filter((entry) => entry.detail !== undefined).length,
    ).toBeLessThan(20);
    expect(body.activity.some((entry) => entry.truncated)).toBe(true);
  });

  it('rejects activity entries with unsafe titles or absolute paths through the schema', async () => {
    adapter.loaded = {
      ...adapter.loaded,
      activity: [
        {
          id: 'tool_bad',
          afterSequence: 1,
          kind: 'tool',
          status: 'completed',
          title: 'x'.repeat(600),
          truncated: false,
        },
      ],
    };
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id;
    const result = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context(),
    );
    expect(result).toEqual({ status: 503, body: { error: 'temporarily_unavailable' } });

    adapter.loaded = {
      ...adapter.loaded,
      activity: [
        {
          id: 'tool_abs',
          afterSequence: 1,
          kind: 'tool',
          status: 'completed',
          title: 'Read file',
          paths: ['/Users/frank/secret.txt'],
          truncated: false,
        },
      ],
    };
    const second = await bridge.handle(
      envelope('session.load', { sessionId: handle }, ['session:content:read']),
      context('loopback-peer-2'),
    );
    expect(second).toEqual({ status: 503, body: { error: 'temporarily_unavailable' } });
  });

  it('includes the live turn on session.activity only when the adapter exposes one', async () => {
    adapter.getSessionTurn = () => ({
      startedAt: NOW - 500,
      reply: 'Working on it.',
      replyTruncated: false,
      activity: [
        {
          id: 'tool_live',
          afterSequence: 0,
          kind: 'tool',
          toolKind: 'execute',
          status: 'running',
          title: 'Ran tests',
          truncated: false,
        },
      ],
    });
    const bridge = service();
    const listed = await bridge.handle(envelope('session.list', {}), context());
    const handle = (listed.body as { sessions: Array<{ id: string }> }).sessions[0]?.id ?? '';

    const withTurn = await bridge.handle(
      envelope('session.activity', { sessionId: handle }, ['session:content:read']),
      context(),
    );
    expect(withTurn).toMatchObject({
      status: 200,
      body: {
        active: true,
        turn: {
          startedAt: NOW - 500,
          reply: 'Working on it.',
          activity: [{ id: 'tool_live', toolKind: 'execute' }],
        },
      },
    });

    adapter.getSessionTurn = undefined;
    const withoutTurn = await bridge.handle(
      envelope('session.activity', { sessionId: handle }, ['session:content:read']),
      context('loopback-peer-2'),
    );
    expect(withoutTurn.status).toBe(200);
    expect((withoutTurn.body as { turn?: unknown }).turn).toBeUndefined();
  });

  it('passes per-session activity through session.list items', async () => {
    adapter.page = {
      sessions: [
        {
          sessionId: 'raw-private-session-id',
          cwd: '/Users/frank/Secret Project',
          activity: { active: true, kind: 'executing', updatedAt: NOW },
        },
      ],
    };
    const result = await service().handle(envelope('session.list', {}), context());
    expect(result).toMatchObject({
      status: 200,
      body: { sessions: [{ activity: { active: true, kind: 'executing', updatedAt: NOW } }] },
    });
  });

  it('keeps schema-reserved mutation methods disabled', async () => {
    const result = await service().handle(
      envelope('session.prompt', { sessionId: 'local_existing', text: 'Do work' }, [
        'session:prompt:send',
      ]),
      context(),
    );

    expect(result).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(adapter.calls).toBe(0);
  });
});

describe('bridge rate limits and session handles', () => {
  it('isolates rate-limit keys and resets expired windows', () => {
    const limiter = new FixedWindowRateLimiter(2);
    const rule = { limit: 1, windowMs: 1_000 };

    expect(limiter.consume('peer-one', rule, NOW)).toBe(true);
    expect(limiter.consume('peer-one', rule, NOW + 1)).toBe(false);
    expect(limiter.consume('peer-two', rule, NOW + 1)).toBe(true);
    expect(limiter.consume('peer-one', rule, NOW + 1_000)).toBe(true);
  });

  it('resolves only registered, unexpired opaque handles', () => {
    const registry = new SessionHandleRegistry(BRIDGE_ID, randomBytes(32), 60_000, 2);
    const handle = registry.register('raw-session-id', NOW);

    expect(handle).toMatch(/^local_[A-Za-z0-9_-]{43}$/);
    expect(registry.register('raw-session-id', NOW + 1)).toBe(handle);
    expect(registry.resolve(handle, NOW + 2)).toBe('raw-session-id');
    expect(registry.resolve(`local_${'A'.repeat(43)}`, NOW + 2)).toBeNull();
    expect(registry.resolve(handle, NOW + 60_001)).toBeNull();
  });

  it('clears session mappings and zeroizes access on destroy', () => {
    const registry = new SessionHandleRegistry(BRIDGE_ID, randomBytes(32));
    const handle = registry.register('raw-session-id', NOW);

    registry.destroy();
    expect(registry.resolve(handle, NOW)).toBeNull();
    expect(() => registry.register('another-session', NOW)).toThrow('destroyed');
  });

  it('resolves only registered, unexpired opaque workspace handles', () => {
    const registry = new WorkspaceHandleRegistry(BRIDGE_ID, randomBytes(32), 60_000, 2);
    const handle = registry.register('/Users/frank/Secret Project', NOW);

    expect(handle).toMatch(/^workspace_[A-Za-z0-9_-]{43}$/);
    expect(registry.register('/Users/frank/Secret Project', NOW + 1)).toBe(handle);
    expect(registry.resolve(handle, NOW + 2)).toBe('/Users/frank/Secret Project');
    expect(registry.resolve(`workspace_${'A'.repeat(43)}`, NOW + 2)).toBeNull();
    expect(registry.resolve(handle, NOW + 60_001)).toBeNull();
    registry.destroy();
    expect(registry.resolve(handle, NOW)).toBeNull();
  });

  it('registers opaque handles for absolute Windows workspace paths', () => {
    const registry = new WorkspaceHandleRegistry(BRIDGE_ID, randomBytes(32), 60_000, 2);
    const path = String.raw`C:\Users\tester\Secret Project`;
    const handle = registry.register(path, NOW);

    expect(handle).toMatch(/^workspace_[A-Za-z0-9_-]{43}$/);
    expect(registry.resolve(handle, NOW + 1)).toBe(path);
  });
});
