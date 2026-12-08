import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type PropsWithChildren, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import {
  cloudBotId,
  cloudBotLabel,
  cloudQueryKey,
  cloudRepositoryIdentifier,
  listCloudRepositories,
  listCloudSessions,
  sendCloudHandoff,
} from '@api/cloudSessions';
import { useCloudAccess } from '@auth/cloudAccess';
import type { PairedComputerSummary } from '@auth/pairedComputers';
import { PrivacyShield } from '@components/PrivacyShield';
import { buildCloudHandoff, isValidHandoffRepository } from '@lib/cloudHandoff';
import { useBotMailboxLabels } from '@lib/useBotMailboxLabels';
import { useTheme } from '@theme/index';

const closedStatuses = new Set(['exit', 'error', 'terminated', 'expired']);
const expiredStatusDetails = new Set(['expired', 'contract_expired']);

type RepositoryOption = {
  key: string;
  id: string;
  name: string;
  matchesWorkspace: boolean;
};

function matchesWorkspaceName(
  workspaceName: string,
  repoName: string,
  identifier: string,
): boolean {
  const normalizedWorkspace = workspaceName.trim().toLowerCase();
  if (!normalizedWorkspace) return false;
  const lastSegment = identifier.split('/').at(-1)?.toLowerCase();
  return repoName.trim().toLowerCase() === normalizedWorkspace || lastSegment === normalizedWorkspace;
}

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
  computers = [],
}: {
  workspaceName: string;
  onClose: () => void;
  computers?: PairedComputerSummary[];
}) {
  const router = useRouter();
  const { tokens } = useTheme();
  const queryClient = useQueryClient();
  const mappings = useCloudAccess((state) => state.botMappings);
  const [repository, setRepository] = useState('');
  const [pickingRepository, setPickingRepository] = useState(false);
  const [repositoryQuery, setRepositoryQuery] = useState('');
  const [manualEntryOpen, setManualEntryOpen] = useState(false);
  const [manualRepository, setManualRepository] = useState('');
  const [branch, setBranch] = useState('');
  const [summary, setSummary] = useState('');
  const [useExisting, setUseExisting] = useState(false);
  const findGrantLabel = useBotMailboxLabels(computers, useExisting);
  const [target, setTarget] = useState<string>();
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const hasUserChosenRepository = useRef(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const repositories = useInfiniteQuery({
    queryKey: [...cloudQueryKey, 'repositories'],
    queryFn: ({ pageParam, signal }) => listCloudRepositories(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last, _, current) =>
      last.has_next_page && last.end_cursor !== current
        ? (last.end_cursor ?? undefined)
        : undefined,
    retry: false,
  });

  const repositoryOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: RepositoryOption[] = [];
    for (const page of repositories.data?.pages ?? []) {
      for (const item of page.items) {
        const key = `${item.git_connection_id}:${item.provider_repository_id}`;
        const id = cloudRepositoryIdentifier(item);
        if (seen.has(key) || !isValidHandoffRepository(id)) continue;
        seen.add(key);
        options.push({
          key,
          id,
          name: item.repo_name,
          matchesWorkspace: matchesWorkspaceName(workspaceName, item.repo_name, id),
        });
      }
    }
    return options.sort((left, right) => {
      if (left.matchesWorkspace !== right.matchesWorkspace) {
        return left.matchesWorkspace ? -1 : 1;
      }
      return left.id.localeCompare(right.id);
    });
  }, [repositories.data, workspaceName]);

  useEffect(() => {
    if (hasUserChosenRepository.current || repository || repositories.hasNextPage) return;
    const matches = repositoryOptions.filter((option) => option.matchesWorkspace);
    if (matches.length === 1 && matches[0]) {
      setRepository(matches[0].id);
    }
  }, [repositoryOptions, repository, repositories.hasNextPage]);

  const filteredRepositories = useMemo(() => {
    const query = repositoryQuery.trim().toLowerCase();
    if (!query) return repositoryOptions;
    return repositoryOptions.filter(
      (option) =>
        option.id.toLowerCase().includes(query) || option.name.toLowerCase().includes(query),
    );
  }, [repositoryOptions, repositoryQuery]);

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
        const label = findGrantLabel(session)?.name ?? (bot ? cloudBotLabel(bot, mappings) : undefined);
        return label ? [[session.session_id, { session, label }] as const] : [];
      }),
    ),
  );
  const preview = buildCloudHandoff({ workspaceName, repository, branch, summary });
  const destination = useExisting ? target && bots.get(target) : undefined;
  const canSend = Boolean(preview && (!useExisting || destination) && !sending);
  const canUseManualRepository = isValidHandoffRepository(manualRepository);

  function selectRepository(value: string) {
    hasUserChosenRepository.current = true;
    setRepository(value.trim());
    setManualEntryOpen(false);
    setPickingRepository(false);
  }

  function openRepositoryPicker() {
    setRepositoryQuery('');
    setManualRepository(repository);
    setManualEntryOpen(false);
    setPickingRepository(true);
  }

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
    if (active.current) return;
    if (pickingRepository) {
      setPickingRepository(false);
      return;
    }
    onClose();
  }

  const inputClass = 'min-h-11 rounded-input bg-surface1 px-3 py-2.5 text-text-hi text-text16';
  const buttonClass = 'min-h-11 justify-center rounded-button bg-tint-secondary px-3 py-2';
  const showManualInput =
    manualEntryOpen ||
    Boolean(repositories.error) ||
    (!repositories.isLoading && !repositoryQuery.trim() && repositoryOptions.length === 0);

  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <HandoffSafeArea>
        {pickingRepository ? (
          <ScrollView contentContainerClassName="gap-3 px-5 py-4" keyboardShouldPersistTaps="handled">
            <View className="flex-row items-center justify-between gap-2">
              <Text accessibilityRole="header" className="text-text-hi text-text20">
                Choose repository
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Back to handoff"
                className={buttonClass}
                onPress={() => setPickingRepository(false)}
              >
                <Text className="text-text-hi text-text14">Back</Text>
              </Pressable>
            </View>
            <TextInput
              accessibilityLabel="Search repositories"
              placeholder="Search repositories"
              placeholderTextColor={tokens.textLow.hex}
              className={inputClass}
              autoCapitalize="none"
              autoCorrect={false}
              value={repositoryQuery}
              onChangeText={setRepositoryQuery}
            />
            {repositories.isLoading && (
              <Text className="text-text-mid text-text14">Loading repositories…</Text>
            )}
            {repositories.error && (
              <View className="gap-2">
                <Text accessibilityRole="alert" className="text-failed text-text14">
                  {repositories.error.message}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  className={buttonClass}
                  disabled={repositories.isFetching}
                  onPress={() => repositories.refetch()}
                >
                  <Text className="text-brand-text text-text14">Try again</Text>
                </Pressable>
              </View>
            )}
            {!repositories.isLoading && !repositories.error && filteredRepositories.length === 0 && (
              <Text className="text-text-mid text-text14">
                {repositoryQuery.trim()
                  ? 'No repositories match your search.'
                  : 'No connected repositories found in Devin.'}
              </Text>
            )}
            {filteredRepositories.map((option) => {
              const selected = repository === option.id;
              return (
                <Pressable
                  key={option.key}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: sending }}
                  className={`min-h-11 justify-center rounded-button bg-surface1 px-3 py-3 ${selected ? 'border border-brand' : ''}`}
                  disabled={sending}
                  onPress={() => selectRepository(option.id)}
                >
                  <Text className="text-text-hi text-text16">{option.id}</Text>
                  {option.matchesWorkspace && (
                    <Text className="text-brand-text text-text14">Matches workspace</Text>
                  )}
                </Pressable>
              );
            })}
            {repositories.hasNextPage && (
              <Pressable
                accessibilityRole="button"
                className={buttonClass}
                disabled={repositories.isFetching}
                onPress={() => repositories.fetchNextPage()}
              >
                <Text className="text-brand-text text-text14">Load more repositories</Text>
              </Pressable>
            )}
            <View className="gap-2 pt-2">
              {!showManualInput && (
                <Pressable
                  accessibilityRole="button"
                  className={buttonClass}
                  onPress={() => setManualEntryOpen(true)}
                >
                  <Text className="text-brand-text text-text14">Enter repository manually</Text>
                </Pressable>
              )}
              {showManualInput && (
                <View className="gap-2">
                  <Text className="text-text-mid text-text14">
                    Enter a repository not listed above (owner/name).
                  </Text>
                  <TextInput
                    accessibilityLabel="Manual repository"
                    placeholder="Repository (owner/name)"
                    placeholderTextColor={tokens.textLow.hex}
                    className={inputClass}
                    autoCapitalize="none"
                    autoCorrect={false}
                    maxLength={300}
                    value={manualRepository}
                    onChangeText={setManualRepository}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !canUseManualRepository }}
                    disabled={!canUseManualRepository}
                    className={`min-h-11 justify-center rounded-button px-4 ${canUseManualRepository ? 'bg-brand' : 'bg-tint-secondary'}`}
                    onPress={() => selectRepository(manualRepository)}
                  >
                    <Text
                      className={
                        canUseManualRepository
                          ? 'text-text-always-white text-text14'
                          : 'text-text-mid text-text14'
                      }
                    >
                      Use repository
                    </Text>
                  </Pressable>
                </View>
              )}
            </View>
          </ScrollView>
        ) : (
          <ScrollView contentContainerClassName="gap-3 px-5 py-4" keyboardShouldPersistTaps="handled">
            <Text accessibilityRole="header" className="text-text-hi text-text20">
              Hand off to Cloud
            </Text>
            <Text className="text-text-mid text-text14">
              Only the preview below is sent to Devin. No transcript, diff, or files are included.
              Push any work the Cloud session needs to the branch first.
            </Text>
            <View className="gap-1">
              <Text className="text-text-mid text-text14">Repository</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Repository"
                accessibilityState={{ disabled: sending }}
                className="min-h-11 flex-row items-center justify-between gap-2 rounded-input bg-surface1 px-3 py-2.5"
                disabled={sending}
                onPress={openRepositoryPicker}
              >
                <Text
                  className={
                    repository ? 'flex-1 text-text-hi text-text16' : 'flex-1 text-text-mid text-text16'
                  }
                >
                  {repository || (repositories.isLoading ? 'Loading repositories…' : 'Choose a repository')}
                </Text>
                <Text className="text-brand-text text-text14">
                  {repository ? 'Change' : 'Choose'}
                </Text>
              </Pressable>
            </View>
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
                {Array.from(bots, ([id, { session, label }]) => (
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
                    <Text className="text-text-low text-text14">
                      {label} · {id}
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
              {preview ??
                'Choose a repository, enter a branch, and add a short summary to see the exact text.'}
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
        )}
        <PrivacyShield />
      </HandoffSafeArea>
    </Modal>
  );
}
