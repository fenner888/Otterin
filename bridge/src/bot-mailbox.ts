import { createHash, randomUUID } from 'node:crypto';
import { win32, posix } from 'node:path';
import { z } from 'zod';

import {
  botGrantInputSchema,
  mailboxCredentialsSchema,
  mailboxAccessReplySchema,
  mailboxHelloSchema,
  mailboxStatusNonceSchema,
  mailboxWorkspaceSchema,
  maximumBotAccessRequests,
  maximumBotGrants,
  type BotGrantInput,
  type MailboxAccessCommand,
  type MailboxAccessRequest,
  type MailboxAccessReply,
  type MailboxAudit,
  type MailboxPhoneCommand,
  type MailboxPhoneState,
  type MailboxMobileState,
  type MailboxStatusFailure,
  type MailboxStatusResult,
  type MailboxState,
} from './bot-mailbox-schema';
import { safeDisplayText } from './safe-text';
import { mailboxRefusalSchema } from './schemas';
import type { SessionDiscoveryAdapter } from './service';
import type { WorkspaceHandleRegistry } from './workspace-handles';

const freshnessMs = 5 * 60_000;
const pollIntervalMs = 20_000;
const dayMs = 24 * 60 * 60_000;
const maximumGrantMs = 30 * dayMs;
const maximumReplyBytes = 4 * 1024 * 1024;
const marker = 'OTTERIN_MAILBOX_V1 ';
const statusWaitMs = 90_000;
const maximumStatusChecks = 50;
const maximumStatusPages = 10;
export class MailboxAccessUnavailableError extends Error {}
export class MailboxAccessSameCreatorError extends Error {}

const cloudId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cloudSession = z.object({
  session_id: cloudId,
  user_id: cloudId.nullish(),
  title: z.string().nullish(),
  is_archived: z.boolean().optional(),
  org_id: cloudId.nullish(),
  tags: z.array(z.string()).max(100),
});
const cloudMessage = z.object({
  event_id: z.string().min(1).max(256),
  source: z.enum(['devin', 'user']),
  created_at: z.number().int().nonnegative(),
  message: z.string(),
});
const workspace = { workspaceId: mailboxWorkspaceSchema };
const botRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), ...workspace, nonce: mailboxStatusNonceSchema.optional() }).strict(),
  z
    .object({
      action: z.literal('start'),
      ...workspace,
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .refine((value) =>
          [...value].every(
            (character) =>
              character === '\n' ||
              character === '\t' ||
              (character.charCodeAt(0) >= 32 &&
                !/[\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(character)),
          ),
        ),
    })
    .strict(),
]);
const pageFields = {
  has_next_page: z.boolean(),
  end_cursor: z.string().min(1).max(4096).nullish(),
};
const sessionPage = z.object({ ...pageFields, items: z.array(cloudSession).max(25) });
const messagePage = z.object({ ...pageFields, items: z.array(cloudMessage).max(25) });
type StatusCheck = {
  deviceId: string;
  grant: MailboxState['grants'][number];
  requestedAt: number;
  configurationRevision: number;
  armed: boolean;
  processing?: boolean;
  result?: MailboxStatusResult;
};

function statusFailure(reason: MailboxStatusFailure): MailboxStatusResult {
  return { status: 'failed', reason };
}

interface Registry {
  mailboxState(): MailboxState;
  updateMailbox(change: (current: MailboxState) => MailboxState | undefined): Promise<boolean>;
  flushWrites(): Promise<void>;
}

type Pending = MailboxPhoneState['pending'][number] & {
  userId: string;
  sessionId: string;
  workspaceId: string;
  grantRevision: string;
  grantExpiresAt: number;
};
type RefusalReason = z.infer<typeof mailboxRefusalSchema>['reason'];
type RetiredRoute = NonNullable<MailboxState['retiredRoutes']>[number];
function knownSession(state: MailboxState, sessionId: string, now: number) {
  return state.grants.some((grant) =>
    grant.expiresAt + freshnessMs > now && grant.cloudSessionId === sessionId,
  ) || state.retiredRoutes?.some((route) =>
    route.until > now && route.cloudSessionId === sessionId,
  );
}

function pendingAccess(state: MailboxState, now: number) {
  return (state.accessRequests ?? []).filter(({ outcome, expiresAt }) =>
    outcome === 'pending' && expiresAt > now,
  );
}

function withGrant(state: MailboxState, grant: BotGrantInput, now: number) {
  // Display metadata only. Authority still comes from the authenticated route and approved scope.
  const matchesRoute = (entry: { botId: string; userId: string; cloudSessionId: string }) =>
    entry.botId === grant.botId && entry.userId === grant.userId && entry.cloudSessionId === grant.cloudSessionId;
  const name = pendingAccess(state, now).find(matchesRoute)?.name ?? state.grants.find(matchesRoute)?.name;
  const other = state.grants.filter((entry) => entry.expiresAt > now && entry.userId !== grant.userId);
  if (other.length >= maximumBotGrants || other.some((entry) =>
    entry.botId === grant.botId || entry.cloudSessionId === grant.cloudSessionId,
  )) return;
  return {
    ...state,
    grants: [...other, { ...grant, ...(name ? { name } : {}), grantedAt: now, revision: randomUUID() }],
    retiredRoutes: retainRoutes(state, state.grants.filter((entry) => !other.includes(entry)), now),
  };
}

