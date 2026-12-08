import { useQueries, useQuery } from '@tanstack/react-query';

import type { CloudSession } from '@api/cloudSessions';
import { cloudOrganizationFingerprint } from '@auth/cloudAccess';
import { readBotMailbox } from '@auth/computerBridge';
import type { PairedComputerSummary } from '@auth/pairedComputers';

export function botMailboxQuery(bridgeId: string) {
  return {
    queryKey: ['bot-mailbox', bridgeId],
    queryFn: () => readBotMailbox(bridgeId),
    retry: false,
  };
}

export function useBotMailboxLabels(computers: readonly PairedComputerSummary[], enabled: boolean) {
  const organization = useQuery({
    queryKey: ['cloud', 'mailbox-organization'],
    queryFn: async () => (await cloudOrganizationFingerprint()) ?? null,
    enabled,
    retry: false,
  });
  const mailboxes = useQueries({
    queries: enabled ? computers.map(({ bridgeId }) => botMailboxQuery(bridgeId)) : [],
  });

  return (session: CloudSession) => {
    if (!enabled || !organization.data || organization.isError || !session.user_id) return;
    const found = mailboxes.flatMap((query, index) => {
      const computer = computers[index];
      const read = query.data;
      if (!computer || query.isError || read?.kind !== 'modern' ||
        read.mailbox.organizationFingerprint !== organization.data) return [];
      const sessionId = session.session_id.startsWith('devin-') ? session.session_id : `devin-${session.session_id}`;
      return read.mailbox.grants.filter((grant) =>
        grant.name && grant.expiresAt > Date.now() && grant.userId === session.user_id &&
        grant.cloudSessionId === sessionId,
      ).map((grant) => ({
        key: JSON.stringify([computer.bridgeId, organization.data, sessionId, session.user_id]),
        name: grant.name!,
      }));
    });
    return found.length === 1 ? found[0] : undefined;
  };
}
