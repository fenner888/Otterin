import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import { BotMailbox, MailboxAccessSameCreatorError, MailboxAccessUnavailableError } from '../../bridge/src/bot-mailbox';
import { mailboxPhoneStateSchema, maximumBotGrants } from '../../bridge/src/bot-mailbox-schema';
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
const legacyPhoneStateSchema = mailboxPhoneStateSchema.extend({
  accessRequests: z.array(z.object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    name: z.string().min(1).max(160),
    nameFromBot: z.boolean(),
    expiresAt: z.number().int().nonnegative(),
  }).strict()).max(10).optional(),
});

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
  const listSessions = jest.fn<ReturnType<SessionDiscoveryAdapter['listSessions']>, [unknown?]>(async () => ({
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
      return Response.json({ org_id: ORG, session_id: new URL(url).pathname.split('/').at(-2) });
    }
    const items = url.includes('/messages?') ? messages : sessions;
    return Response.json({ items, has_next_page: false });
  });
  const audit = jest.fn();
  const makeMailbox = (state = registry) => new BotMailbox(
    BRIDGE,
    state,
    adapter,
    handles,
    () => canApprove,
    audit,
    fetchCloud,
    () => now,
  );
  const mailbox = makeMailbox();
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
    restart: async () => {
      await mailbox.stop();
      return makeMailbox(await PersistentDeviceRegistry.open(repository));
    },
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

  it('does not poll without configuration and scans only for hello without live or retired routes', async () => {
    const f = await fixture();
    await f.mailbox.poll();
    expect(f.fetchCloud).not.toHaveBeenCalled();
    await f.mailbox.configure(f.credentials);
    f.fetchCloud.mockClear();
    await f.mailbox.poll();
    await f.mailbox.grant(f.grant);
    f.setTime(f.grant.expiresAt + 5 * 60_000);
    await f.mailbox.poll();
    expect(f.fetchCloud).toHaveBeenCalledTimes(2);
    expect(f.fetchCloud.mock.calls.every(([url]) => !url.includes('session_ids='))).toBe(true);
  });

  it('deduplicates authenticated hello messages, sanitizes display names, and grants only the chosen scope', async () => {
    const f = await fixture();
    await f.mailbox.configure(f.credentials);
    f.setSessions(f.session({ title: 'Mailbox title' }));
    const hello = (props: Record<string, unknown>, source = 'devin') => ({
      ...f.message('hello', {}, source),
      message: MARKER + JSON.stringify({ action: 'hello', ...props }),
    });
    f.setMessages(
      hello({ botId: 'bot-other', name: 'Fake' }, 'user'),
      hello({ botId: 'invalid' }),
      hello({ botId: 'bot-other', name: 'x'.repeat(81) }),
      hello({ botId: 'bot-other', extra: 'unexpected' }),
      f.message(),
      hello({ botId: 'bot-frankie', name: '  Fra\u202enkie  ' }),
      { ...hello({ botId: 'bot-other' }), event_id: 'other-event' },
    );
    await f.mailbox.refresh();
    const [request] = (await f.mailbox.publicView()).accessRequests;
    expect(request).toEqual({
      id: expect.any(String), name: 'Fra nkie', nameFromBot: true, expiresAt: NOW + 300_000,
      sessionSuffix: SESSION.slice(-8), checkedInAt: NOW, replacesGrant: false, creatorGroup: 0,
    });
    expect(f.replies).toEqual([MARKER + '{"result":"pending"}']);
    expect(f.listSessions).not.toHaveBeenCalled();
    expect(f.createSession).not.toHaveBeenCalled();
    const restarted = await f.restart();
    await restarted.poll();
    expect((await restarted.publicView()).accessRequests).toEqual([request]);
    const allow = {
      action: 'allow_access', requestId: request!.id,
      scope: { workspaceId: f.grant.workspaceId, durationDays: 1, status: true, start: false },
    } as const;
    await expect(restarted.phoneCommand(allow, 'phone')).rejects.toThrow();
    await restarted.accessCommand(allow);
    await expect(restarted.accessCommand(allow)).rejects.toThrow();
    expect((await restarted.publicView()).grants).toEqual([{
      botId: 'bot-frankie', userId: USER, cloudSessionId: SESSION, workspaceId: f.grant.workspaceId,
      status: true, start: false, expiresAt: NOW + 86_400_000, name: 'Fra nkie',
    }]);
    // Names survive a disk reload but never change the older strict phone wire format.
    expect((await restarted.view()).grants[0]).not.toHaveProperty('name');
    const reloaded = await f.restart();
    expect((await reloaded.publicView()).grants[0]?.name).toBe('Fra nkie');
    await reloaded.grant({ ...f.grant, botId: 'bot-frankie' });
    expect((await reloaded.publicView()).grants[0]?.name).toBe('Fra nkie');
    expect(f.replies).toEqual([MARKER + '{"result":"pending"}', MARKER + '{"result":"granted"}']);
  });

  it('keeps a second pending session from the same creator after phone Allow and desktop refresh', async () => {
    const f = await fixture();
    await f.mailbox.configure({ ...f.credentials, phoneManagement: true });
    const sessions = ['Amber', 'Birch', 'Cedar'].map((name) => ({
      name, sessionId: `devin-${name.toLowerCase()}`, botId: `bot-${name.toLowerCase()}`,
    }));
    const [amber, birch, cedar] = sessions;
    f.setSessions(f.session({ session_id: amber!.sessionId }), f.session({ session_id: birch!.sessionId }));
    const fetchCloud = f.fetchCloud.getMockImplementation()!;
    f.fetchCloud.mockImplementation(async (url, init) => {
      const session = sessions.find(({ sessionId }) => url.includes(`/${sessionId}/messages?`));
      if (!session) return fetchCloud(url, init);
      return Response.json({
        has_next_page: false,
        items: [{
          ...f.message(),
          created_at: NOW,
          message: MARKER + JSON.stringify({ action: 'hello', botId: session.botId, name: session.name }),
        }],
      });
    });
    const legacy = await f.mailbox.phoneCommand({ action: 'list' }, 'phone');
    expect(legacyPhoneStateSchema.parse(legacy).accessRequests).toHaveLength(2);
    const initial = await f.mailbox.phoneCommand({ action: 'list' }, 'phone', true);
    expect(legacyPhoneStateSchema.safeParse(initial).success).toBe(false);
    const connectorList = { version: 1, type: 'mailbox_list', accessRequestDetails: true } as const;
    expect(parseConnectorCommand(JSON.stringify(connectorList))).toEqual(connectorList);
    expect(initial.accessRequests?.map(({ name }) => name)).toEqual(['Amber', 'Birch']);
    expect(initial).not.toHaveProperty('hasSameCreatorAccessRequests');
    expect((await f.mailbox.publicView()).hasSameCreatorAccessRequests).toBe(true);
    const [amberRequest, birchRequest] = initial.accessRequests!;
    expect(initial.accessRequests?.map(({ creatorGroup }) => creatorGroup)).toEqual([0, 0]);
    const scope = { workspaceId: f.grant.workspaceId, durationDays: 1, status: true, start: false };
    await expect(f.mailbox.phoneCommand({
      action: 'allow_all_access', requestIds: [amberRequest!.id, birchRequest!.id], scope,
    }, 'phone')).rejects.toBeInstanceOf(MailboxAccessSameCreatorError);
    expect((await f.mailbox.publicView()).grants).toEqual([]);
    const allowed = await f.mailbox.phoneCommand({
      action: 'allow_access', requestId: amberRequest!.id, scope,
    }, 'phone', true);
    expect(allowed.grants.map(({ cloudSessionId }) => cloudSessionId)).toEqual([amber!.sessionId]);
    expect(allowed.accessRequests).toEqual([{ ...birchRequest, replacesGrant: true }]);
    expect((await f.mailbox.view()).accessRequests?.[0]).not.toHaveProperty('replacesGrant');
    expect(await f.mailbox.publicView()).toMatchObject({
      accessRequests: [{ ...birchRequest, replacesGrant: true }],
      hasSameCreatorAccessRequests: false,
    });

    f.setSessions(...sessions.map(({ sessionId }) => f.session({ session_id: sessionId })));
    const restarted = await f.restart();
    await restarted.refresh();
    expect((await restarted.publicView()).accessRequests.map(({ name }) => name)).toEqual(['Birch', 'Cedar']);
    await restarted.accessCommand({ action: 'dismiss_access', requestId: birchRequest!.id });
    await restarted.refresh();
    expect((await restarted.publicView()).accessRequests.map(({ name }) => name)).toEqual(['Cedar']);
    f.setTime(NOW + 300_000);
    await restarted.refresh();
    expect((await restarted.publicView()).accessRequests).toEqual([]);
    expect(f.fetchCloud.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [
      new URL(url).pathname.split('/').at(-2), JSON.parse(String(init?.body)).message,
    ])).toEqual([
      [amber!.sessionId, MARKER + '{"result":"pending"}'],
      [birch!.sessionId, MARKER + '{"result":"pending"}'],
      [amber!.sessionId, MARKER + '{"result":"granted"}'],
      [cedar!.sessionId, MARKER + '{"result":"pending"}'],
      [birch!.sessionId, MARKER + '{"result":"refused","reason":"dismissed"}'],
      [cedar!.sessionId, refusal('expired')],
    ]);
  });

  it('warns when a second hello would replace an active grant, then replaces it on Allow', async () => {
    const f = await fixture();
    await f.enable();
    const secondSession = 'devin-other-session';
    f.setSessions(f.session({ session_id: secondSession }));
    f.setMessages({
      ...f.message(),
      message: MARKER + '{"action":"hello","botId":"bot-second","name":"Amber"}',
    });
    await f.mailbox.refresh();
    const [request] = (await f.mailbox.publicView()).accessRequests;
    expect(request).toMatchObject({
      name: 'Amber', replacesGrant: true,
      sessionSuffix: secondSession.slice(-8), checkedInAt: NOW + 10_000,
    });
    expect(f.replies).toEqual([MARKER + '{"result":"pending"}']);
    await f.mailbox.accessCommand({
      action: 'allow_access', requestId: request!.id,
      scope: { workspaceId: f.grant.workspaceId, durationDays: 1, status: true, start: false },
    });
    expect((await f.mailbox.publicView()).grants).toEqual([
      expect.objectContaining({ userId: USER, cloudSessionId: secondSession, botId: 'bot-second' }),
    ]);
    expect(f.replies).toEqual([MARKER + '{"result":"pending"}', MARKER + '{"result":"granted"}']);
  });

  it.each(['desktop', 'phone'])('closes a matching pending check-in when saving a manual %s grant', async (client) => {
    const f = await fixture();
    await f.mailbox.configure({ ...f.credentials, phoneManagement: true });
    f.setSessions(f.session());
    f.setMessages(f.message('hello', { botId: 'bot-check-in', workspaceId: undefined }));
    await f.mailbox.refresh();
    expect((await f.mailbox.publicView()).accessRequests).toHaveLength(1);

    if (client === 'phone') {
      const { botId, userId, cloudSessionId, workspaceId, status, start } = f.grant;
      await f.mailbox.phoneCommand({
        action: 'grant', grant: { botId, userId, cloudSessionId, workspaceId, status, start, durationDays: 1 },
      }, 'phone');
    } else {
      await f.mailbox.grant(f.grant);
    }
    expect((await f.mailbox.publicView()).accessRequests).toEqual([]);
    const restarted = await f.restart();
    f.setTime(NOW + 300_000);
    await restarted.refresh();
    expect((await restarted.publicView()).grants).toContainEqual(expect.objectContaining({
      userId: USER, cloudSessionId: SESSION,
    }));
    expect(f.replies).toEqual([MARKER + '{"result":"pending"}']);
  });

  it('supports multiple requests, Dismiss, and phone Allow all without accepting stale decisions', async () => {
    const f = await fixture();
    await f.mailbox.configure({ ...f.credentials, phoneManagement: true });
    const sessionIds = ['devin-first', 'devin-second', 'devin-third', 'devin-fourth', 'devin-fifth'];
    f.setSessions(...sessionIds.map((session_id, i) =>
      f.session({ session_id, user_id: `creator-${i}`, title: `Title ${i}` }),
    ));
    const original = f.fetchCloud.getMockImplementation()!;
    f.fetchCloud.mockImplementation(async (url, init) => {
      const index = sessionIds.findIndex((session) => url.includes(`/${session}/messages?`));
      if (index < 0) return original(url, init);
      return Response.json({
        has_next_page: false,
        items: [{
          ...f.message(),
          created_at: NOW,
          message: MARKER + JSON.stringify({ action: 'hello', botId: `bot-${index}` }),
        }],
      });
    });
    const state = await f.mailbox.phoneCommand({ action: 'list' }, 'phone', true);
    expect((await f.mailbox.publicView()).hasSameCreatorAccessRequests).toBe(false);
    expect(state.accessRequests?.map(({ name, nameFromBot }) => [name, nameFromBot])).toEqual(
      sessionIds.map((_, i) => [`Title ${i}`, false]),
    );
    expect(state.accessRequests?.map(({ creatorGroup }) => creatorGroup)).toEqual([0, 1, 2, 3, 4]);
    const ids = state.accessRequests!.map(({ id }) => id);
    await f.mailbox.phoneCommand({ action: 'dismiss_access', requestId: ids[0]! }, 'phone');
    const allow = {
      action: 'allow_all_access', requestIds: ids.slice(1, 4),
      scope: { workspaceId: f.grant.workspaceId, durationDays: 1, status: true, start: false },
    } as const;
    await expect(f.mailbox.phoneCommand({ ...allow, requestIds: ids }, 'phone')).rejects.toThrow();
    const result = await f.mailbox.phoneCommand({ ...allow, requestIds: [...allow.requestIds] }, 'phone');
    expect(result.grants.map(({ botId }) => botId)).toEqual(['bot-1', 'bot-2', 'bot-3']);
    expect(result.accessRequests).toHaveLength(1);
    const restarted = await f.restart();
    await restarted.poll();
    f.setTime(NOW + 299_999);
    expect((await restarted.publicView()).accessRequests).toHaveLength(1);
    f.setTime(NOW + 300_000);
    await restarted.poll();
    expect((await restarted.publicView()).accessRequests).toEqual([]);
    await expect(restarted.accessCommand({
      action: 'dismiss_access', requestId: ids[4]!,
    })).rejects.toBeInstanceOf(MailboxAccessUnavailableError);
    await expect(restarted.accessCommand({
      action: 'allow_access', requestId: ids[4]!, scope: allow.scope,
    })).rejects.toBeInstanceOf(MailboxAccessUnavailableError);
    await restarted.stop();
    const afterExpiryRestart = await f.restart();
    await afterExpiryRestart.poll();
    expect(f.fetchCloud.mock.calls.filter(([, init]) =>
      init?.method === 'POST' && JSON.parse(String(init.body)).message === MARKER + '{"result":"granted"}',
    ).map(([url]) => new URL(url).pathname.split('/').at(-2)).sort()).toEqual(sessionIds.slice(1, 4).sort());
    expect(f.replies).toEqual([
      ...sessionIds.map(() => MARKER + '{"result":"pending"}'),
      MARKER + '{"result":"refused","reason":"dismissed"}',
      ...Array(3).fill(MARKER + '{"result":"granted"}'),
      refusal('expired'),
    ]);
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

  it('correlates a phone check with a Devin-authored command and publishes the real Connector result', async () => {
    const f = await fixture();
    await f.enable();
    f.setSessions(f.session({ title: 'Frankie' }));
    const view = await f.mailbox.mobileView('phone');
    expect(view.grants).toMatchObject([{ name: 'Frankie', workspaceName: 'workspace', status: true }]);
    const dispatch = await f.mailbox.requestStatus(view.grants[0]!.grantId, 'phone');
    expect(dispatch.status).toBe('waiting');
    if (dispatch.status !== 'waiting') throw new Error('Expected a nonce');
    const { nonce } = dispatch;
    expect(f.replies[0]).toContain(MARKER + JSON.stringify({ action: 'status', workspaceId: f.grant.workspaceId, nonce }));
    expect(f.mailbox.statusResult(nonce, 'other-phone')).toEqual({ status: 'failed', reason: 'request_unavailable' });
    f.setMessages(f.message('status', { nonce }, 'user'));
    await f.mailbox.poll();
    expect(f.listSessions).not.toHaveBeenCalled();
    f.setMessages(f.message('status', { nonce }));
    await f.mailbox.poll();
    await f.mailbox.poll();
    const result = { status: 'active', checkedAt: NOW + 10_000 };
    expect(f.listSessions).toHaveBeenCalledTimes(1);
    expect(f.createSession).not.toHaveBeenCalled();
    expect(f.replies[1]).toBe(MARKER + JSON.stringify({ result: 'workspace_status', nonce, ...result }));
    expect(f.mailbox.statusResult(nonce, 'phone')).toEqual(result);
    expect(f.fetchCloud.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) =>
      new URL(url).pathname.split('/').at(-2),
    )).toEqual([SESSION, SESSION]);
  });

  it.each([
    ['complete', undefined, undefined, false, 'idle'],
    ['closed session', undefined, { active: false, updatedAt: 0 }, true, 'idle'],
    ['unknown activity', undefined, undefined, true, 'failed'],
    ['repeating cursor', 'more', undefined, false, 'failed'],
  ] as const)('only reports idle when the listing is complete: %s', async (_label, nextCursor, activity, hasSession, status) => {
    const path = '/Users/tester/workspace';
    const f = await fixture(path);
    await f.enable();
    f.listSessions.mockResolvedValue({
      sessions: hasSession ? [{ sessionId: 'private-local-session', cwd: path, activity }] : [],
      nextCursor,
    });
    const { grants } = await f.mailbox.mobileView('phone');
    const dispatch = await f.mailbox.requestStatus(grants[0]!.grantId, 'phone');
    if (dispatch.status !== 'waiting') throw new Error('Expected a nonce');
    f.setMessages(f.message('status', { nonce: dispatch.nonce }));
    await f.mailbox.poll();
    expect(f.mailbox.statusResult(dispatch.nonce, 'phone')).toEqual(status === 'idle'
      ? { status, checkedAt: NOW + 10_000 }
      : { status, reason: 'incomplete' });
  });

  it.each(['timed_out', 'expired', 'revoked'] as const)('returns %s rather than status when access or request is no longer live', async (reason) => {
    const f = await fixture();
    await f.enable();
    const view = await f.mailbox.mobileView('phone');
    const dispatch = await f.mailbox.requestStatus(view.grants[0]!.grantId, 'phone');
    if (dispatch.status !== 'waiting') throw new Error('Expected a nonce');
    if (reason === 'revoked') await f.mailbox.revoke(USER);
    if (reason === 'expired') f.setTime(f.grant.expiresAt);
    if (reason === 'timed_out') f.setTime(NOW + 120_000);
    f.setMessages(f.message('status', { nonce: dispatch.nonce }));
    await f.mailbox.poll();
    expect(f.mailbox.statusResult(dispatch.nonce, 'phone')).toEqual({ status: 'failed', reason });
    expect(f.listSessions).not.toHaveBeenCalled();
    if (reason !== 'timed_out') expect((await f.mailbox.mobileView('phone')).grants).toEqual([]);
  });

  it('ignores untagged and wrong-organization sessions and only discovers hello in ungranted sessions', async () => {
    const f = await fixture();
    await f.enable();
    f.setSessions(
      f.session({ org_id: 'org-other' }),
      f.session({ tags: [] }),
      f.session({ session_id: 'devin-other' }),
    );
    f.setMessages(f.message());
    await f.mailbox.poll();
    expect(f.fetchCloud.mock.calls.filter(([url]) => url.includes('/messages?')).map(([url]) => url))
      .toEqual([expect.stringContaining('/devin-other/messages?')]);
    expect(f.listSessions).not.toHaveBeenCalled();
    expect(f.replies).toEqual([]);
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
