import { randomBytes } from 'node:crypto';

import { BotMailbox } from '../../bridge/src/bot-mailbox';
import { maximumBotGrants } from '../../bridge/src/bot-mailbox-schema';
import { encodeConnectorEvent, parseConnectorCommand } from '../../bridge/src/connector-ipc';
import type { SessionDiscoveryAdapter } from '../../bridge/src/service';
import { DesktopBridgeStateRepository, PersistentDeviceRegistry } from '../../bridge/src/state';
import { WorkspaceHandleRegistry } from '../../bridge/src/workspace-handles';

const BRIDGE = 'bridge_1234567890';
const SESSION = 'devin-test-session';
const USER = 'service-user-test';
const ORG = 'org-test';
const PAT = ['cog', 'fake_mailbox'].join('_');
const NOW = 1_800_000_000_000;
const MARKER = 'OTTERIN_MAILBOX_V1 ';
const refusal = (reason: string) => MARKER + JSON.stringify({ result: 'refused', reason });

async function fixture(path = '/Users/tester/workspace') {
  let stored: string | null = null;
  let now = NOW;
  let canApprove = true;
  let beforeWrite: (() => Promise<void>) | undefined;
  const repository = new DesktopBridgeStateRepository({
    get: async () => stored,
    set: async (state) => {
      await beforeWrite?.();
      stored = state;
    },
    delete: async () => {
      stored = null;
    },
  });
  const registry = await PersistentDeviceRegistry.open(repository);
  const handles = new WorkspaceHandleRegistry(BRIDGE, randomBytes(32));
  const workspaceId = handles.register(path, NOW);
  let workspacePaths = [path];
  const listSessions = jest.fn(async () => ({
    sessions: [
      {
        sessionId: 'private-local-session',
        title: 'private title',
        cwd: path,
        activity: { active: true, updatedAt: now },
      },
    ],
  }));
  const createSession = jest.fn(async () => 'private-created-session');
  const adapter = {
    isSessionListSupported: () => true,
    listSessions,
    isSessionLoadSupported: () => false,
    loadSession: jest.fn(),
    isSessionPromptSupported: () => false,
    promptSession: jest.fn(),
    isSessionCreateSupported: () => true,
    listCreateOptions: async () => ({
      workspaces: workspacePaths.map((item) => ({ path: item })),
      models: [],
    }),
    createSession,
  } satisfies SessionDiscoveryAdapter;
  let sessions: unknown[] = [];
  let messages: unknown[] = [];
  const replies: string[] = [];
  const fetchCloud = jest.fn(async (url: string, init?: RequestInit) => {
    expect(url.startsWith('https://api.devin.ai/v3/organizations/')).toBe(true);
    expect(init?.redirect).toBe('error');
    if (url.endsWith('?first=1')) {
      return url.includes(`/${ORG}/`)
        ? Response.json({ items: [], has_next_page: false })
        : new Response(null, { status: 403 });
    }
    if (init?.method === 'POST') {
      replies.push((JSON.parse(String(init.body)) as { message: string }).message);
      return Response.json({ org_id: ORG, session_id: SESSION });
    }
    const items = url.includes('/messages?') ? messages : sessions;
    return Response.json({ items, has_next_page: false });
  });
  const audit = jest.fn();
  const mailbox = new BotMailbox(
    BRIDGE,
    registry,
    adapter,
    handles,
    () => canApprove,
    audit,
    fetchCloud,
    () => now,
  );
  const credentials = { orgId: ORG, pat: PAT, phoneManagement: false };
  const grant = {
    botId: 'bot-test',
    userId: USER,
    cloudSessionId: SESSION,
    workspaceId,
    status: true,
    start: true,
    expiresAt: NOW + 10 * 60_000,
  };
  function session(change: Record<string, unknown> = {}) {
    return { session_id: SESSION, org_id: ORG, user_id: USER, tags: [mailbox.tag], ...change };
  }
  function message(action = 'status', change: Record<string, unknown> = {}, source = 'devin') {
    return {
      event_id: 'event-1',
      source,
      created_at: now,
      message: MARKER + JSON.stringify({ action, workspaceId, ...change }),
    };
  }
  async function enable() {
    await mailbox.configure(credentials);
    fetchCloud.mockClear();
    await mailbox.grant(grant);
    now += 10_000;
    sessions = [session()];
  }
  return {
    mailbox,
    registry,
    onWrite: (hook?: () => Promise<void>) => {
      beforeWrite = hook;
    },
    setWorkspaces: (paths: string[]) => {
      workspacePaths = paths;
    },
    repository,
    credentials,
    grant,
    enable,
    session,
    message,
    setMessages: (...value: unknown[]) => {
      messages = value;
    },
    setSessions: (...value: unknown[]) => {
      sessions = value;
    },
    setTime: (value: number) => {
      now = value;
    },
    revokePhone: () => {
      canApprove = false;
    },
    audit,
    createSession,
    fetchCloud,
    listSessions,
    replies,
    adapter,
  };
}

