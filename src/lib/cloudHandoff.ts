import { z } from 'zod';

function isGitBranchName(branch: string): boolean {
  return (
    branch !== 'HEAD' &&
    !branch.startsWith('-') &&
    !branch.endsWith('.') &&
    !branch.includes('..') &&
    !branch.includes('@{') &&
    !Array.from(branch).some(
      (character) =>
        character.charCodeAt(0) <= 32 ||
        character.charCodeAt(0) === 127 ||
        '~^:?*[\\'.includes(character),
    ) &&
    branch.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

const handoffSchema = z
  .object({
    workspaceName: z.string().trim().min(1).max(160),
    repository: z
      .string()
      .trim()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .max(160),
    branch: z.string().trim().max(160).refine(isGitBranchName),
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
