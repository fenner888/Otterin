import { useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { requestBotMailbox } from '@auth/computerBridge';
import type { PairedComputerSummary } from '@auth/pairedComputers';
import { confirmAction } from '@lib/confirm';
import { useTheme } from '@theme/index';
import {
  phoneBotGrantInputSchema,
  type MailboxPhoneCommand,
  type MailboxPhoneState,
} from '../../bridge/src/bot-mailbox-schema';
import { PrivacyShield } from './PrivacyShield';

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
  const [computer, setComputer] = useState<PairedComputerSummary>();
  return (
    <View className="border-t border-border-subtle px-4 py-3 gap-2">
      <Text className="text-text-hi text-text14">Bot mailbox</Text>
      {computers.map((item) => (
        <MailboxButton
          key={item.bridgeId}
          label={`Manage Bot mailbox · ${item.computerName}`}
          onPress={() => setComputer(item)}
        />
      ))}
      {computer && computers.some(({ bridgeId }) => bridgeId === computer.bridgeId) && (
        <MailboxSheet computer={computer} close={() => setComputer(undefined)} />
      )}
    </View>
  );
}

function MailboxSheet({ computer, close }: { computer: PairedComputerSummary; close: () => void }) {
  const { tokens } = useTheme();
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [mailbox, setMailbox] = useState<MailboxPhoneState>();
  const [error, setError] = useState<string>();
  const [botId, setBotId] = useState('');
  const [userId, setUserId] = useState('');
  const [cloudSessionId, setCloudSessionId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [status, setStatus] = useState(true);
  const [start, setStart] = useState(false);
  const [days, setDays] = useState('1');

  async function send(command: MailboxPhoneCommand) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setMailbox(await requestBotMailbox(computer.bridgeId, command));
    } catch {
      setMailbox(undefined);
      setError(
        'Mailbox request could not be confirmed. Check Connector and its Start sessions permission, then refresh.',
      );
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
      <SafeAreaView className="flex-1 bg-surface0">
        <ScrollView className="px-5" contentContainerClassName="gap-3 pb-10">
          <Text accessibilityRole="header" className="text-text-hi text-text20">
            Bot mailbox · {computer.computerName}
          </Text>
          <MailboxButton label="Close Bot mailbox" onPress={close} />
          <MailboxButton
            label="Refresh grants and start requests"
            disabled={busy}
            onPress={() => send({ action: 'list' })}
          />
          {!mailbox?.configured && (
            <Text className="text-text-mid text-text14">
              Enable the mailbox in Connector on your Mac or PC. Refresh here to load the grants and
              any requests awaiting approval.
            </Text>
          )}
          {mailbox?.configured && (
            <>
              <Text selectable className="text-text-mid text-text14">
                Mailbox tag: {mailbox.tag}
              </Text>
              <Text accessibilityRole="header" className="text-text-hi text-text16">
                Pending starts
              </Text>
              {!mailbox.pending.length && (
                <Text className="text-text-mid text-text14">No starts awaiting approval.</Text>
              )}
              {mailbox.pending.map((request) => (
                <View key={request.id} className="rounded-card bg-surface1 p-3 gap-2">
                  <Text className="text-text-hi text-text14">
                    {request.botId} · {request.workspaceName}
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
                    {grant.botId} · {grant.userId}
                  </Text>
                  <Text className="text-text-mid text-text12">
                    {grant.cloudSessionId} ·{' '}
                    {mailbox.workspaces.find((workspace) => workspace.id === grant.workspaceId)
                      ?.name ?? 'Workspace unavailable'}
                  </Text>
                  <Text selectable className="text-text-mid text-text12">
                    {grant.workspaceId}
                  </Text>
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
              ) : (
                <Text className="text-text-mid text-text14">
                  Grant changes are disabled on this iPhone. Enable them in Connector.
                </Text>
              )}
            </>
          )}
          {error && (
            <Text accessibilityRole="alert" className="text-failed text-text14">
              {error}
            </Text>
          )}
        </ScrollView>
        <PrivacyShield />
      </SafeAreaView>
    </Modal>
  );
}
