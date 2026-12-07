import { z } from 'zod';

import { requestCloud } from '@auth/cloudAccess';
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
const serviceUserIdSchema = z
  .string()
  .regex(/^service-user-[A-Za-z0-9_-]+$/)
  .max(128);
const cursorSchema = z.string().min(1).max(4096);
const handoffTextSchema = z
  .string()
  .max(2500)
  .refine((text) => text.trim().length > 0);

export const frankie = {
  botId: 'bot-3a27bf35ea634f0994a0f0cb545b23fe',
  userId: 'service-user-abc8bc2538054c07ba107dbea4bb8b9e',
} as const;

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

function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    has_next_page: z.boolean().default(false),
    end_cursor: cursorSchema.nullish(),
  });
}

const sessionPageSchema = pageSchema(cloudSessionSchema);
const messagePageSchema = pageSchema(cloudMessageSchema);

export type CloudSession = z.infer<typeof cloudSessionSchema>;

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

export function cloudBotId(session: CloudSession): string | undefined {
  if (session.user_id === frankie.userId) return frankie.botId;
  for (const candidate of [session.bot_id, session.service_user_id, session.user_id]) {
    const parsed = botIdSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  const serviceUser = serviceUserIdSchema.safeParse(session.service_user_id);
  if (serviceUser.success) return serviceUser.data;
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
    if (url.protocol === 'https:' && url.host === 'app.devin.ai' && !url.username && !url.password) {
      return url.toString();
    }
  } catch {
    return undefined;
  }
}
