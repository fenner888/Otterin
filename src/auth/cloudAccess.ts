import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { create } from 'zustand';
import { z } from 'zod';

import { deleteSecret, getSecret, storeSecret } from './keychain';

const credentialsKey = 'otterin.cloud.pat.v1';
const botMappingSchema = z.object({
  label: z.string().trim().min(1).max(80),
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(128),
});
export type CloudBotMapping = z.infer<typeof botMappingSchema>;
const botMappingsSchema = z.array(botMappingSchema).max(50);

const credentialsSchema = z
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
    botMappings: botMappingsSchema.optional(),
  })
  .strict();

type CloudAccess = {
  ready: boolean;
  enabled: boolean;
  busy: boolean;
  botMappings: readonly CloudBotMapping[];
};

export const useCloudAccess = create<CloudAccess>(() => ({
  ready: false,
  enabled: false,
  busy: false,
  botMappings: [],
}));

let credentials: z.infer<typeof credentialsSchema> | null = null;
let initialization: Promise<void> | undefined;
let storageWrite: Promise<void> | undefined;
let revision = 0;
const inFlight = new Set<AbortController>();

export async function cloudOrganizationFingerprint(): Promise<string | undefined> {
  const current = credentials;
  if (!current || !useCloudAccess.getState().enabled) return;
  const fingerprint = await digestStringAsync(CryptoDigestAlgorithm.SHA256, current.orgId);
  if (credentials === current && useCloudAccess.getState().enabled) return fingerprint;
}

export function initializeCloudAccess(): Promise<void> {
  const startedAt = revision;
  initialization ??= (async () => {
    try {
      const stored = await getSecret(credentialsKey);
      if (stored && startedAt === revision) {
        const result = credentialsSchema.safeParse(JSON.parse(stored));
        if (result.success) credentials = result.data;
      }
    } catch {
      // An unreadable record must not enable Cloud.
    } finally {
      useCloudAccess.setState({
        ready: true,
        enabled: credentials !== null,
        botMappings: credentials?.botMappings ?? [],
      });
    }
  })();
  return initialization;
}

export async function connectCloud(pat: string, orgId: string): Promise<void> {
  const { ready, enabled, busy } = useCloudAccess.getState();
  if (!ready || enabled || busy) throw new Error('Cloud settings are not available.');
  const result = credentialsSchema.safeParse({ pat, orgId });
  if (!result.success) throw new Error('Enter a Devin personal access token and organization ID.');

  const startedAt = ++revision;
  useCloudAccess.setState({ busy: true });
  try {
    storageWrite = storeSecret(credentialsKey, JSON.stringify(result.data));
    await storageWrite;
    if (startedAt !== revision) return;
    credentials = result.data;
    useCloudAccess.setState({ enabled: true });
  } catch {
    throw new Error('Cloud credentials could not be stored securely.');
  } finally {
    storageWrite = undefined;
    if (startedAt === revision) useCloudAccess.setState({ busy: false });
  }
}

export async function saveCloudBotMapping(
  label: string,
  id: string,
  previousLabel?: string,
): Promise<void> {
  const result = botMappingSchema.safeParse({ label, id });
  if (!result.success) throw new Error('Enter a Bot label and a valid Devin user ID.');
  const otherMappings = useCloudAccess
    .getState()
    .botMappings.filter((mapping) => mapping.label !== previousLabel);
  if (otherMappings.some((mapping) => mapping.label === result.data.label)) {
    throw new Error('That Bot label is already in use.');
  }
  if (otherMappings.some((mapping) => mapping.id === result.data.id)) {
    throw new Error('That Devin user ID is already mapped.');
  }
  await updateBotMappings([...otherMappings, result.data]);
}

export async function removeCloudBotMapping(label: string): Promise<void> {
  await updateBotMappings(
    useCloudAccess.getState().botMappings.filter((mapping) => mapping.label !== label),
  );
}

async function updateBotMappings(mappings: CloudBotMapping[]): Promise<void> {
  if (!credentials || useCloudAccess.getState().busy)
    throw new Error('Cloud settings are not available.');
  const result = botMappingsSchema.safeParse(mappings);
  if (!result.success) throw new Error('You can save up to 50 Bot mappings.');
  const next = { ...credentials, botMappings: result.data };
  const startedAt = ++revision;
  useCloudAccess.setState({ busy: true });
  try {
    storageWrite = storeSecret(credentialsKey, JSON.stringify(next));
    await storageWrite;
    if (startedAt !== revision) return;
    credentials = next;
    useCloudAccess.setState({ botMappings: next.botMappings });
  } catch {
    throw new Error('Bot mappings could not be stored securely.');
  } finally {
    storageWrite = undefined;
    if (startedAt === revision) useCloudAccess.setState({ busy: false });
  }
}

export async function disconnectCloud(): Promise<void> {
  const startedAt = ++revision;
  credentials = null;
  for (const controller of inFlight) controller.abort();
  useCloudAccess.setState({ enabled: false, busy: true, botMappings: [] });
  try {
    await storageWrite?.catch(() => {});
    await deleteSecret(credentialsKey);
  } catch {
    throw new Error('Cloud credentials could not be removed. Try again.');
  } finally {
    if (startedAt === revision) useCloudAccess.setState({ busy: false });
  }
}

export async function requestCloud(
  path: `/sessions${string}` | `/repositories${string}`,
  { signal, body }: { signal?: AbortSignal; body?: { prompt: string } | { message: string } } = {},
): Promise<unknown> {
  if (!credentials || !useCloudAccess.getState().enabled || signal?.aborted) {
    throw new Error('Cloud access is off.');
  }
  const { pat, orgId } = credentials;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  inFlight.add(controller);
  signal?.addEventListener('abort', cancel);
  const timeout = setTimeout(cancel, 15_000);

  try {
    let response: Response;
    try {
      response = await fetch(`https://api.devin.ai/v3/organizations/${orgId}${path}`, {
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        headers: {
          Authorization: `Bearer ${pat}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      throw new Error('Could not connect to Devin.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('Devin denied access. Check your token, organization, and permissions.');
    }
    if (response.status === 429)
      throw new Error('Devin is rate limiting requests. Try again later.');
    if (!response.ok)
      throw new Error(
        body !== undefined
          ? 'Devin did not accept the handoff.'
          : path.startsWith('/repositories')
            ? 'Could not load repositories from Devin.'
            : 'Could not load the Cloud session data.',
      );
    try {
      const data: unknown = await response.json();
      if (controller.signal.aborted) throw new Error();
      return data;
    } catch {
      throw new Error('Could not read the response from Devin.');
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    inFlight.delete(controller);
  }
}
