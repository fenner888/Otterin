import { z } from 'zod';

import { requestCloud, type CloudBotMapping } from '@auth/cloudAccess';
import { statusLabels, type StatusLabelKey } from '@theme/tokens';

export const cloudQueryKey = ['cloud'] as const;

const sessionIdSchema = z
  .string()
  .regex(/^(?:devin-)?[A-Za-z0-9][A-Za-z0-9_-]*$/)
  .max(128);
const botIdSchema = z
  .string()
  .regex(/^bot-[A-Za-z0-9_-]+$/)
  .max(128);
const cursorSchema = z.string().min(1).max(4096);
const handoffTextSchema = z
  .string()
  .max(2500)
  .refine((text) => text.trim().length > 0);

const cloudSessionSchema = z.object({
  session_id: sessionIdSchema,
  url: z.string().max(2048),
  title: z.string().nullish(),
  status: z.string(),
  status_detail: z.string().nullish(),
  user_id: z.string().nullish(),
  bot_id: z.string().nullish(),
  service_user_id: z.string().nullish(),
});

const cloudMessageSchema = z.object({
  event_id: z.string(),
  source: z.enum(['devin', 'user']),
  message: z.string(),
  created_at: z.number().int(),
});

const cloudRepositorySchema = z.object({
  provider_repository_id: z.string().min(1).max(2048),
  git_connection_id: z.string().min(1).max(2048),
  git_connection_host: z.string().min(1).max(2048).nullish(),
  repo_name: z.string().min(1).max(2048),
  repo_path: z.string().min(1).max(2048),
  repo_full_name: z.string().min(1).max(2048).nullish(),
});

function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    has_next_page: z.boolean().default(false),
    end_cursor: cursorSchema.nullish(),
  });
}

const sessionPageSchema = pageSchema(cloudSessionSchema);
const messagePageSchema = pageSchema(cloudMessageSchema);
const repositoryPageSchema = pageSchema(cloudRepositorySchema);

export type CloudSession = z.infer<typeof cloudSessionSchema>;
export type CloudRepository = z.infer<typeof cloudRepositorySchema>;

function parseReply<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) throw new Error('Devin returned an unexpected response.');
  return result.data;
}

function pageQuery(after?: string): string {
  return after ? `?first=50&after=${encodeURIComponent(cursorSchema.parse(after))}` : '?first=50';
}

function sessionPath(id: string): `/sessions/${string}` {
  const valid = sessionIdSchema.parse(id);
  return `/sessions/${valid.startsWith('devin-') ? valid : `devin-${valid}`}`;
}

export function isCloudSessionId(value: unknown): value is string {
  return sessionIdSchema.safeParse(value).success;
}

export async function listCloudSessions(after?: string, signal?: AbortSignal) {
  return parseReply(
    sessionPageSchema,
    await requestCloud(`/sessions${pageQuery(after)}`, { signal }),
  );
}

export async function getCloudSession(id: string, signal?: AbortSignal) {
  return parseReply(cloudSessionSchema, await requestCloud(sessionPath(id), { signal }));
}

export async function listCloudMessages(id: string, after?: string, signal?: AbortSignal) {
  return parseReply(
    messagePageSchema,
    await requestCloud(`${sessionPath(id)}/messages${pageQuery(after)}`, { signal }),
  );
}

export function cloudRepositoryIdentifier(repository: CloudRepository): string {
  return (repository.repo_full_name ?? repository.repo_path).trim();
}

export async function listCloudRepositories(after?: string, signal?: AbortSignal) {
  const query = after
    ? `?first=100&load_indexing_status=false&after=${encodeURIComponent(cursorSchema.parse(after))}`
    : '?first=100&load_indexing_status=false';
  return parseReply(repositoryPageSchema, await requestCloud(`/repositories${query}`, { signal }));
}

export async function sendCloudHandoff(
  text: string,
  target?: string,
  signal?: AbortSignal,
): Promise<CloudSession> {
  const value = handoffTextSchema.safeParse(text);
  if (!value.success) throw new Error('Enter a short handoff summary.');
  return parseReply(
    cloudSessionSchema,
    await requestCloud(target ? `${sessionPath(target)}/messages` : '/sessions', {
      body: target ? { message: value.data } : { prompt: value.data },
      signal,
    }),
  );
}

export function cloudBotId(
  session: CloudSession,
  mappings: readonly CloudBotMapping[],
): string | undefined {
  const explicit = botIdSchema.safeParse(session.bot_id);
  if (explicit.success) return explicit.data;
  return mappings.find(({ id }) => id === session.service_user_id || id === session.user_id)?.id;
}

export function cloudBotLabel(id: string, mappings: readonly CloudBotMapping[]): string {
  return mappings.find((mapping) => mapping.id === id)?.label ?? id;
}

export function cloudSessionStatus(session: CloudSession): string {
  const status = session.status_detail;
  let label: StatusLabelKey;
  if (session.status === 'running') {
    label =
      status === 'waiting_for_user'
        ? 'waitingForResponse'
        : status === 'waiting_for_approval'
          ? 'approvalRequired'
          : status === 'finished'
            ? 'done'
            : 'working';
  } else if (
    session.status === 'suspended' &&
    (status?.includes('limit') || status === 'out_of_quota' || status === 'out_of_credits')
  ) {
    label = 'exceededLimit';
  } else {
    switch (session.status) {
      case 'new':
      case 'claimed':
      case 'resuming':
        label = 'settingUp';
        break;
      case 'suspended':
        label = 'sleeping';
        break;
      case 'exit':
        label = 'done';
        break;
      case 'error':
        label = 'crashed';
        break;
      default:
        label = 'unknown';
    }
  }
  return statusLabels[label];
}

export function cloudWebUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      url.host === 'app.devin.ai' &&
      !url.username &&
      !url.password
    ) {
      return url.toString();
    }
  } catch {
    return undefined;
  }
}