describe('shared Bot mailbox', () => {
  it('prunes expired grants before enforcing capacity and identity uniqueness', async () => {
    const f = await fixture();
    await f.enable();
    for (let index = 1; index < maximumBotGrants; index++) {
      await f.mailbox.grant({
        ...f.grant,
        botId: `bot-${index}`,
        userId: `user-${index}`,
        cloudSessionId: `devin-${index}`,
      });
    }
    const replacement = {
      ...f.grant,
      userId: 'service-user-replacement',
      expiresAt: f.grant.expiresAt + 60_000,
    };
    await expect(f.mailbox.grant(replacement)).rejects.toThrow('Could not save grant');
    f.setTime(f.grant.expiresAt);
    await f.mailbox.grant(replacement);
    expect((await f.mailbox.view()).grants).toEqual([replacement]);
  });

  it('resolves a granted workspace beyond the visible options', async () => {
    const path = '/Users/tester/workspace';
    const f = await fixture(path);
    await f.enable();
    const recent = Array.from({ length: 25 }, (_, index) => `/Users/tester/recent-${index}`);
    f.setWorkspaces([...recent, path]);
    expect((await f.mailbox.view()).workspaces).toHaveLength(25);
    f.setMessages(f.message());
    await f.mailbox.poll();
    expect(f.listSessions).toHaveBeenCalledTimes(1);
  });

  it('records a posted workspace denial and does not repeat it when the message page has no end cursor', async () => {
    const path = '/Users/tester/workspace';
    const f = await fixture(path);
    await f.enable();
    f.setWorkspaces([]);
    const request = f.message();
    f.setMessages(request);
    await f.mailbox.poll();
    expect(f.replies).toEqual([
      'Otterin: request denied because the granted workspace is unavailable.',
    ]);
    expect((await f.repository.loadOrCreate()).mailbox?.processed).toHaveLength(1);
    await f.mailbox.poll();
    expect(f.replies).toHaveLength(1);
    expect(f.listSessions).not.toHaveBeenCalled();

    f.setWorkspaces([path]);
    f.setMessages(request, { ...request, event_id: 'event-2' });
    await f.mailbox.poll();
    expect(f.replies).toHaveLength(2);
    expect(f.listSessions).toHaveBeenCalledTimes(1);
  });

  it('does not record a workspace denial when the reply fails', async () => {
    const f = await fixture();
    await f.enable();
    f.setWorkspaces([]);
    f.setMessages(f.message());
    const fetchCloud = f.fetchCloud.getMockImplementation()!;
    f.fetchCloud.mockImplementation(async (url, init) =>
      init?.method === 'POST' ? new Response(null, { status: 503 }) : fetchCloud(url, init),
    );
    await f.mailbox.poll();
    expect(f.audit).toHaveBeenCalledWith('reply_failed');
    expect(f.registry.mailboxState().processed).toEqual([]);
  });

  it('drains in-flight protected writes and forbids new writes after stop', async () => {
    const f = await fixture();
    await f.enable();
    let unblock!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.onWrite(
      () =>
        new Promise<void>((resolve) => {
          unblock = resolve;
          started();
        }),
    );
    const revocation = f.mailbox.revoke(USER);
    await writing;
    let stopped = false;
    const stop = f.mailbox.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    unblock();
    await Promise.all([stop, revocation]);
    f.onWrite();
    await f.repository.reset();
    await expect(f.mailbox.configure(f.credentials)).rejects.toThrow('Mailbox stopped');
    expect((await f.repository.loadOrCreate()).mailbox).toBeUndefined();
  });

  it('does not poll without configuration or a live or recently retired route', async () => {
    const f = await fixture();
    await f.mailbox.poll();
    await f.mailbox.configure(f.credentials);
    f.fetchCloud.mockClear();
    await f.mailbox.poll();
    await f.mailbox.grant(f.grant);
    f.setTime(f.grant.expiresAt + 5 * 60_000);
    await f.mailbox.poll();
    expect(f.fetchCloud).not.toHaveBeenCalled();
  });

  it.each(['/Users/tester/workspace', 'C:\\Users\\tester\\workspace'])(
    'authorizes scoped Devin status without returning session content in %s',
    async (path) => {
      const f = await fixture(path);
      await f.enable();
      f.setMessages(f.message());
      await f.mailbox.poll();
      await f.mailbox.poll();
      expect(f.listSessions).toHaveBeenCalledTimes(1);
      expect(f.adapter.loadSession).not.toHaveBeenCalled();
      expect(f.createSession).not.toHaveBeenCalled();
      expect(f.replies).toEqual(['Otterin status: active sessions in the granted workspace.']);
      expect(f.audit).toHaveBeenCalledWith('status_returned');
      expect(await f.repository.loadOrCreate()).toMatchObject({
        mailbox: { credentials: f.credentials, grants: [f.grant] },
      });
      const { pending, ...view } = await f.mailbox.view();
      expect(pending).toEqual([]);
      const encoded = encodeConnectorEvent({ version: 1, type: 'mailbox', mailbox: view });
      expect(encoded).not.toContain(PAT);
      expect(encoded).not.toContain(path);
      expect(
        parseConnectorCommand(
          JSON.stringify({ version: 1, type: 'mailbox_grant', grant: f.grant }),
        ),
      ).toMatchObject({ type: 'mailbox_grant', grant: f.grant });
    },
  );

  it('refuses out-of-scope actions and workspaces once, but ignores malformed payloads and chatter', async () => {
    const f = await fixture();
    await f.enable();
    await f.mailbox.grant({ ...f.grant, start: false });
    f.setTime(NOW + 20_000);
    f.setMessages(
      f.message('status', {}, 'user'),
      { ...f.message('status', { workspaceId: `workspace_${'Z'.repeat(43)}` }), event_id: 'workspace' },
      f.message('status', { sessionId: 'arbitrary-local-session' }),
      { ...f.message('start', { prompt: 'start outside grant' }), event_id: 'action' },
      { ...f.message(), message: MARKER + 'not JSON' },
      { ...f.message(), created_at: NOW - 1 },
      { ...f.message(), message: 'Non-mailbox chatter' },
      { ...f.message(), message: refusal('out_of_scope') },
    );
    await f.mailbox.poll();
    await f.mailbox.poll();
    expect(f.listSessions).not.toHaveBeenCalled();
    expect(f.createSession).not.toHaveBeenCalled();
    expect(f.replies).toEqual([refusal('out_of_scope'), refusal('out_of_scope')]);
    expect(f.audit.mock.calls.filter(([event]) => event === 'refused_out_of_scope')).toHaveLength(2);
    expect((await f.mailbox.view()).pending).toEqual([]);
    f.setMessages({ ...f.message(), source: 'other' });
    await expect(f.mailbox.poll()).rejects.toThrow();
    expect(f.listSessions).not.toHaveBeenCalled();
  });

  it('ignores untagged, wrong-organization and wrong-session sessions', async () => {
    const f = await fixture();
    await f.enable();
    f.setSessions(
      f.session({ org_id: 'org-other' }),
      f.session({ tags: [] }),
      f.session({ session_id: 'devin-other' }),
    );
    await f.mailbox.poll();
    expect(f.fetchCloud).toHaveBeenCalledTimes(1);
    expect(f.listSessions).not.toHaveBeenCalled();
  });

  it('refuses an unmapped creator only in an explicitly monitored session', async () => {
    const f = await fixture();
    await f.enable();
    f.setSessions(f.session({ user_id: 'user-other', bot_id: f.grant.botId }));
    f.setMessages(f.message());
    await f.mailbox.poll();
    await f.mailbox.poll();
    expect(f.replies).toEqual([refusal('unknown_bot')]);
    expect(f.audit).toHaveBeenCalledWith('refused_unknown_bot');
    expect(f.listSessions).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'expired'] as const)(
    'refuses new requests on a recently %s route without running them',
    async (reason) => {
      const f = await fixture();
      await f.enable();
      if (reason === 'revoked') await f.mailbox.revoke(USER);
      if (reason === 'expired') f.setTime(f.grant.expiresAt);
      f.setMessages(f.message('start', { prompt: 'Do not run' }));
      await f.mailbox.poll();
      await f.mailbox.poll();
      expect(f.replies).toEqual([refusal(reason)]);
      expect(f.audit).toHaveBeenCalledWith(`refused_${reason}`);
      expect((await f.mailbox.view()).pending).toEqual([]);
      expect(f.createSession).not.toHaveBeenCalled();
    },
  );

  it('audits once and does not retry a refused request when posting fails', async () => {
    const f = await fixture();
    await f.enable();
    await f.mailbox.revoke(USER);
    const fetchCloud = f.fetchCloud.getMockImplementation()!;
    f.fetchCloud.mockImplementation(async (url, init) =>
      init?.method === 'POST' ? new Response(null, { status: 503 }) : fetchCloud(url, init),
    );
    f.setMessages(f.message());
    await f.mailbox.poll();
    await f.mailbox.poll();
    expect(f.audit.mock.calls.filter(([event]) => event === 'refused_revoked')).toHaveLength(1);
    expect(f.audit).toHaveBeenCalledWith('reply_failed');
    expect(f.fetchCloud.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('posts a claimed refusal while a concurrent grant edit is saving', async () => {
    const f = await fixture();
    await f.enable();
    await f.mailbox.grant({ ...f.grant, start: false });
    f.setTime(NOW + 20_000);
    f.setMessages(f.message('start', { prompt: 'Do not run' }));

    let releaseClaim!: () => void;
    const claimWriting = new Promise<void>((started) => {
      f.onWrite(() => new Promise<void>((resolve) => {
        releaseClaim = resolve;
        started();
      }));
    });
    const poll = f.mailbox.poll();
    await claimWriting;

    let releaseEdit!: () => void;
    const editCanFinish = new Promise<void>((resolve) => { releaseEdit = resolve; });
    f.onWrite(() => editCanFinish);
    const edit = f.mailbox.revoke(USER);
    releaseClaim();
    try {
      await poll;
      expect(f.replies).toEqual([refusal('out_of_scope')]);
    } finally {
      releaseEdit();
      await edit;
    }

    await f.mailbox.poll();
    expect(f.replies).toEqual([refusal('out_of_scope')]);
  });

  it('requires the paired phone to approve a start and dispatches once with auto-approval off', async () => {
    const f = await fixture();
    await f.enable();
    f.setMessages(f.message('start', { prompt: 'Do a local task' }));
    await f.mailbox.poll();
    expect(f.createSession).not.toHaveBeenCalled();
    const [request] = (await f.mailbox.view()).pending;
    expect(request).toMatchObject({ botId: 'bot-test', prompt: 'Do a local task' });
    const command = { action: 'decide', requestId: request!.id, approve: true } as const;
    await f.mailbox.phoneCommand(command, 'phone');
    expect(f.createSession).toHaveBeenCalledWith(
      '/Users/tester/workspace',
      null,
      'Do a local task',
      false,
    );
    await expect(f.mailbox.phoneCommand(command, 'phone')).rejects.toThrow();
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.replies).toEqual(['Otterin: approved local session started.']);
  });

  it.each(['revoke', 'expiry', 'phone'])(
    'drops or refuses queued starts after %s',
    async (reason) => {
      const f = await fixture();
      await f.enable();
      f.setMessages(f.message('start', { prompt: 'Do not run' }));
      await f.mailbox.poll();
      const [request] = (await f.mailbox.view()).pending;
      expect(request).toBeDefined();
      if (reason === 'revoke') await f.mailbox.revoke(USER);
      if (reason === 'expiry') f.setTime(f.grant.expiresAt);
      if (reason === 'phone') f.revokePhone();
      await expect(
        f.mailbox.phoneCommand(
          { action: 'decide', requestId: request!.id, approve: true },
          'phone',
        ),
      ).rejects.toThrow();
      if (reason !== 'phone') {
        expect((await f.mailbox.view()).pending).toEqual([]);
        await f.mailbox.poll();
        await f.mailbox.poll();
        const code = reason === 'revoke' ? 'revoked' : 'expired';
        expect(f.replies).toEqual([refusal(code)]);
        expect(f.audit).toHaveBeenCalledWith(`refused_${code}`);
      }
      expect(f.createSession).not.toHaveBeenCalled();
    },
  );

  it('refuses a queued start as expired when saving another grant prunes its grant', async () => {
    const f = await fixture();
    await f.enable();
    const expiresAt = NOW + 60_000;
    await f.mailbox.grant({ ...f.grant, expiresAt });
    f.setTime(NOW + 20_000);
    f.setMessages(f.message('start', { prompt: 'Do not run' }));
    await f.mailbox.poll();
    expect((await f.mailbox.view()).pending).toHaveLength(1);

    f.setTime(expiresAt);
    await f.mailbox.grant({
      ...f.grant,
      botId: 'bot-other',
      userId: 'service-user-other',
      cloudSessionId: 'devin-other',
    });

    expect(f.replies).toEqual([refusal('expired')]);
    expect(f.audit).toHaveBeenCalledWith('refused_expired');
    expect((await f.mailbox.view()).pending).toEqual([]);
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('requires the desktop opt-in for phone grant edits and clears state on disconnect', async () => {
    const f = await fixture();
    await f.enable();
    await expect(
      f.mailbox.phoneCommand({ action: 'revoke', userId: USER }, 'phone'),
    ).rejects.toThrow();
    await f.mailbox.configure({ ...f.credentials, phoneManagement: true });
    await f.mailbox.phoneCommand({ action: 'revoke', userId: USER }, 'phone');
    const { botId, userId, cloudSessionId, workspaceId, status, start } = f.grant;
    f.setTime(NOW + 12 * 60 * 60_000);
    const view = await f.mailbox.phoneCommand(
      {
        action: 'grant',
        grant: { botId, userId, cloudSessionId, workspaceId, status, start, durationDays: 2 },
      },
      'phone',
    );
    expect(view.grants[0]?.expiresAt).toBe(NOW + 60 * 60 * 60_000);
    await f.mailbox.disconnect();
    expect(f.registry.mailboxState()).toEqual({ grants: [], processed: [] });
    expect((await f.mailbox.view()).configured).toBe(false);
  });

  it('preserves existing credentials and grants when a replacement organization fails validation', async () => {
    const f = await fixture();
    await f.enable();
    await expect(f.mailbox.configure({ ...f.credentials, orgId: 'org-typo' })).rejects.toThrow(
      'Mailbox request failed',
    );
    expect(f.registry.mailboxState()).toMatchObject({
      credentials: f.credentials,
      grants: [f.grant],
    });
  });
});