function retainRoutes(state: MailboxState, removed: MailboxState['grants'], now: number) {
  const routes = new Map<string, RetiredRoute>();
  for (const route of state.retiredRoutes ?? []) {
    if (route.until > now) routes.set(JSON.stringify([route.cloudSessionId, route.userId]), route);
  }
  for (const { cloudSessionId, userId, expiresAt } of removed) {
    const until = Math.min(expiresAt, now) + freshnessMs;
    if (until <= now) continue;
    routes.set(JSON.stringify([cloudSessionId, userId]), {
      cloudSessionId, userId, until, reason: expiresAt <= now ? 'expired' : 'revoked',
    });
  }
  return [...routes.values()].sort((a, b) => b.until - a.until).slice(0, maximumBotGrants);
}

function basenameForDisplay(path: string): string {
  const name = safeDisplayText(
    win32.isAbsolute(path) ? win32.basename(path) : posix.basename(path),
    20,
  );
  return name === 'Unnamed iPhone' ? 'Unnamed workspace' : name;
}

function normalizeCloudSessionId(id: string): string {
  return id.startsWith('devin-') ? id : `devin-${id}`;
}

function timestamp(value: number): number {
  return value < 10_000_000_000 ? value * 1000 : value;
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing mailbox response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maximumReplyBytes) throw new Error('Mailbox response too large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class BotMailbox {
  readonly tag: string;
  private readonly pending = new Map<string, Pending>();
  private readonly statusChecks = new Map<string, StatusCheck>();
  private readonly routeNames = new Map<string, string>();
  private readonly cursors = new Map<string, string>();
  private readonly lifetime = new AbortController();
  private pollController: AbortController | undefined;
  private polling: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private changes = 0;
  private configurationRevision = 0;

  constructor(
    bridgeId: string,
    private readonly registry: Registry,
    private readonly sessions: SessionDiscoveryAdapter,
    private readonly workspaces: WorkspaceHandleRegistry,
    private readonly canApprove: (deviceId: string) => boolean,
    private readonly audit: (event: MailboxAudit) => void,
    private readonly fetchCloud: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly now = Date.now,
  ) {
    this.tag = `otterin-${bridgeId}`;
  }

  start(): void {
    if (this.timer || this.lifetime.signal.aborted) return;
    this.timer = setInterval(() => {
      this.poll().catch(() => {
        if (!this.lifetime.signal.aborted) this.audit('poll_failed');
      });
    }, pollIntervalMs);
    this.timer.unref();
  }

  stop(): Promise<void> {
    clearInterval(this.timer);
    this.lifetime.abort();
    this.pollController?.abort();
    this.pending.clear();
    this.statusChecks.clear();
    this.routeNames.clear();
    this.cursors.clear();
    return this.registry.flushWrites();
  }

  private updateState(change: (current: MailboxState) => MailboxState | undefined) {
    if (this.lifetime.signal.aborted) return Promise.resolve(false);
    return this.registry.updateMailbox((state) =>
      this.lifetime.signal.aborted ? undefined : change(state),
    );
  }

  async configure(input: unknown): Promise<void> {
    const credentials = mailboxCredentialsSchema.parse(input);
    if (this.lifetime.signal.aborted) throw new Error('Mailbox stopped');
    const { items } = sessionPage.parse(
      await this.request(credentials, '?first=1', this.lifetime.signal),
    );
    if (
      items.some(
        (session) =>
          session.org_id !== null &&
          session.org_id !== undefined &&
          session.org_id !== credentials.orgId,
      )
    ) {
      throw new Error('Unexpected mailbox organization');
    }
    if (this.lifetime.signal.aborted) throw new Error('Mailbox stopped');
    ++this.configurationRevision;
    ++this.changes;
    this.routeNames.clear();
    this.pollController?.abort();
    this.pending.clear();
    this.cursors.clear();
    try {
      if (
        !(await this.updateState((state) => ({
          ...state,
          credentials,
          ...(state.credentials?.orgId === credentials.orgId
            ? {}
            : { grants: [], retiredRoutes: [], processed: [], refused: [], accessRequests: [] }),
        })))
      )
        throw new Error('Mailbox stopped');
    } finally {
      --this.changes;
    }
  }

  async disconnect(): Promise<void> {
    ++this.configurationRevision;
    ++this.changes;
    this.routeNames.clear();
    this.pollController?.abort();
    this.pending.clear();
    this.cursors.clear();
    try {
      if (!(await this.updateState(() => ({ grants: [], processed: [] }))))
        throw new Error('Mailbox stopped');
    } finally {
      --this.changes;
    }
  }

  async view(includeAccessRequestDetails = false): Promise<MailboxPhoneState> {
    return {
      ...(await this.publicView({ includeAccessRequestDetails, includeDesktopHints: false })),
      pending: this.livePending().map(({ id, botId, workspaceName, prompt, expiresAt }) => ({
        id,
        botId,
        workspaceName,
        prompt,
        expiresAt,
      })),
    };
  }

  async mobileView(deviceId: string): Promise<MailboxMobileState> {
    if (!this.canApprove(deviceId)) throw new Error('Phone not authorized');
    await this.refresh();
    const revision = this.configurationRevision;
    const view = await this.view(true);
    const { credentials } = this.registry.mailboxState();
    const options = credentials ? await this.workspaceOptions() : [];
    if (!this.canApprove(deviceId) || revision !== this.configurationRevision || this.changes ||
      view.configured !== Boolean(credentials)) {
      throw new Error('Mailbox changed while loading');
    }
    const { grants } = this.registry.mailboxState();
    return {
      ...view,
      ...(credentials ? {
        organizationFingerprint: createHash('sha256').update(credentials.orgId).digest('hex'),
      } : {}),
      grants: grants.filter((grant) => grant.expiresAt > this.now()).map((grant) => {
        const { revision: grantId, botId, userId, cloudSessionId, workspaceId, status, start, expiresAt } = grant;
        const name = grant.name ?? this.routeNames.get(this.statusRouteKey(grant));
        const workspaceName = options.find(({ id }) => id === grant.workspaceId)?.name;
        return {
          grantId, botId, userId, cloudSessionId, workspaceId, status, start, expiresAt,
          ...(name ? { name } : {}), ...(workspaceName ? { workspaceName } : {}),
        };
      }),
    };
  }

  private statusRouteKey({ cloudSessionId, userId }: Pick<BotGrantInput, 'cloudSessionId' | 'userId'>) {
    return JSON.stringify([this.configurationRevision, cloudSessionId, userId]);
  }

  async requestStatus(grantId: string, deviceId: string): Promise<MailboxStatusResult> {
    if (!this.canApprove(deviceId)) return statusFailure('denied');
    const { credentials, grants } = this.registry.mailboxState();
    const grant = grants.find(({ revision }) => revision === grantId);
    if (!credentials || !grant) return statusFailure('revoked');
    if (grant.expiresAt <= this.now()) return statusFailure('expired');
    if (!grant.status) return statusFailure('out_of_scope');
    const requestedAt = this.now();
    for (const [nonce, check] of this.statusChecks) {
      if (requestedAt - check.requestedAt >= freshnessMs) this.statusChecks.delete(nonce);
      else if (check.deviceId === deviceId && check.grant.revision === grantId &&
        !check.result && requestedAt - check.requestedAt < statusWaitMs) {
        return { status: 'waiting', nonce };
      }
    }
    if (this.statusChecks.size >= maximumStatusChecks) return statusFailure('busy');
    const nonce = randomUUID();
    const check: StatusCheck = {
      deviceId, grant, requestedAt, configurationRevision: this.configurationRevision, armed: false,
    };
    const fail = (reason: MailboxStatusFailure) => {
      const result = statusFailure(reason);
      check.result = result;
      return result;
    };
    this.statusChecks.set(nonce, check);
    try {
      const query = new URLSearchParams({ first: '25', tags: this.tag, session_ids: grant.cloudSessionId });
      const page = sessionPage.parse(await this.request(credentials, `?${query}`, this.lifetime.signal));
      const invalid = this.checkStatusGrant(check);
      if (invalid) return fail(invalid);
      if (!page.items.some((session) => !session.is_archived && session.org_id === credentials.orgId &&
        session.tags.includes(this.tag) && normalizeCloudSessionId(session.session_id) === grant.cloudSessionId &&
        session.user_id === grant.userId)) return fail('not_checked_in');
      const command = marker + JSON.stringify({ action: 'status', workspaceId: grant.workspaceId, nonce });
      check.armed = true;
      const posted = await this.reply(grant.cloudSessionId, check.configurationRevision,
        'Otterin workspace status check: emit the following exact single line as a Devin-authored message in this dedicated session. Do not infer the result; wait for the Connector reply.\n' + command);
      if (!posted) return fail('cloud_unavailable');
      return this.statusResult(nonce, deviceId);
    } catch {
      return fail('cloud_unavailable');
    }
  }

  statusResult(nonce: string, deviceId: string): MailboxStatusResult {
    if (!this.canApprove(deviceId)) return statusFailure('denied');
    const check = this.statusChecks.get(nonce);
    if (!check || check.deviceId !== deviceId) return statusFailure('request_unavailable');
    const invalid = this.checkStatusGrant(check);
    if (invalid) return statusFailure(invalid);
    if (check.result) return check.result;
    return this.now() - check.requestedAt >= statusWaitMs
      ? statusFailure('timed_out')
      : { status: 'waiting', nonce };
  }

  private checkStatusGrant(check: StatusCheck): MailboxStatusFailure | undefined {
    if (!this.canApprove(check.deviceId)) return 'denied';
    if (check.grant.expiresAt <= this.now()) return 'expired';
    if (this.lifetime.signal.aborted || this.changes ||
      this.activeGrant(check.grant.userId, check.configurationRevision)?.revision !== check.grant.revision) {
      return 'revoked';
    }
  }

  async publicView({ includeAccessRequestDetails = true, includeDesktopHints = true } = {}) {
    const state = this.registry.mailboxState();
    const { credentials, grants } = state;
    const options = credentials ? await this.workspaceOptions() : [];
    const now = this.now();
    const requests = pendingAccess(state, now);
    const creators = Array.from(new Set(requests.map(({ userId }) => userId)));
    return {
      configured: Boolean(credentials),
      phoneManagement: Boolean(credentials?.phoneManagement),
      tag: this.tag,
      ...(includeDesktopHints ? { hasSameCreatorAccessRequests: creators.length !== requests.length } : {}),
      accessRequests: requests
        .map(({ id, name, nameFromBot, expiresAt, userId, cloudSessionId }) => ({
          id, name, nameFromBot, expiresAt,
          ...(includeAccessRequestDetails ? {
            sessionSuffix: cloudSessionId.slice(-8),
            checkedInAt: Math.max(0, expiresAt - freshnessMs),
            replacesGrant: grants.some((grant) => grant.userId === userId && grant.expiresAt > now),
            creatorGroup: creators.indexOf(userId),
          } : {}),
        })),
      grants: grants.map(
        ({ botId, userId, cloudSessionId, workspaceId, status, start, expiresAt, name }) => ({
          botId,
          userId,
          cloudSessionId,
          workspaceId,
          status,
          start,
          expiresAt,
          // Keep older phone clients' strict grant shape unchanged.
          ...(includeDesktopHints && name ? { name } : {}),
        }),
      ),
      workspaces: options.slice(0, 25).map(({ id, name }) => ({ id, name })),
    };
  }

  async grant(input: BotGrantInput, deviceId?: string): Promise<void> {
    const grant = botGrantInputSchema.parse(input);
    ++this.changes;
    try {
      if (!(await this.workspaceOptions()).some(({ id }) => id === grant.workspaceId)) {
        throw new Error('Unknown workspace');
      }
      const grantedAt = this.now();
      if (grant.expiresAt <= grantedAt || grant.expiresAt > grantedAt + maximumGrantMs) {
        throw new Error('Invalid grant expiry');
      }
      const saved = await this.updateState((state) => {
        if (
          !state.credentials ||
          (deviceId && (!state.credentials.phoneManagement || !this.canApprove(deviceId)))
        )
          return;
        const next = withGrant(state, grant, this.now());
        if (!next?.accessRequests) return next;
        return {
          ...next,
          accessRequests: next.accessRequests.map((request) =>
            request.outcome === 'pending' && request.userId === grant.userId &&
              request.cloudSessionId === grant.cloudSessionId
              ? { ...request, outcome: 'granted' }
              : request),
        };
      });
      if (!saved) throw new Error('Could not save grant');
      this.cursors.clear();
      this.audit('grant_saved');
    } finally {
      --this.changes;
    }
    await this.refuseInvalidPending(this.configurationRevision);
  }

  async revoke(userId: string, deviceId?: string): Promise<void> {
    ++this.changes;
    try {
      const revoked = await this.updateState((state) => {
        if (deviceId && (!state.credentials?.phoneManagement || !this.canApprove(deviceId))) return;
        const removed = state.grants.filter((entry) => entry.userId === userId);
        return {
          ...state,
          grants: state.grants.filter((entry) => entry.userId !== userId),
          retiredRoutes: retainRoutes(state, removed, this.now()),
        };
      });
      if (!revoked) throw new Error('Could not revoke grant');
      this.cursors.clear();
      this.audit('grant_revoked');
    } finally {
      --this.changes;
    }
    await this.refuseInvalidPending(this.configurationRevision);
  }

  async phoneCommand(command: MailboxPhoneCommand, deviceId: string, includeAccessRequestDetails = false): Promise<MailboxPhoneState> {
    if (!this.canApprove(deviceId)) throw new Error('Phone not authorized');
    if (command.action === 'grant') {
      const { durationDays, ...scope } = command.grant;
      await this.grant({ ...scope, expiresAt: this.now() + durationDays * dayMs }, deviceId);
    }
    if (command.action === 'revoke') await this.revoke(command.userId, deviceId);
    if (command.action === 'decide')
      await this.decide(command.requestId, command.approve, deviceId);
    if (command.action === 'allow_access' || command.action === 'dismiss_access' ||
      command.action === 'allow_all_access')
      await this.accessCommand(command, deviceId);
    if (command.action === 'list') await this.refresh();
    return this.view(includeAccessRequestDetails);
  }

  async accessCommand(command: MailboxAccessCommand, deviceId?: string): Promise<void> {
    await this.polling?.catch(() => {});
    const revision = this.configurationRevision;
    const ids = new Set(command.action === 'allow_all_access' ? command.requestIds : [command.requestId]);
    const outcome = command.action === 'dismiss_access' ? 'dismissed' : 'granted';
    const scope = command.action === 'dismiss_access' ? undefined : command.scope;
    let decided: MailboxAccessRequest[] = [];
    if (this.changes) throw new Error('Mailbox is updating');
    ++this.changes;
    try {
      if (scope && !(await this.workspaceOptions()).some(({ id }) => id === scope.workspaceId)) {
        throw new Error('Unknown workspace');
      }
      const saved = await this.updateState((state) => {
        if (revision !== this.configurationRevision || !state.credentials ||
          (deviceId && (!state.credentials.phoneManagement || !this.canApprove(deviceId)))) return;
        const now = this.now();
        const requests = pendingAccess(state, now).filter(({ id }) => ids.has(id));
        if (requests.length !== ids.size) {
          throw new MailboxAccessUnavailableError('This access request expired or was already decided.');
        }
        let next = state;
        if (scope) {
          if (new Set(requests.map(({ userId }) => userId)).size !== requests.length) {
            throw new MailboxAccessSameCreatorError('Two requests come from the same Bot; allow them one at a time');
          }
          const { durationDays, ...grantScope } = scope;
          for (const { botId, cloudSessionId, userId } of requests) {
            const grant = withGrant(next, {
              ...grantScope, botId, cloudSessionId, userId, expiresAt: now + durationDays * dayMs,
            }, now);
            if (!grant) return;
            next = grant;
          }
        }
        decided = requests;
        return {
          ...next, accessRequests: (state.accessRequests ?? []).map((request) =>
            ids.has(request.id) ? { ...request, outcome } : request),
        };
      });
      if (!saved) throw new Error('Could not decide access request');
      if (scope) this.cursors.clear();
    } finally {
      --this.changes;
    }
    await Promise.all(decided.map(({ cloudSessionId }) => {
      if (scope) this.audit('grant_saved');
      return this.replyAccess(cloudSessionId, revision, outcome === 'granted'
        ? { result: 'granted' } : { result: 'refused', reason: 'dismissed' });
    }));
  }

  async refresh(): Promise<void> {
    try {
      if (this.pollController?.signal.aborted) await this.polling?.catch(() => {});
      await this.poll();
    } catch {
      if (!this.lifetime.signal.aborted) this.audit('poll_failed');
    }
  }

  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = this.pollOnce().finally(() => { this.polling = undefined; });
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    const { credentials, grants, retiredRoutes } = this.registry.mailboxState();
    const now = this.now();
    const routes = new Set([
      ...grants.filter((grant) => grant.expiresAt + freshnessMs > now)
        .map((grant) => grant.cloudSessionId),
      ...(retiredRoutes ?? []).filter((route) => route.until > now)
        .map((route) => route.cloudSessionId),
    ]);
    if (
      !credentials ||
      this.changes ||
      this.lifetime.signal.aborted ||
      this.pollController
    )
      return;
    const controller = new AbortController();
    this.pollController = controller;
    const revision = this.configurationRevision;
    try {
      await this.expireAccessRequests(revision, controller.signal);
      await this.refuseInvalidPending(revision);
      if (controller.signal.aborted) return;
      if (routes.size) {
        const params = new URLSearchParams({ first: '25', tags: this.tag });
        for (const id of routes) params.append('session_ids', id);
        await this.scan(credentials, params, revision, controller.signal,
          (id) => routes.has(id), false);
      }
      const params = new URLSearchParams({
        first: '25',
        tags: this.tag,
        is_archived: 'false',
        updated_after: String(Math.floor((now - freshnessMs) / 1000)),
      });
      const state = this.registry.mailboxState();
      await this.scan(credentials, params, revision, controller.signal, (id, session) =>
        !session.is_archived && !knownSession(state, id, now) &&
        !state.accessRequests?.some((request) => request.expiresAt > now &&
          request.cloudSessionId === id && request.userId === session.user_id), true);
    } finally {
      this.pollController = undefined;
    }
  }

  private async expireAccessRequests(revision: number, signal: AbortSignal): Promise<void> {
    let expired: MailboxAccessRequest[] = [];
    const claimed = await this.updateState((state) => {
      if (signal.aborted || this.changes || revision !== this.configurationRevision || !state.accessRequests)
        return;
      const now = this.now();
      expired = state.accessRequests.filter((request) => request.outcome === 'pending' && request.expiresAt <= now);
      if (!expired.length) return;
      const ids = new Set(expired.map(({ id }) => id));
      return {
        ...state,
        accessRequests: state.accessRequests.map((request) => ids.has(request.id)
          ? { ...request, outcome: 'expired' }
          : request),
      };
    });
    if (claimed) await Promise.all(expired.map(({ cloudSessionId }) =>
      this.replyAccess(cloudSessionId, revision, { result: 'refused', reason: 'expired' }),
    ));
  }

  private async scan(
    credentials: NonNullable<MailboxState['credentials']>,
    params: URLSearchParams,
    revision: number,
    signal: AbortSignal,
    include: (id: string, session: z.infer<typeof cloudSession> & { user_id: string }) => boolean,
    discovery: boolean,
  ): Promise<void> {
    let sessionCursor: string | undefined;
    for (let page = 0; page < (discovery ? 1 : 4) && !signal.aborted; page++) {
      if (sessionCursor) params.set('after', sessionCursor);
      const sessions = sessionPage.parse(
        await this.request(credentials, `?${params}`, signal),
      );
      for (const session of sessions.items) {
        if (
          session.org_id !== credentials.orgId ||
          !session.tags.includes(this.tag) ||
          !session.user_id
        )
          continue;
        const id = normalizeCloudSessionId(session.session_id);
        if (!include(id, { ...session, user_id: session.user_id })) continue;
        if (!discovery && !session.is_archived && session.title && !this.changes &&
          revision === this.configurationRevision) {
          const key = this.statusRouteKey({ cloudSessionId: id, userId: session.user_id });
          const name = safeDisplayText(session.title, 80, '');
          if (name) {
            if (this.routeNames.size >= maximumBotGrants * 2) this.routeNames.clear();
            this.routeNames.set(key, name);
          }
        }
        const path = this.sessionPath(id);
        let cursor = discovery ? undefined : this.cursors.get(id);
        for (
          let messageIndex = 0;
          messageIndex < 4 && !signal.aborted;
          messageIndex++
        ) {
          const query = new URLSearchParams({ first: '25' });
          if (cursor) query.set('after', cursor);
          const messages = messagePage.parse(
            await this.request(credentials, `${path}?${query}`, signal),
          );
          for (const message of messages.items) {
            if (discovery) {
              await this.handleHello(id, session.user_id, session.title, message, revision, signal);
            } else {
              await this.handleMessage(id, session.user_id, message, revision, signal, session.is_archived === true);
            }
          }
          if (!messages.end_cursor || messages.end_cursor === cursor) break;
          cursor = messages.end_cursor;
          if (
            !discovery && !signal.aborted &&
            !this.changes && revision === this.configurationRevision
          ) {
            this.cursors.set(id, cursor);
          }
          if (!messages.has_next_page) break;
        }
      }
      if (
        !sessions.has_next_page ||
        !sessions.end_cursor ||
        sessions.end_cursor === sessionCursor
      )
        break;
      sessionCursor = sessions.end_cursor;
    }
  }

  private async handleMessage(
    sessionId: string,
    userId: string,
    message: z.infer<typeof cloudMessage>,
    revision: number,
    signal: AbortSignal,
    archived: boolean,
  ): Promise<void> {
    const createdAt = timestamp(message.created_at);
    if (
      signal.aborted ||
      message.source !== 'devin' ||
      !message.message.startsWith(marker) ||
      message.message.length > 15_000 ||
      this.now() >= createdAt + freshnessMs ||
      createdAt > this.now()
    )
      return;
    let raw: unknown;
    try {
      raw = JSON.parse(message.message.slice(marker.length));
    } catch {
      return;
    }
    const parsed = botRequest.safeParse(raw);
    if (!parsed.success) return;
    const request = parsed.data;
    if (request.action === 'status' && request.nonce) {
      if (!archived) await this.handleStatusCheck(sessionId, userId, request.workspaceId, request.nonce, createdAt, signal);
      return;
    }
    const id = createHash('sha256')
      .update(JSON.stringify([sessionId, message.event_id]))
      .digest('hex');
    const expiresAt = createdAt + freshnessMs;
    const snapshot = this.registry.mailboxState();
    if (
      snapshot.processed.some((entry) => entry.id === id) ||
      snapshot.refused?.some((entry) => entry.id === id)
    )
      return;
    if (this.changes || revision !== this.configurationRevision) return;
    const grant = this.activeGrant(userId, revision);
    if (grant?.cloudSessionId === sessionId && createdAt <= grant.grantedAt) return;
    const reason = this.refusalReason(snapshot, sessionId, userId, request);
    if (reason) {
      const claimed = await this.updateState((state) => {
        if (signal.aborted || this.changes || revision !== this.configurationRevision ||
          this.refusalReason(state, sessionId, userId, request) !== reason) return;
        const live = (state.refused ?? []).filter((entry) => entry.expiresAt > this.now());
        if (expiresAt <= this.now() || live.length >= 1000 || live.some((entry) => entry.id === id))
          return;
        return { ...state, refused: [...live, { id, expiresAt }] };
      });
      if (claimed) await this.refuse(sessionId, revision, reason);
      return;
    }
    if (!grant || grant.cloudSessionId !== sessionId ||
      snapshot.processed.filter((entry) => entry.expiresAt > this.now()).length >= 1000) return;
    const destination = (await this.workspaceOptions()).find(
      (option) => option.id === request.workspaceId,
    );
    if (
      signal.aborted ||
      expiresAt <= this.now() ||
      this.activeGrant(userId, revision)?.revision !== grant.revision
    )
      return;
    if (
      !destination &&
      !(await this.reply(
        sessionId,
        revision,
        'Otterin: request denied because the granted workspace is unavailable.',
      ))
    )
      return;
    const claimed = await this.updateState((state) => {
      if (signal.aborted || revision !== this.configurationRevision) return;
      if (destination && this.activeGrant(userId, revision)?.revision !== grant.revision) return;
      const live = state.processed.filter((entry) => entry.expiresAt > this.now());
      if (live.length >= 1000 || live.some((entry) => entry.id === id)) return;
      return { ...state, processed: [...live, { id, expiresAt }] };
    });
    if (!destination || !claimed || signal.aborted) return;
    if (expiresAt <= this.now() || this.activeGrant(userId, revision)?.revision !== grant.revision)
      return;
    if (request.action === 'start') {
      if (this.livePending().length >= 5) return;
      this.pending.set(id, {
        id,
        botId: grant.botId,
        userId,
        sessionId,
        workspaceId: request.workspaceId,
        workspaceName: destination.label,
        prompt: request.prompt,
        expiresAt,
        grantRevision: grant.revision,
        grantExpiresAt: grant.expiresAt,
      });
      this.audit('start_requested');
      return;
    }
    if (!this.sessions.isSessionListSupported()) return;
    const page = await this.sessions.listSessions({});
    if (
      signal.aborted ||
      expiresAt <= this.now() ||
      this.activeGrant(userId, revision)?.revision !== grant.revision
    )
      return;
    const count = page.sessions.filter(
      (session) => session.cwd === destination.path && session.activity?.active,
    ).length;
    await this.reply(
      sessionId,
      revision,
      count
        ? 'Otterin status: active sessions in the granted workspace.'
        : page.nextCursor
          ? 'Otterin status: no active sessions in the inspected page.'
          : 'Otterin status: no active sessions in the granted workspace.',
    );
    this.audit('status_returned');
  }

  private async handleStatusCheck(
    sessionId: string, userId: string, workspaceId: string, nonce: string,
    createdAt: number, signal: AbortSignal,
  ): Promise<void> {
    const check = this.statusChecks.get(nonce);
    if (!check?.armed || check.result || check.processing || signal.aborted ||
      createdAt < Math.floor(check.requestedAt / 1000) * 1000 || this.now() - check.requestedAt >= statusWaitMs ||
      this.checkStatusGrant(check) || !check.grant.status ||
      check.grant.cloudSessionId !== sessionId || check.grant.userId !== userId ||
      check.grant.workspaceId !== workspaceId) return;
    check.processing = true;
    let result: MailboxStatusResult;
    try {
      const destination = (await this.workspaceOptions()).find(({ id }) => id === workspaceId);
      if (signal.aborted || this.checkStatusGrant(check)) return;
      if (!destination) result = statusFailure('workspace_unavailable');
      else if (!this.sessions.isSessionListSupported()) result = statusFailure('activity_unavailable');
      else result = await this.inspectWorkspace(destination.path, check, signal);
    } catch {
      result = statusFailure('activity_unavailable');
    }
    if (signal.aborted || this.checkStatusGrant(check) || this.now() - check.requestedAt >= statusWaitMs) return;
    const posted = await this.reply(sessionId, check.configurationRevision, marker + JSON.stringify({
      result: 'workspace_status', nonce, ...result,
    }));
    if (signal.aborted || this.checkStatusGrant(check)) return;
    check.result = posted ? result : statusFailure('reply_failed');
    if (posted && (result.status === 'active' || result.status === 'idle')) this.audit('status_returned');
  }

  private async inspectWorkspace(path: string, check: StatusCheck, signal: AbortSignal): Promise<MailboxStatusResult> {
    let cursor: string | undefined;
    let missingActivity = false;
    const seen = new Set<string>();
    for (let index = 0; index < maximumStatusPages; index++) {
      const invalid = this.checkStatusGrant(check);
      if (invalid) return statusFailure(invalid);
      if (signal.aborted || this.now() - check.requestedAt >= statusWaitMs) return statusFailure('timed_out');
      const page = await this.sessions.listSessions(cursor ? { cursor } : {});
      const matches = page.sessions.filter(({ cwd }) => cwd === path);
      if (matches.some(({ activity }) => activity?.active)) {
        return { status: 'active', checkedAt: this.now() };
      }
      missingActivity ||= matches.some(({ activity }) => activity?.active !== false);
      if (!page.nextCursor) {
        return missingActivity ? statusFailure('incomplete') : { status: 'idle', checkedAt: this.now() };
      }
      if (seen.has(page.nextCursor)) break;
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return statusFailure('incomplete');
  }

  private async handleHello(
    sessionId: string,
    userId: string,
    title: string | null | undefined,
    message: z.infer<typeof cloudMessage>,
    revision: number,
    signal: AbortSignal,
  ): Promise<void> {
    const createdAt = timestamp(message.created_at);
    const expiresAt = createdAt + freshnessMs;
    if (signal.aborted || this.changes || revision !== this.configurationRevision ||
      message.source !== 'devin' || !message.message.startsWith(marker) ||
      message.message.length > 1024 || expiresAt <= this.now() || createdAt > this.now() ||
      !botGrantInputSchema.shape.cloudSessionId.safeParse(sessionId).success) return;
    let raw: unknown;
    try {
      raw = JSON.parse(message.message.slice(marker.length));
    } catch {
      return;
    }
    const parsed = mailboxHelloSchema.safeParse(raw);
    if (!parsed.success) return;
    const { botId, name } = parsed.data;
    const claimedName = safeDisplayText(name ?? '', 80, '');
    const id = createHash('sha256').update(JSON.stringify([sessionId, userId, message.event_id])).digest('hex');
    const recorded = await this.updateState((state) => {
      const now = this.now();
      if (signal.aborted || this.changes || revision !== this.configurationRevision ||
        expiresAt <= now || knownSession(state, sessionId, now)) return;
      const live = (state.accessRequests ?? []).filter((entry) => entry.expiresAt > now || entry.outcome === 'pending');
      if (live.length >= 100 || pendingAccess(state, now).length >= maximumBotAccessRequests ||
        live.some((request) => request.expiresAt > now && request.cloudSessionId === sessionId && request.userId === userId)) return;
      return {
        ...state, accessRequests: [...live, {
          id, botId, userId, cloudSessionId: sessionId, expiresAt, outcome: 'pending',
          name: claimedName || safeDisplayText(title ?? '', 80, 'Bot'),
          nameFromBot: Boolean(claimedName),
        }],
      };
    });
    if (recorded) await this.replyAccess(sessionId, revision, { result: 'pending' });
  }

  private replyAccess(sessionId: string, revision: number, result: MailboxAccessReply) {
    const reply = mailboxAccessReplySchema.parse(result);
    return this.reply(sessionId, revision, marker + JSON.stringify(reply), { committedRefusal: true });
  }

  private async decide(id: string, approve: boolean, deviceId: string): Promise<void> {
    const pending = this.livePending().find((entry) => entry.id === id);
    if (!pending || !this.canApprove(deviceId)) throw new Error('Request no longer available');
    const revision = this.configurationRevision;
    if (!approve) {
      this.pending.delete(id);
      this.audit('start_denied');
      await this.reply(pending.sessionId, revision, 'Otterin: start declined.');
      return;
    }
    const destination = (await this.workspaceOptions()).find(
      (option) => option.id === pending.workspaceId,
    );
    if (this.pending.get(id) !== pending ||
      pending.expiresAt <= this.now() ||
      this.activeGrant(pending.userId, revision)?.revision !== pending.grantRevision
    ) {
      throw new Error('Request no longer available');
    }
    this.pending.delete(id);
    if (
      !destination ||
      !this.canApprove(deviceId) ||
      !this.sessions.isSessionCreateSupported?.() ||
      !this.sessions.createSession
    ) {
      throw new Error('Request no longer available');
    }
    this.audit('start_approved');
    try {
      await this.sessions.createSession(destination.path, null, pending.prompt, false);
    } catch {
      this.audit('start_failed');
      await this.reply(pending.sessionId, revision, 'Otterin: could not confirm a local start.');
      throw new Error('Could not confirm local start');
    }
    if (this.activeGrant(pending.userId, revision)?.revision === pending.grantRevision) {
      await this.reply(pending.sessionId, revision, 'Otterin: approved local session started.');
    }
  }

  private activeGrant(userId: string, revision: number) {
    if (this.changes || this.lifetime.signal.aborted || revision !== this.configurationRevision)
      return;
    const state = this.registry.mailboxState();
    if (!state.credentials) return;
    return state.grants.find((grant) => grant.userId === userId && grant.expiresAt > this.now());
  }

  private livePending(): Pending[] {
    return this.changes ? [] : [...this.pending.values()].filter((pending) =>
      pending.expiresAt > this.now() &&
      this.activeGrant(pending.userId, this.configurationRevision)?.revision === pending.grantRevision,
    );
  }

  private async refuseInvalidPending(revision: number): Promise<void> {
    for (const [id, pending] of this.pending) {
      if (this.changes || revision !== this.configurationRevision || this.lifetime.signal.aborted)
        return;
      const grant = this.registry.mailboxState().grants.find((entry) => entry.userId === pending.userId);
      if (pending.expiresAt > this.now() && grant?.revision === pending.grantRevision &&
        grant.expiresAt > this.now()) continue;
      this.pending.delete(id);
      await this.refuse(
        pending.sessionId,
        revision,
        Math.min(pending.expiresAt, pending.grantExpiresAt) <= this.now() ? 'expired' : 'revoked',
      );
    }
  }

  private refusalReason(
    { grants, retiredRoutes }: MailboxState,
    sessionId: string,
    userId: string,
    request: z.infer<typeof botRequest>,
  ): RefusalReason | undefined {
    const now = this.now();
    const grant = grants.find((entry) => entry.cloudSessionId === sessionId && entry.userId === userId);
    if (grant && grant.expiresAt > now) {
      if (grant.workspaceId !== request.workspaceId || !grant[request.action]) return 'out_of_scope';
      return;
    }
    if (grant && grant.expiresAt + freshnessMs > now) return 'expired';
    const routes = retiredRoutes?.filter((route) => route.cloudSessionId === sessionId && route.until > now);
    const retired = routes?.find((route) => route.userId === userId);
    if (retired) return retired.reason;
    if (routes?.length || grants.some((entry) =>
      entry.cloudSessionId === sessionId && entry.expiresAt + freshnessMs > now,
    )) return 'unknown_bot';
  }

  private async refuse(sessionId: string, revision: number, reason: RefusalReason) {
    this.audit(`refused_${reason}`);
    const refusal = mailboxRefusalSchema.parse({ result: 'refused', reason });
    await this.reply(sessionId, revision, marker + JSON.stringify(refusal), { committedRefusal: true });
  }

  private async workspaceOptions() {
    const options = await this.sessions.listCreateOptions?.().catch(() => undefined);
    return (options?.workspaces ?? []).flatMap(({ path }) => {
      try {
        const id = this.workspaces.register(path);
        const name = basenameForDisplay(path);
        return [{ path, id, name, label: `${name} · ${id.slice(-8)}` }];
      } catch {
        return [];
      }
    });
  }

  private sessionPath(id: string): string {
    return `/${normalizeCloudSessionId(id)}/messages`;
  }

  private async reply(
    sessionId: string,
    revision: number,
    message: string,
    { committedRefusal = false } = {},
  ): Promise<boolean> {
    const { credentials } = this.registry.mailboxState();
    if (
      !credentials ||
      this.lifetime.signal.aborted ||
      revision !== this.configurationRevision ||
      (this.changes && !committedRefusal)
    )
      return false;
    try {
      const result = cloudSession
        .pick({ session_id: true, org_id: true })
        .parse(
          await this.request(
            credentials,
            this.sessionPath(sessionId),
            this.lifetime.signal,
            message,
          ),
        );
      if (
        result.org_id !== credentials.orgId ||
        this.sessionPath(result.session_id) !== this.sessionPath(sessionId)
      ) {
        throw new Error('Unexpected mailbox reply');
      }
      return true;
    } catch {
      this.audit('reply_failed');
      return false;
    }
  }

  private async request(
    credentials: NonNullable<MailboxState['credentials']>,
    suffix: string,
    signal: AbortSignal,
    message?: string,
  ) {
    const response = await this.fetchCloud(
      `https://api.devin.ai/v3/organizations/${credentials.orgId}/sessions${suffix}`,
      {
        method: message ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(10_000)]),
        headers: {
          Authorization: `Bearer ${credentials.pat}`,
          Accept: 'application/json',
          ...(message ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(message ? { body: JSON.stringify({ message }) } : {}),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Mailbox request failed');
    }
    return boundedJson(response);
  }
}
