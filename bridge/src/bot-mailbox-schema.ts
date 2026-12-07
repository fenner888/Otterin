import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cloudSessionId = id.refine((value) => value.startsWith('devin-'));
export const mailboxWorkspaceSchema = z.string().regex(/^workspace_[A-Za-z0-9_-]{43}$/);
const time = z.number().int().nonnegative();
const requestId = z.string().regex(/^[a-f0-9]{64}$/);
export const maximumBotGrants = 20;
export const mailboxCredentialsSchema = z
  .object({
    pat: z
      .string()
      .trim()
      .regex(/^cog_[A-Za-z0-9_-]+$/)
      .max(512),
    orgId: z
      .string()
      .trim()
      .regex(/^org[-_][A-Za-z0-9_-]+$/)
      .max(128),
    phoneManagement: z.boolean(),
  })
  .strict();

const botGrantScopeSchema = z
  .object({
    botId: z
      .string()
      .regex(/^bot-[A-Za-z0-9_-]+$/)
      .max(128),
    userId: id,
    cloudSessionId,
    workspaceId: mailboxWorkspaceSchema,
    status: z.boolean(),
    start: z.boolean(),
  })
  .strict()
  .refine((grant) => grant.status || grant.start);

export const botGrantInputSchema = botGrantScopeSchema.safeExtend({ expiresAt: time });
export const phoneBotGrantInputSchema = botGrantScopeSchema.safeExtend({
  durationDays: z.number().int().min(1).max(30),
});

export const botGrantSchema = botGrantInputSchema.safeExtend({
  revision: z.uuid(),
  grantedAt: time,
});
const retiredRouteSchema = z.object({
  userId: id,
  cloudSessionId,
  reason: z.enum(['revoked', 'expired']),
  until: time,
}).strict();
const processedRequests = z.array(z.object({ id: requestId, expiresAt: time }).strict()).max(1000);
export const mailboxStateSchema = z
  .object({
    credentials: mailboxCredentialsSchema.optional(),
    grants: z.array(botGrantSchema).max(maximumBotGrants),
    retiredRoutes: z.array(retiredRouteSchema).max(maximumBotGrants).optional(),
    processed: processedRequests,
    refused: processedRequests.optional(),
  })
  .strict();

export const mailboxPhoneCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('grant'), grant: phoneBotGrantInputSchema }).strict(),
  z.object({ action: z.literal('revoke'), userId: id }).strict(),
  z.object({ action: z.literal('decide'), requestId, approve: z.boolean() }).strict(),
]);

export const mailboxPublicStateSchema = z
  .object({
    configured: z.boolean(),
    phoneManagement: z.boolean(),
    tag: id,
    grants: z.array(botGrantInputSchema).max(maximumBotGrants),
    workspaces: z
      .array(z.object({ id: mailboxWorkspaceSchema, name: z.string().max(160) }))
      .max(25),
  })
  .strict();

export const mailboxPhoneStateSchema = mailboxPublicStateSchema
  .extend({
    pending: z
      .array(
        z
          .object({
            id: requestId,
            botId: id,
            workspaceName: z.string().max(160),
            prompt: z.string().min(1).max(2000),
            expiresAt: time,
          })
          .strict(),
      )
      .max(5),
  })
  .strict();

export const mailboxAuditSchema = z.enum([
  'poll_failed',
  'grant_saved',
  'grant_revoked',
  'start_requested',
  'start_approved',
  'start_denied',
  'start_failed',
  'status_returned',
  'reply_failed',
  'refused_out_of_scope',
  'refused_revoked',
  'refused_expired',
  'refused_unknown_bot',
]);

export type MailboxState = z.infer<typeof mailboxStateSchema>;
export type BotGrantInput = z.infer<typeof botGrantInputSchema>;
export type MailboxPhoneCommand = z.infer<typeof mailboxPhoneCommandSchema>;
export type MailboxPhoneState = z.infer<typeof mailboxPhoneStateSchema>;
export type MailboxAudit = z.infer<typeof mailboxAuditSchema>;
