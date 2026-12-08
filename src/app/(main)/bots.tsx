import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Clipboard, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useConnections } from '@auth/ConnectionContext';
import { ComputerBridgeError, readBotWorkspaceStatus, requestBotWorkspaceStatus } from '@auth/computerBridge';
import { BotDevinLink, BotDevinLinkEditor, type BotLinkTarget } from '@components/BotDevinLink';
import { CloudSessionButton, CloudSessionHeader } from '@components/sessions/CloudSessionChrome';
import { mailboxReadError } from '@lib/botMailboxPresentation';
import { readDevinBotLinks, writeDevinBotLinks, type DevinBotLink, type DevinBotLinks } from '@lib/devinBotLinks';
import { botMailboxQuery } from '@lib/useBotMailboxLabels';
import type { MailboxMobileState, MailboxStatusFailure, MailboxStatusResult } from '../../../bridge/src/bot-mailbox-schema';

type Grant = MailboxMobileState['grants'][number];
type VerifiedStatus = Extract<MailboxStatusResult, { checkedAt: number }>;
type GrantFailure = 'expired' | 'revoked' | 'out_of_scope' | 'denied' | 'authorization_failed';
interface BotShortcuts {
  links: DevinBotLinks;
  edit: (target: BotLinkTarget) => void;
}
const mailboxPollIntervalMs = 10_000;
const mailboxRateLimitBackoffMs = 60_000;

function isMailboxRateLimited(error: unknown): boolean {
  return error instanceof ComputerBridgeError && error.code === 'rate_limited';
}

const statusFailure: Record<MailboxStatusFailure | 'authorization_failed', string> = {
  not_checked_in: 'Connector could not verify this Bot’s dedicated session. Ask the Bot in Devin to check its mailbox session.',
  expired: 'This grant expired. Ask the owner to renew access on Connector.',
  revoked: 'This grant was revoked or replaced. Review access on Connector.',
  out_of_scope: 'This grant does not allow Read status. Review its scope on Connector.',
  workspace_unavailable: 'The approved workspace is unavailable. Check it on the computer.',
  incomplete: 'Connector could not inspect all activity. Workspace status is unverified.',
  activity_unavailable: 'Connector could not read workspace activity. Check Devin on the computer and retry.',
  cloud_unavailable: 'Connector could not contact the dedicated Devin session. Check the mailbox connection on the computer and retry.',
  reply_failed: 'Connector could not post the verified result to the dedicated session. Retry.',
  timed_out: 'Timed out waiting for the Bot to reply. Check its dedicated session in Devin and retry.',
  request_unavailable: 'Connector no longer has this check. Retry.',
  busy: 'Connector is already handling checks. Wait a moment and retry.',
  denied: 'Start sessions is not allowed for this iPhone. Check its permissions on the computer.',
  authorization_failed: "Mailbox unavailable or not permitted — update Connector or check this iPhone's permissions on the Mac.",
};

