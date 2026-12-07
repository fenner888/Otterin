import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type PropsWithChildren, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import {
  cloudBotId,
  cloudBotLabel,
  cloudQueryKey,
  listCloudSessions,
  sendCloudHandoff,
} from '@api/cloudSessions';
import { useCloudAccess } from '@auth/cloudAccess';
import { PrivacyShield } from '@components/PrivacyShield';
import { buildCloudHandoff } from '@lib/cloudHandoff';
import { useTheme } from '@theme/index';

const closedStatuses = new Set(['exit', 'error', 'terminated', 'expired']);
const expiredStatusDetails = new Set(['expired', 'contract_expired']);

function HandoffSafeArea({ children }: PropsWithChildren) {
  return (
    <SafeAreaProvider>
      <SafeAreaView className="flex-1 bg-surface0" accessibilityViewIsModal>
        {children}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

export function ComputerHandoffSheet({
  workspaceName,
  onClose,
}: {
  workspaceName: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const { tokens } = useTheme();
  const queryClient = useQueryClient();
  const mappings = useCloudAccess((state) => state.botMappings);
  const [repository, setRepository] = useState('');
  const [branch, setBranch] = useState('');
  const [summary, setSummary] = useState('');
  const [useExisting, setUseExisting] = useState(false);
  const [target, setTarget] = useState<string>();
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const sessions = useInfiniteQuery({
    queryKey: [...cloudQueryKey, 'sessions'],
    queryFn: ({ pageParam, signal }) => listCloudSessions(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last, _, current) =>
      last.has_next_page && last.end_cursor !== current
        ? (last.end_cursor ?? undefined)
        : undefined,
    enabled: useExisting,
    retry: false,
  });
  const bots = new Map(
    (sessions.data?.pages ?? []).flatMap((page) =>
      page.items.flatMap((session) => {
        if (
          closedStatuses.has(session.status) ||
          (session.status_detail && expiredStatusDetails.has(session.status_detail))
        ) {
          return [];
        }
        const bot = cloudBotId(session, mappings);
        return bot ? [[session.session_id, { session, bot }] as const] : [];
      }),
    ),
  );
  const preview = buildCloudHandoff({ workspaceName, repository, branch, summary });
  const destination = useExisting ? target && bots.get(target) : undefined;
  const canSend = Boolean(preview && (!useExisting || destination) && !sending);

  async function confirmHandoff() {
    if (!canSend || !preview || active.current) return;
    const request = new AbortController();
    active.current = request;
    setSending(true);
    setError(undefined);
    try {
      const result = await sendCloudHandoff(
        preview,
        destination ? target : undefined,
        request.signal,
      );
      if (request.signal.aborted) return;
      queryClient.invalidateQueries({ queryKey: cloudQueryKey });
      onClose();
      router.push({ pathname: '/cloud/[id]', params: { id: result.session_id } });
    } catch {
      if (!request.signal.aborted) {
        setError('The handoff could not be confirmed. Check Devin before trying again.');
      }
    } finally {
      if (!request.signal.aborted) {
        active.current = null;
        setSending(false);
      }
    }
  }

  function close() {
    if (!active.current) onClose();
  }

  const inputClass = 'min-h-11 rounded-input bg-surface1 px-3 py-2 text-text-hi text-text14';
  const buttonClass = 'min-h-11 justify-center rounded-button bg-tint-secondary px-3 py-2';

  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <HandoffSafeArea>
        <ScrollView contentContainerClassName="gap-3 px-5 py-4" keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" className="text-text-hi text-text20">
            Hand off to Cloud
          </Text>
          <Text className="text-text-mid text-text14">
            Only the preview below is sent to Devin. No transcript, diff, or files are included.
            Push any work the Cloud session needs to the branch first.
          </Text>
          <TextInput
            accessibilityLabel="Repository"
            placeholder="Repository (owner/name)"
            placeholderTextColor={tokens.textLow.hex}
            className={inputClass}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!sending}
            maxLength={160}
            value={repository}
            onChangeText={setRepository}
          />
          <TextInput
            accessibilityLabel="Branch"
            placeholder="Pushed branch"
            placeholderTextColor={tokens.textLow.hex}
            className={inputClass}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!sending}
            maxLength={160}
            value={branch}
            onChangeText={setBranch}
          />
          <TextInput
            accessibilityLabel="Handoff summary"
            placeholder="Summarize what to continue. Leave out secrets."
            placeholderTextColor={tokens.textLow.hex}
            className={inputClass}
            editable={!sending}
            multiline
            maxLength={1800}
            value={summary}
            onChangeText={setSummary}
          />
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: !useExisting, disabled: sending }}
            className={buttonClass}
            disabled={sending}
            onPress={() => setUseExisting(false)}
          >
            <Text className="text-text-hi text-text14">New Cloud session</Text>
          </Pressable>
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: useExisting, disabled: sending }}
            className={buttonClass}
            disabled={sending}
            onPress={() => setUseExisting(true)}
          >
            <Text className="text-text-hi text-text14">Existing Bot session</Text>
          </Pressable>
          {useExisting && (
            <View className="gap-2">
              {sessions.isLoading && (
                <Text className="text-text-mid text-text14">Loading Cloud sessions…</Text>
              )}
              {sessions.error && (
                <Text accessibilityRole="alert" className="text-failed text-text14">
                  {sessions.error.message}
                </Text>
              )}
              {!sessions.isLoading && !sessions.error && bots.size === 0 && (
                <Text className="text-text-mid text-text14">
                  No Bot-attributed sessions found on the loaded pages.
                </Text>
              )}
              {Array.from(bots, ([id, { session, bot }]) => (
                <Pressable
                  key={id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: target === id, disabled: sending }}
                  className={`${buttonClass} ${target === id ? 'border border-brand' : ''}`}
                  disabled={sending}
                  onPress={() => setTarget(id)}
                >
                  <Text className="text-text-hi text-text14">
                    {session.title || 'Untitled session'}
                  </Text>
                  <Text className="text-text-low text-text12">
                    {cloudBotLabel(bot, mappings)} · {id}
                  </Text>
                </Pressable>
              ))}
              {sessions.hasNextPage && (
                <Pressable
                  accessibilityRole="button"
                  className={buttonClass}
                  disabled={sessions.isFetching || sending}
                  onPress={() => sessions.fetchNextPage()}
                >
                  <Text className="text-brand-text text-text14">Load more sessions</Text>
                </Pressable>
              )}
            </View>
          )}
          <Text accessibilityRole="header" className="text-text-hi text-text16">
            What will be sent
          </Text>
          <Text selectable className="rounded-card bg-surface1 px-3 py-2 text-text-hi text-text14">
            {preview ?? 'Enter the repository, branch, and a short summary to see the exact text.'}
          </Text>
          {error && (
            <Text accessibilityRole="alert" className="text-failed text-text14">
              {error}
            </Text>
          )}
          <View className="flex-row flex-wrap gap-2">
            <Pressable
              accessibilityRole="button"
              className={buttonClass}
              disabled={sending}
              onPress={close}
            >
              <Text className="text-text-hi text-text14">Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSend }}
              disabled={!canSend}
              className={`min-h-11 justify-center rounded-button px-4 ${canSend ? 'bg-brand' : 'bg-tint-secondary'}`}
              onPress={confirmHandoff}
            >
              <Text
                className={
                  canSend ? 'text-text-always-white text-text14' : 'text-text-mid text-text14'
                }
              >
                {sending ? 'Sending…' : 'Confirm handoff'}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
        <PrivacyShield />
      </HandoffSafeArea>
    </Modal>
  );
}
