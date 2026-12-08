import { type PropsWithChildren, useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Clipboard, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { ComputerBridgeError, readBotMailbox, requestBotMailbox } from '@auth/computerBridge';
import type { PairedComputerSummary } from '@auth/pairedComputers';
import { mailboxReadError } from '@lib/botMailboxPresentation';
import { confirmAction } from '@lib/confirm';
import { useTheme } from '@theme/index';
import {
  phoneBotGrantInputSchema,
  mailboxAccessCommandSchema,
  type MailboxPhoneCommand,
  type MailboxPhoneState,
} from '../../bridge/src/bot-mailbox-schema';
import { PrivacyShield } from './PrivacyShield';

const sameBotRequests = 'Two requests come from the same Bot; allow them one at a time';

function MailboxSafeArea({ children }: PropsWithChildren) {
  return (
    <SafeAreaProvider>
      <SafeAreaView className="flex-1 bg-surface0" accessibilityViewIsModal>
        {children}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function AccessRequests({
  mailbox,
  busy,
  send,
}: {
  mailbox: MailboxPhoneState;
  busy: boolean;
  send: (command: MailboxPhoneCommand) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [choosingWorkspace, setChoosingWorkspace] = useState(false);
  const [status, setStatus] = useState(true);
  const [start, setStart] = useState(false);
  const [days, setDays] = useState('1');
  const [, updateClock] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const deadlines = new Set(mailbox.accessRequests?.map(({ expiresAt }) => expiresAt));
    const timers = [...deadlines].map((deadline) =>
      setTimeout(() => updateClock((tick) => tick + 1), Math.max(0, deadline - now)),
    );
    return () => timers.forEach(clearTimeout);
  }, [mailbox.accessRequests]);
  const expired = (expiresAt: number) => expiresAt <= Date.now();
  const requests = mailbox.accessRequests?.filter(({ expiresAt }) => !expired(expiresAt)) ?? [];
  const creators = requests.flatMap(({ creatorGroup }) => creatorGroup === undefined ? [] : [creatorGroup]);
  const sameCreator = new Set(creators).size !== creators.length;
  if (!requests.length) return null;
  const workspace = mailbox.workspaces.find(({ id }) => id === workspaceId) ?? mailbox.workspaces[0];
  const scope = {
    workspaceId: workspace?.id ?? '',
    status,
    start,
    durationDays: /^([1-9]|[12][0-9]|30)$/.test(days) ? Number(days) : NaN,
  };
  const all = mailboxAccessCommandSchema.safeParse({
    action: 'allow_all_access',
    requestIds: requests.map(({ id }) => id),
    scope,
  });
  const controlsDisabled = busy || !all.success;
  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-text-hi text-text16">Bot access requests</Text>
      {mailbox.phoneManagement && (
        <View className="gap-2">
          <Text className="text-text-mid text-text14">Grant settings for the requests below</Text>
          <MailboxButton
            label={workspace ? `Workspace: ${workspace.name} · ${workspace.id.slice(-8)}` : 'No workspace available'}
            disabled={busy || mailbox.workspaces.length < 2}
            onPress={() => setChoosingWorkspace(!choosingWorkspace)}
          />
          {choosingWorkspace && mailbox.workspaces.map(({ id, name }) => (
            <MailboxButton
              key={id}
              label={`${name} · ${id.slice(-8)}`}
              selected={workspace?.id === id}
              onPress={() => { setWorkspaceId(id); setChoosingWorkspace(false); }}
            />
          ))}
          <MailboxButton label="Read workspace status" selected={status} onPress={() => setStatus(!status)} />
          <MailboxButton label="Request starts (approval required)" selected={start} onPress={() => setStart(!start)} />
          <Text className="text-text-hi text-text14">Grant expiry (1–30 days)</Text>
          <TextInput
            accessibilityLabel="Access grant expiry in days"
            className="rounded-button bg-surface1 px-3 py-2 text-text-hi text-text14"
            keyboardType="number-pad"
            maxLength={2}
            value={days}
            onChangeText={setDays}
          />
          {requests.length > 1 && (
            <MailboxButton
              label="Allow all"
              disabled={controlsDisabled || sameCreator || requests.some(({ expiresAt }) => expired(expiresAt))}
              onPress={() => {
                if (all.success && !sameCreator && !requests.some(({ expiresAt }) => expired(expiresAt))) send(all.data);
              }}
            />
          )}
          {sameCreator && <Text className="text-text-mid text-text14">{sameBotRequests}</Text>}
        </View>
      )}
      {requests.map((request) => (
        <View key={request.id} className="rounded-card bg-surface1 p-3 gap-2">
          <View className="flex-row items-center gap-3">
            <View accessible={false} importantForAccessibility="no-hide-descendants" className="h-9 w-9 items-center justify-center rounded-full bg-tint-blue">
              <Text className="text-text-hi text-text16">{Array.from(request.name)[0]?.toUpperCase()}</Text>
            </View>
            <View className="min-w-0 flex-1">
              <Text className="text-text-hi text-text16">{request.name} wants access</Text>
              {request.nameFromBot && (
                <Text className="text-text-mid text-text14">Name given by the Bot</Text>
              )}
              {request.sessionSuffix && request.checkedInAt !== undefined && (
                <Text className="text-text-mid text-text14">
                  {`Session …${request.sessionSuffix} · ${new Date(request.checkedInAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                </Text>
              )}
            </View>
          </View>
          {request.replacesGrant && (
            <Text className="text-text-mid text-text14">Allowing replaces this Bot's current grant</Text>
          )}
          {mailbox.phoneManagement && (
            <View className="flex-row flex-wrap gap-2">
              <MailboxButton
                label={`Allow ${request.name}`}
                disabled={controlsDisabled || expired(request.expiresAt)}
                onPress={() => {
                  if (all.success && !expired(request.expiresAt)) {
                    send({ action: 'allow_access', requestId: request.id, scope });
                  }
                }}
              />
              <MailboxButton
                label={`Dismiss ${request.name}`}
                disabled={busy || expired(request.expiresAt)}
                onPress={() => {
                  if (!expired(request.expiresAt)) send({ action: 'dismiss_access', requestId: request.id });
                }}
              />
            </View>
          )}
        </View>
      ))}
    </View>
  );
}

function MailboxButton({
  label,
  onPress,
  selected,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  selected?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      className={`rounded-button px-3 py-2 ${selected ? 'bg-tint-blue' : 'bg-tint-secondary'}`}
      disabled={disabled}
      onPress={onPress}
    >
      <Text className={disabled ? 'text-text-low text-text14' : 'text-text-hi text-text14'}>
        {label}
      </Text>
    </Pressable>
  );
}

export function BotMailboxSettings({ computers }: { computers: PairedComputerSummary[] }) {
  const router = useRouter();
  const [computer, setComputer] = useState<PairedComputerSummary>();
  return (
    <View className="border-t border-border-subtle px-4 py-3 gap-2">
      <Text accessibilityRole="header" className="text-text-hi text-text14">Bot mailbox</Text>
      <MailboxButton
        label="Saved shortcuts and workspace status"
        onPress={() => router.push('/(main)/bots')}
      />
      {computers.map((item) => (
        <MailboxButton
          key={item.bridgeId}
          label={`Manage Bot mailbox · ${item.computerName}`}
          onPress={() => setComputer(item)}
        />
      ))}
      {computer && computers.some(({ bridgeId }) => bridgeId === computer.bridgeId) && (
        <MailboxSheet key={computer.bridgeId} computer={computer} close={() => setComputer(undefined)} />
      )}
    </View>
  );
}

function MailboxSheet({ computer, close }: { computer: PairedComputerSummary; close: () => void }) {
  const { tokens } = useTheme();
  const working = useRef(false);
  const readSequence = useRef(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [mailbox, setMailbox] = useState<MailboxPhoneState>();
  const [error, setError] = useState<string>();
  const [botId, setBotId] = useState('');
  const [userId, setUserId] = useState('');
  const [cloudSessionId, setCloudSessionId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [status, setStatus] = useState(true);
  const [start, setStart] = useState(false);
  const [days, setDays] = useState('1');
  const [addingManually, setAddingManually] = useState(false);
  const [copiedCheckIn, setCopiedCheckIn] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const refresh = useCallback(async () => {
    const sequence = ++readSequence.current;
    setLoading(true);
    setMailbox(undefined);
    setError(undefined);
    try {
      const { mailbox: next } = await readBotMailbox(computer.bridgeId, true);
      if (sequence === readSequence.current) setMailbox(next);
    } catch (cause) {
      if (sequence === readSequence.current) setError(mailboxReadError(cause));
    } finally {
      if (sequence === readSequence.current) setLoading(false);
    }
  }, [computer.bridgeId]);
  const invalidateRead = useCallback(() => { readSequence.current++; }, []);

  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => {
      invalidateRead();
      subscription.remove();
    };
  }, [invalidateRead, refresh]);

  async function send(command: MailboxPhoneCommand) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = await requestBotMailbox(computer.bridgeId, command);
      readSequence.current++;
      setLoading(false);
      setMailbox(next);
    } catch (cause) {
      if (cause instanceof ComputerBridgeError &&
        (cause.code === 'mailbox_access_unavailable' || cause.code === 'mailbox_access_same_creator')) {
        setError(cause.message);
        return;
      }
      if (command.action === 'allow_access' || command.action === 'allow_all_access' || command.action === 'dismiss_access') {
        setError('Could not update the Bot access request. Refresh and try again.');
        return;
      }
      setMailbox(undefined);
      setError(mailboxReadError(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const parsedGrant = phoneBotGrantInputSchema.safeParse({
    botId: botId.trim(),
    userId: userId.trim(),
    cloudSessionId: cloudSessionId.trim(),
    workspaceId,
    status,
    start,
    durationDays: /^([1-9]|[12][0-9]|30)$/.test(days) ? Number(days) : NaN,
  });
  const grantField = parsedGrant.error?.issues[0]?.path[0];
  const grantError =
    grantField === 'botId'
      ? 'Bot ID must start with bot- and contain 5 to 128 letters, numbers, hyphens, or underscores.'
      : grantField === 'userId'
        ? 'Devin creator user ID must contain 1 to 128 letters, numbers, hyphens, or underscores.'
        : grantField === 'cloudSessionId'
          ? 'Cloud session ID must start with devin- and contain at most 128 letters, numbers, hyphens, or underscores.'
          : grantField === 'workspaceId' ||
              !mailbox?.workspaces.some((workspace) => workspace.id === workspaceId)
            ? 'Choose an available workspace.'
            : grantField === 'durationDays'
              ? 'Enter an expiry from 1 to 30 days.'
              : !status && !start
                ? 'Choose at least one action.'
                : undefined;

  function save() {
    if (parsedGrant.success && !grantError) send({ action: 'grant', grant: parsedGrant.data });
  }

  const inputClass = 'rounded-button bg-surface1 px-3 py-2 text-text-hi text-text14';
  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <MailboxSafeArea>
        <ScrollView className="px-5" contentContainerClassName="gap-3 pb-10">
          <Text accessibilityRole="header" className="text-text-hi text-text20">
            Bot mailbox · {computer.computerName}
          </Text>
          <MailboxButton label="Close Bot mailbox" onPress={close} />
          <MailboxButton
            label="Refresh grants and start requests"
            disabled={busy || loading}
            onPress={refresh}
          />
          {error && (
            <Text accessibilityRole="alert" className="text-failed text-text14">
              {error}
            </Text>
          )}
          {loading && <Text className="text-text-mid text-text14">Loading mailbox…</Text>}
          {mailbox?.configured === false && (
            <Text className="text-text-mid text-text14">
              Off. Enable the mailbox in Connector on your Mac or PC.
            </Text>
          )}
          {mailbox?.configured && (
            <>
              <Text className="text-text-mid text-text14">Enabled</Text>
              <MailboxButton label={advanced ? 'Hide Advanced' : 'Advanced'} onPress={() => setAdvanced(!advanced)} />
              {advanced && <Text selectable className="text-text-mid text-text14">Mailbox tag: {mailbox.tag}</Text>}
              {advanced && <MailboxButton
                label={copiedCheckIn ? 'Bot check-in message copied' : 'Copy Bot check-in message'}
                onPress={() => {
                  Clipboard.setString(
                    `In a dedicated Cloud session tagged ${mailbox.tag}, post the following as a Devin-authored message, replacing the example Bot ID and name with your own:\n` +
                    'OTTERIN_MAILBOX_V1 {"action":"hello","botId":"bot-YOUR-ID","name":"Your name"}',
                  );
                  setCopiedCheckIn(true);
                }}
              />}
              <AccessRequests mailbox={mailbox} busy={busy} send={send} />
              <Text accessibilityRole="header" className="text-text-hi text-text16">
                Pending starts
              </Text>
              {!mailbox.pending.length && (
                <Text className="text-text-mid text-text14">No starts awaiting approval.</Text>
              )}
              {mailbox.pending.map((request) => (
                <View key={request.id} className="rounded-card bg-surface1 p-3 gap-2">
                  <Text className="text-text-hi text-text14">
                    {mailbox.grants.find((grant) => grant.botId === request.botId)?.name ?? 'Connected Bot'} · {request.workspaceName}
                  </Text>
                  <Text className="text-text-mid text-text12">
                    Expires {new Date(request.expiresAt).toLocaleTimeString()}
                  </Text>
                  <Text selectable className="text-text-hi text-text14">
                    {request.prompt}
                  </Text>
                  <MailboxButton
                    label="Approve local start"
                    disabled={busy || request.expiresAt <= Date.now()}
                    onPress={() =>
                      confirmAction(
                        {
                          title: 'Start a local session?',
                          message: `Run the Bot prompt shown above in ${request.workspaceName} on ${computer.computerName}?`,
                          confirmLabel: 'Start session',
                        },
                        () => send({ action: 'decide', requestId: request.id, approve: true }),
                      )
                    }
                  />
                  <MailboxButton
                    label="Decline local start"
                    disabled={busy}
                    onPress={() =>
                      send({ action: 'decide', requestId: request.id, approve: false })
                    }
                  />
                </View>
              ))}
              <Text accessibilityRole="header" className="text-text-hi text-text16">
                Bot grants
              </Text>
              {mailbox.grants.map((grant) => (
                <View key={grant.userId} className="rounded-card bg-surface1 p-3 gap-2">
                  <Text className="text-text-hi text-text14">
                    {grant.name ?? 'Connected Bot'}
                  </Text>
                  <Text className="text-text-mid text-text12">
                    {mailbox.workspaces.find((workspace) => workspace.id === grant.workspaceId)
                      ?.name ?? 'Workspace unavailable'}
                  </Text>
                  {advanced && <Text selectable className="text-text-mid text-text12">
                    {grant.botId} · {grant.userId} · {grant.cloudSessionId} · {grant.workspaceId}
                  </Text>}
                  <Text className="text-text-mid text-text12">
                    {[grant.status && 'Read status', grant.start && 'Request starts']
                      .filter(Boolean)
                      .join(', ')}{' '}
                    · Expires {new Date(grant.expiresAt).toLocaleString()}
                  </Text>
                  {mailbox.phoneManagement && (
                    <MailboxButton
                      label="Revoke grant"
                      disabled={busy}
                      onPress={() =>
                        confirmAction(
                          {
                            title: 'Revoke Bot grant?',
                            message: 'Connector will drop queued requests for this Bot.',
                            confirmLabel: 'Revoke',
                            destructive: true,
                          },
                          () => send({ action: 'revoke', userId: grant.userId }),
                        )
                      }
                    />
                  )}
                </View>
              ))}
              {mailbox.phoneManagement ? (
                <>
                  <MailboxButton
                    label="Add manually"
                    selected={addingManually}
                    onPress={() => setAddingManually(!addingManually)}
                  />
                  {addingManually && (
                    <>
                      <Text className="text-text-mid text-text14">
                        Save a new grant or replace the grant with the same creator ID.
                      </Text>
                      {(
                        [
                          ['Bot ID', botId, setBotId],
                          ['Devin creator user ID', userId, setUserId],
                          ['Cloud session ID', cloudSessionId, setCloudSessionId],
                          ['Expires in days', days, setDays],
                        ] as const
                      ).map(([label, value, update]) => (
                        <TextInput
                          key={label}
                          accessibilityLabel={label}
                          placeholder={label}
                          placeholderTextColor={tokens.textLow.hex}
                          className={inputClass}
                          autoCapitalize="none"
                          autoCorrect={false}
                          value={value}
                          onChangeText={update}
                        />
                      ))}
                      <Text className="text-text-hi text-text14">Workspace</Text>
                      {mailbox.workspaces.map((workspace) => (
                        <MailboxButton
                          key={workspace.id}
                          label={`${workspace.name} · ${workspace.id.slice(-8)}`}
                          selected={workspaceId === workspace.id}
                          onPress={() => setWorkspaceId(workspace.id)}
                        />
                      ))}
                      <MailboxButton
                        label="Read workspace status"
                        selected={status}
                        onPress={() => setStatus(!status)}
                      />
                      <MailboxButton
                        label="Request starts (approval required)"
                        selected={start}
                        onPress={() => setStart(!start)}
                      />
                      {grantError && (
                        <Text accessibilityRole="alert" className="text-failed text-text14">
                          {grantError}
                        </Text>
                      )}
                      <MailboxButton
                        label="Save grant"
                        disabled={busy || !parsedGrant.success || Boolean(grantError)}
                        onPress={save}
                      />
                    </>
                  )}
                </>
              ) : (
                <Text className="text-text-mid text-text14">
                  Grant changes are disabled on this iPhone. Enable them in Connector.
                </Text>
              )}
            </>
          )}
        </ScrollView>
        <PrivacyShield />
      </MailboxSafeArea>
    </Modal>
  );
}