function BotGrantCard({ bridgeId, grant, inactive, refreshing, onRejection, shortcuts }: {
  bridgeId: string;
  grant: Grant;
  inactive?: GrantFailure;
  refreshing: boolean;
  onRejection: (grant: Grant, reason: GrantFailure) => void;
  shortcuts?: BotShortcuts;
}) {
  const [open, setOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [checking, setChecking] = useState(false);
  const [nonce, setNonce] = useState<string>();
  const [lastVerified, setLastVerified] = useState<VerifiedStatus>();
  const [error, setError] = useState<string>();
  const current = useRef(0);
  const expiry = new Date(grant.expiresAt).toLocaleString();
  const scope = [grant.status && 'Read status', grant.start && 'Request starts (iPhone approval)'].filter(Boolean).join(' · ');

  const reportFailure = useCallback((reason: MailboxStatusFailure) => {
    if (reason === 'expired' || reason === 'revoked' || reason === 'out_of_scope' || reason === 'denied') {
      onRejection(grant, reason);
    } else {
      setError(statusFailure[reason]);
    }
  }, [grant, onRejection]);
  const reportError = useCallback((cause: unknown) => {
    if (cause instanceof ComputerBridgeError && cause.code === 'permission_denied') {
      onRejection(grant, 'denied');
    } else if (cause instanceof ComputerBridgeError && cause.code === 'authorization_failed') {
      onRejection(grant, 'authorization_failed');
    } else {
      setError(mailboxReadError(cause));
    }
  }, [grant, onRejection]);

  useEffect(() => () => { current.current++; }, []);

  useEffect(() => {
    if (!nonce) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const poll = async () => {
      try {
        const result = await readBotWorkspaceStatus(bridgeId, nonce);
        if (cancelled) return;
        if (result.status === 'waiting' && Date.now() - started < 100_000) {
          timer = setTimeout(poll, 3000);
          return;
        }
        if (result.status === 'waiting') setError(statusFailure.timed_out);
        else if (result.status === 'failed') reportFailure(result.reason);
        else setLastVerified(result);
      } catch (cause) {
        if (!cancelled) reportError(cause);
      }
      if (!cancelled) {
        setNonce(undefined);
        setChecking(false);
      }
    };
    timer = setTimeout(poll, 3000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [bridgeId, nonce, reportFailure, reportError]);

  async function checkStatus() {
    if (inactive || refreshing || checking || !grant.status) return;
    const sequence = ++current.current;
    setChecking(true);
    setError(undefined);
    try {
      const result = await requestBotWorkspaceStatus(bridgeId, grant.grantId);
      if (sequence !== current.current) return;
      if (result.status === 'waiting') {
        setNonce(result.nonce);
        return;
      }
      if (result.status === 'failed') reportFailure(result.reason);
      else setLastVerified(result);
    } catch (cause) {
      if (sequence === current.current) reportError(cause);
    }
    if (sequence === current.current) setChecking(false);
  }

  return (
    <View className="rounded-card bg-surface1 p-3 gap-2">
      <CloudSessionButton label={grant.name ?? 'Connected Bot'} onPress={() => setOpen(!open)} />
      <Text className="text-text-hi text-text14">{grant.workspaceName ?? 'Workspace unavailable'} · {scope}</Text>
      <Text accessibilityLiveRegion="polite" className="text-text-mid text-text12">
        {inactive ? `Inactive · ${statusFailure[inactive]}` : `Approved · Expires ${expiry}`}
      </Text>
      {open && (
        <>
          {grant.status && <CloudSessionButton
            label="Check workspace status"
            disabled={Boolean(inactive) || refreshing || checking}
            onPress={checkStatus}
          />}
          {checking && <Text className="text-text-mid text-text14">Waiting for the Bot and Connector…</Text>}
          {error && <Text accessibilityRole="alert" className="text-failed text-text14">{error}</Text>}
          {lastVerified && (
            <Text accessibilityLiveRegion="polite" className="text-text-hi text-text14">
              Last verified: {lastVerified.status === 'active' ? 'Active' : 'Idle'} · {new Date(lastVerified.checkedAt).toLocaleString()}
            </Text>
          )}
          {shortcuts && (
            <BotDevinLink
              botId={grant.botId}
              name={grant.name}
              link={shortcuts.links[grant.botId]}
              onEdit={() => shortcuts.edit({ botId: grant.botId, name: grant.name })}
            />
          )}
          <CloudSessionButton label={advanced ? 'Hide Bot details' : 'Advanced Bot details'} onPress={() => setAdvanced(!advanced)} />
          {advanced && <Text selectable className="text-text-mid text-text12">{grant.botId} · {grant.cloudSessionId}</Text>}
        </>
      )}
    </View>
  );
}

function MailboxJourney({ mailbox, bridgeId, refreshing, shortcuts }: {
  mailbox?: MailboxMobileState;
  bridgeId: string;
  refreshing: boolean;
  shortcuts?: BotShortcuts;
}) {
  const queryClient = useQueryClient();
  const [rejections, setRejections] = useState<Record<string, { grant: Grant; reason: GrantFailure; readVersion: number }>>({});
  const [advanced, setAdvanced] = useState(false);
  const [copied, setCopied] = useState(false);
  const [, setClock] = useState(0);
  const now = Date.now();
  const list = mailbox?.configured ? mailbox.grants : [];
  const pending = mailbox?.accessRequests?.filter(({ expiresAt }) => expiresAt > now) ?? [];
  const readVersion = queryClient.getQueryState(botMailboxQuery(bridgeId).queryKey)?.dataUpdateCount ?? 0;
  const onRejection = useCallback((grant: Grant, reason: GrantFailure) => {
    const queryKey = botMailboxQuery(bridgeId).queryKey;
    const version = queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
    setRejections((previous) => ({ ...previous, [grant.grantId]: { grant, reason, readVersion: version } }));
    queryClient.invalidateQueries({ queryKey, exact: true });
  }, [bridgeId, queryClient]);
  const listedIds = new Set(list.map(({ grantId }) => grantId));
  const visibleGrants = [
    ...list,
    ...Object.values(rejections).filter(({ grant }) => !listedIds.has(grant.grantId)).map(({ grant }) => grant),
  ];
  const grants = visibleGrants.map((grant) => {
    const rejection = rejections[grant.grantId];
    const confirmed = rejection && (rejection.reason === 'denied' || rejection.reason === 'authorization_failed') &&
      readVersion > rejection.readVersion && listedIds.has(grant.grantId) && grant.status;
    const inactive = (rejection && !confirmed ? rejection.reason : undefined) ??
      (grant.expiresAt <= now ? 'expired' : undefined);
    return { grant, inactive };
  });

  useEffect(() => {
    const nextExpiry = Math.min(...[...(mailbox?.grants ?? []), ...(mailbox?.accessRequests ?? [])]
      .map(({ expiresAt }) => expiresAt)
      .filter((expiry) => expiry > now));
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setClock(nextExpiry), Math.min(nextExpiry - now, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [mailbox, now]);

  const hasActiveGrant = grants.some(({ inactive }) => !inactive);
  const waitingFor = !mailbox?.configured ? undefined
    : pending.length ? 'approval'
    : !hasActiveGrant ? 'check-in' : undefined;
  const [watchStarted, setWatchStarted] = useState<number>();
  const [watchEnded, setWatchEnded] = useState(false);

  useFocusEffect(useCallback(() => {
    setWatchEnded(false);
    if (!waitingFor) return;
    const started = waitingFor === 'check-in' && watchStarted ? watchStarted : Date.now();
    const deadline = started + 5 * 60_000;
    const queryKey = botMailboxQuery(bridgeId).queryKey;
    const timer = setInterval(() => {
      const currentTime = Date.now();
      const query = queryClient.getQueryState(queryKey);
      const rateLimitedAt = query && isMailboxRateLimited(query.error) ? query.errorUpdatedAt : undefined;
      if (currentTime >= deadline && (rateLimitedAt === undefined || rateLimitedAt >= deadline)) {
        clearInterval(timer);
        setWatchEnded(true);
        return;
      }
      if (rateLimitedAt !== undefined && currentTime < rateLimitedAt + mailboxRateLimitBackoffMs) return;
      if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      queryClient.refetchQueries(
        { queryKey, exact: true, type: 'active' },
        { cancelRefetch: false },
      );
    }, mailboxPollIntervalMs);
    return () => clearInterval(timer);
  }, [bridgeId, queryClient, waitingFor, watchStarted]));

  function connectBot() {
    if (!mailbox?.configured) return;
    Clipboard.setString(
      `In a dedicated Devin session tagged ${mailbox.tag}, post this as a Devin-authored message with your Bot ID and display name:\n` +
      'OTTERIN_MAILBOX_V1 {"action":"hello","botId":"bot-YOUR-ID","name":"Your name"}',
    );
    setCopied(true);
    setWatchStarted(Date.now());
  }

  const workspace = mailbox?.workspaces[0]?.name;
  return (
    <>
      {mailbox?.configured === false && (
        <Text className="text-text-mid text-text14">Off. On the computer, open Connector → Bot mailbox to save the mailbox credentials.</Text>
      )}
      {mailbox?.configured && <Text className="text-text-mid text-text14">Mailbox enabled</Text>}
      {grants.map(({ grant, inactive }) => (
        <BotGrantCard
          key={grant.grantId}
          bridgeId={bridgeId}
          grant={grant}
          inactive={inactive}
          refreshing={refreshing}
          onRejection={onRejection}
          shortcuts={shortcuts}
        />
      ))}
      {mailbox?.configured && pending.map((request) => (
        <View key={request.id} className="rounded-card bg-surface1 p-3 gap-2">
          <Text className="text-text-hi text-text14">{request.name} · Pending approval</Text>
          <Text className="text-text-mid text-text12">
            Suggested: {workspace ?? 'Choose a workspace'} · Read status · 1 day if approved
          </Text>
          <Text className="text-text-mid text-text12">Check-in expires {new Date(request.expiresAt).toLocaleTimeString()}</Text>
          <Text className="text-text-mid text-text14">
            {mailbox.phoneManagement
              ? 'Review in iPhone Settings → Bot mailbox, or on the computer in Connector.'
              : 'On this computer, open Otterin Connector → Bot access. Review the workspace and permissions, then choose Allow.'}
          </Text>
        </View>
      ))}
      {waitingFor === 'check-in' && (
        <>
          <Text className="text-text-hi text-text16">Connect your bot to this computer</Text>
          <Text className="text-text-mid text-text14">
            {copied
              ? 'Message copied. Paste it into your bot’s chat in Devin and send it. Its request will appear here for approval.'
              : 'Tap Connect a bot to copy a message. Send it to your bot in Devin so it can ask for access.'}
          </Text>
          <CloudSessionButton label={copied ? 'Copy message again' : 'Connect a bot'} onPress={connectBot} />
        </>
      )}
      {waitingFor && (
        <Text accessibilityLiveRegion="polite" className="text-text-mid text-text14">
          {watchEnded
            ? 'Automatic checks ended. Check again when you’re ready.'
            : waitingFor === 'approval'
              ? 'Waiting for approval. Your bot will appear here when approved.'
              : 'Watching for a check-in from Devin.'}
        </Text>
      )}
      {waitingFor && watchEnded && (
        <CloudSessionButton label="Check again" onPress={() => {
          setWatchStarted(Date.now());
          queryClient.refetchQueries({ queryKey: botMailboxQuery(bridgeId).queryKey, exact: true }, { cancelRefetch: false });
        }} />
      )}
      {mailbox?.configured && <CloudSessionButton label={advanced ? 'Hide Advanced' : 'Advanced'} onPress={() => setAdvanced(!advanced)} />}
      {mailbox?.configured && advanced && (
        <>
          <Text selectable className="text-text-mid text-text12">Mailbox tag: {mailbox.tag}</Text>
          {waitingFor !== 'check-in' && <CloudSessionButton label="Copy Bot check-in instructions" onPress={connectBot} />}
        </>
      )}
    </>
  );
}

export default function BotsScreen() {
  const router = useRouter();
  const { computers, isLoading, connectionError } = useConnections();
  const queries = useQueries({
    queries: computers.map(({ bridgeId }) => botMailboxQuery(bridgeId)),
  });
  const [links, setLinks] = useState<DevinBotLinks>();
  const [linksUnavailable, setLinksUnavailable] = useState(false);
  const [editing, setEditing] = useState<BotLinkTarget>();
  useEffect(() => {
    let active = true;
    readDevinBotLinks().then((saved) => {
      if (active) setLinks(saved);
    }).catch(() => {
      if (active) setLinksUnavailable(true);
    });
    return () => { active = false; };
  }, []);
  const shortcuts = links && { links, edit: setEditing };
  async function saveLink(botId: string, link: DevinBotLink) {
    const next = { ...await readDevinBotLinks(), [botId]: link };
    await writeDevinBotLinks(next);
    setLinks(next);
    setEditing(undefined);
  }
  const mailboxes = queries.map(({ data, error }) =>
    data?.kind === 'modern' && (!error || isMailboxRateLimited(error)) ? data.mailbox : undefined);
  const shownBotIds = new Set(mailboxes.flatMap((mailbox) =>
    mailbox?.configured ? mailbox.grants.map(({ botId }) => botId) : []));
  const refresh = useRef(() => {});
  refresh.current = () => { for (const query of queries) query.refetch(); };

  useFocusEffect(useCallback(() => {
    refresh.current();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') refresh.current();
    });
    return () => subscription.remove();
  }, []));

  return (
    <SafeAreaView className="flex-1 bg-surface0" edges={['top']}>
      <CloudSessionHeader title="Bot mailbox" fallback="/(main)/settings" />
      <ScrollView className="px-5" contentContainerClassName="gap-4 pb-10">
        {isLoading && <Text className="text-text-mid text-text14">Loading paired computers…</Text>}
        {connectionError && <Text accessibilityRole="alert" className="text-failed text-text14">{connectionError}</Text>}
        {!isLoading && !connectionError && !computers.length && (
          <>
            <Text className="text-text-mid text-text14">To check workspace status, first pair this iPhone with a computer running Connector.</Text>
            <CloudSessionButton label="Pair a computer" onPress={() => router.push({
              pathname: '/(onboarding)/computer', params: { returnTo: 'bots' },
            })} />
          </>
        )}
        {shortcuts && (
          <View className="gap-2">
            <Text accessibilityRole="header" className="text-text-hi text-text16">Devin shortcuts</Text>
            <Text className="text-text-mid text-text14">Open a Bot page without connecting to a computer.</Text>
            {Object.entries(shortcuts.links).filter(([botId]) => !shownBotIds.has(botId)).map(([botId, link]) => (
              <BotDevinLink key={botId} botId={botId} link={link} onEdit={() => setEditing({ botId })} />
            ))}
            <CloudSessionButton label="Add a Devin Bot link" onPress={() => setEditing({})} />
          </View>
        )}
        {linksUnavailable && (
          <Text accessibilityRole="alert" className="text-failed text-text14">Could not load saved Bot links. Reopen Bot mailbox to try again.</Text>
        )}
        {computers.map(({ bridgeId, computerName }, index) => {
          const query = queries[index];
          if (!query) return null;
          return (
            <View key={bridgeId} className="gap-2">
              <Text accessibilityRole="header" className="text-text-hi text-text16">{computerName}</Text>
              {query.isPending && <Text className="text-text-mid text-text14">Checking Connector…</Text>}
              {query.error && <Text accessibilityRole="alert" className="text-failed text-text14">{mailboxReadError(query.error)}</Text>}
              {query.data?.kind === 'modern' && (
                <MailboxJourney
                  mailbox={mailboxes[index]}
                  bridgeId={bridgeId}
                  refreshing={query.isFetching}
                  shortcuts={shortcuts}
                />
              )}
              <CloudSessionButton label={`Refresh ${computerName}`} disabled={query.isFetching} onPress={() => query.refetch()} />
            </View>
          );
        })}
      </ScrollView>
      {editing && (
        <BotDevinLinkEditor
          target={editing}
          link={editing.botId ? links?.[editing.botId] : undefined}
          onClose={() => setEditing(undefined)}
          onSave={saveLink}
        />
      )}
    </SafeAreaView>
  );
}
