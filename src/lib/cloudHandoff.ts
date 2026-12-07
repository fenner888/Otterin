import { z } from 'zod';

const handoffSchema = z
  .object({
    workspaceName: z.string().trim().min(1).max(160),
    repository: z
      .string()
      .trim()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .max(160),
    branch: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_./-]+$/)
      .max(160),
    summary: z.string().trim().min(1).max(1800),
  })
  .strict();

export function buildCloudHandoff(input: z.input<typeof handoffSchema>): string | undefined {
  const result = handoffSchema.safeParse(input);
  if (!result.success) return undefined;
  const { workspaceName, repository, branch, summary } = result.data;
  return [
    'Continue this task from Otterin.',
    `Local workspace: ${workspaceName.replace(/[\r\n]+/g, ' ')}`,
    `Repository: ${repository}`,
    `Branch: ${branch}`,
    '',
    summary,
  ].join('\n');
}
