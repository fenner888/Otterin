import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cloudSessionId = id.refine((value) => value.startsWith('devin-'));
export const mailboxWorkspaceSchema = z.string().regex(/^workspace_[A-Za-z0-9_-]{43}$/);
const time = z.number().int().nonnegative();
const requestId = z.string().regex(/^[a-f0-9]{64}$/);
export const maximumBotAccessRequests = 10;
export const botDisplayIdSchema = z.string().regex(/^bot-[A-Za-z0-9_-]+$/).max(128);
const accessRequestSchema = z.object({
  id: requestId,
  botId: botDisplayIdSchema,
  userId: id,
  cloudSessionId,
  name: z.string().min(1).max(160),
  nameFromBot: z.boolean(),
  expiresAt: time,
  outcome: z.enum(['pending', 'granted', 'dismissed', 'expired']),
}).strict();
const publicAccessRequestSchema = accessRequestSchema.pick({
  id: true, name: true, nameFromBot: true, expiresAt: true,
}).extend({
  sessionSuffix: id.max(8).optional(),
  checkedInAt: time.optional(),
  replacesGrant: z.boolean().optional(),
  creatorGroup: z.number().int().min(0).max(maximumBotAccessRequests - 1).optional(),
});
export const mailboxHelloSchema = z.object({
  action: z.literal('hello'),
  botId: botDisplayIdSchema,
  name: z.string().max(80).optional(),
}).strict();
export const mailboxAccessReplySchema = z.union([
  z.object({ result: z.enum(['pending', 'granted']) }).strict(),
  z.object({ result: z.literal('refused'), reason: z.enum(['dismissed', 'expired']) }).strict(),
]);
const durationDays = z.number().int().min(1).max(30);
const accessScope = z.object({
  workspaceId: mailboxWorkspaceSchema,
  status: z.boolean(),
  start: z.boolean(),
  durationDays,
}).strict();
const accessScopeSchema = accessScope.refine((scope) => scope.status || scope.start);
export const mailboxAccessCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('allow_access'), requestId, scope: accessScopeSchema }).strict(),
  z.object({
    action: z.literal('allow_all_access'),
    requestIds: z.array(requestId).min(1).max(maximumBotAccessRequests)
      .refine((ids) => new Set(ids).size === ids.length),
    scope: accessScopeSchema,
  }).strict(),
  z.object({ action: z.literal('dismiss_access'), requestId }).strict(),
]);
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
    botId: botDisplayIdSchema,
    userId: id,
    cloudSessionId,
    workspaceId: mailboxWorkspaceSchema,
    status: z.boolean(),
    start: z.boolean(),
  })
  .strict()
  .refine((grant) => grant.status || grant.start);

export const botGrantInputSchema = botGrantScopeSchema.safeExtend({ expiresAt: time });
const grantDisplayName = z.string().min(1).max(160).optional();
export const phoneBotGrantInputSchema = botGrantScopeSchema.safeExtend({
  durationDays,
});

export const botGrantSchema = botGrantInputSchema.safeExtend({
  name: grantDisplayName,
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
    accessRequests: z.array(accessRequestSchema).max(1000).optional(),
  })
  .strict();

export const mailboxPhoneCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('grant'), grant: phoneBotGrantInputSchema }).strict(),
  z.object({ action: z.literal('revoke'), userId: id }).strict(),
  z.object({ action: z.literal('decide'), requestId, approve: z.boolean() }).strict(),
  ...mailboxAccessCommandSchema.options,
]);
export const mailboxPhoneRequestSchema = z.union([
  mailboxPhoneCommandSchema,
  z.object({ command: mailboxPhoneCommandSchema, accessRequestDetails: z.literal(true) }).strict(),
]);

export const mailboxPublicStateSchema = z
  .object({
    configured: z.boolean(),
    phoneManagement: z.boolean(),
    tag: id,
    grants: z.array(botGrantInputSchema.safeExtend({ name: grantDisplayName })).max(maximumBotGrants),
    accessRequests: z.array(publicAccessRequestSchema).max(maximumBotAccessRequests).optional(),
    hasSameCreatorAccessRequests: z.boolean().optional(),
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

export const mailboxStatusNonceSchema = z.uuid();
export const mailboxMobileRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('status.request'), grantId: z.uuid() }).strict(),
  z.object({ action: z.literal('status.result'), nonce: mailboxStatusNonceSchema }).strict(),
]);

export const mailboxMobileStateSchema = mailboxPhoneStateSchema.extend({
  organizationFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  grants: z.array(botGrantInputSchema.safeExtend({
    grantId: z.uuid(),
    name: grantDisplayName,
    workspaceName: z.string().min(1).max(160).optional(),
  })).max(maximumBotGrants),
}).strict();

export const mailboxStatusFailureSchema = z.enum([
  'not_checked_in', 'expired', 'revoked', 'out_of_scope', 'workspace_unavailable',
  'incomplete', 'activity_unavailable', 'cloud_unavailable', 'reply_failed', 'timed_out',
  'request_unavailable', 'busy', 'denied',
]);
export const mailboxStatusResultSchema = z.union([
  z.object({ status: z.literal('waiting'), nonce: mailboxStatusNonceSchema }).strict(),
  z.object({ status: z.enum(['active', 'idle']), checkedAt: time }).strict(),
  z.object({ status: z.literal('failed'), reason: mailboxStatusFailureSchema }).strict(),
]);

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
export type MailboxMobileRequest = z.infer<typeof mailboxMobileRequestSchema>;
export type MailboxMobileState = z.infer<typeof mailboxMobileStateSchema>;
export type MailboxStatusResult = z.infer<typeof mailboxStatusResultSchema>;
export type MailboxStatusFailure = z.infer<typeof mailboxStatusFailureSchema>;
export type MailboxAudit = z.infer<typeof mailboxAuditSchema>;
export type MailboxAccessCommand = z.infer<typeof mailboxAccessCommandSchema>;
export type MailboxAccessRequest = z.infer<typeof accessRequestSchema>;
export type MailboxAccessReply = z.infer<typeof mailboxAccessReplySchema>;
