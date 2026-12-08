import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, FlatList, Linking, RefreshControl, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  cloudBotId,
  cloudBotLabel,
  cloudQueryKey,
  cloudSessionStatus,
  cloudWebUrl,
  getCloudSession,
  isCloudSessionId,
  listCloudMessages,
} from '@api/cloudSessions';
import { useCloudAccess } from '@auth/cloudAccess';
import { useConnections } from '@auth/ConnectionContext';
import { CloudSessionButton, CloudSessionHeader } from '@components/sessions/CloudSessionChrome';
import { useBotMailboxLabels } from '@lib/useBotMailboxLabels';
import { useTheme } from '@theme/index';

export default function CloudSessionDetailScreen() {
  const { tokens } = useTheme();
  const enabled = useCloudAccess((state) => state.enabled);
  const mappings = useCloudAccess((state) => state.botMappings);
  const { computers } = useConnections();
  const findGrantLabel = useBotMailboxLabels(computers ?? [], enabled);
  const { id } = useLocalSearchParams();
  const sessionId = isCloudSessionId(id) ? id : '';
  const session = useQuery({
    queryKey: [...cloudQueryKey, 'session', sessionId],
    queryFn: ({ signal }) => getCloudSession(sessionId, signal),
    enabled: enabled && !!sessionId,
    retry: false,
  });
  const messages = useInfiniteQuery({
    queryKey: [...cloudQueryKey, 'messages', sessionId],
    queryFn: ({ pageParam, signal }) => listCloudMessages(sessionId, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last, _, current) =>
      last.has_next_page && last.end_cursor !== current
        ? (last.end_cursor ?? undefined)
        : undefined,
    enabled: enabled && !!sessionId,
    retry: false,
  });

  if (!enabled) return null;

  const details = session.data;
  const url = details && cloudWebUrl(details.url);
  const bot = details && cloudBotId(details, mappings);
  const grant = details && findGrantLabel(details);

  return (
    <SafeAreaView className="flex-1 bg-surface0" edges={['top']}>
      <CloudSessionHeader title={details?.title || 'Cloud session'} fallback="/cloud" />
      <FlatList
        className="flex-1 px-5"
        contentContainerClassName="pb-6"
        data={messages.data?.pages.flatMap((page) => page.items) ?? []}
        keyExtractor={(message) => message.event_id}
        refreshControl={
          sessionId ? (
            <RefreshControl
              refreshing={session.isRefetching || messages.isRefetching}
              onRefresh={() => {
                session.refetch();
                messages.refetch();
              }}
              tintColor={tokens.brand.hex}
            />
          ) : undefined
        }
        ListHeaderComponent={
          <View className="gap-2 pb-3">
            {!sessionId && (
              <Text className="text-failed text-text14">Invalid Cloud session link.</Text>
            )}
            {details && (
              <Text className="text-text-low text-text12">
                {cloudSessionStatus(details)} · {grant?.name ?? (bot ? cloudBotLabel(bot, mappings) : 'Cloud')}
              </Text>
            )}
            {url && (
              <CloudSessionButton
                label="Open in Devin"
                onPress={() => Linking.openURL(url).catch(() => {})}
              />
            )}
            {session.error && (
              <Text accessibilityRole="alert" className="text-failed text-text14">
                {session.error.message}
              </Text>
            )}
            {messages.error && messages.error.message !== session.error?.message && (
              <Text accessibilityRole="alert" className="text-failed text-text14">
                {messages.error.message}
              </Text>
            )}
          </View>
        }
        ListEmptyComponent={
          messages.isLoading || session.isLoading ? (
            <ActivityIndicator color={tokens.brand.hex} />
          ) : sessionId && !messages.isError ? (
            <Text className="text-text-mid text-text14">No messages yet</Text>
          ) : null
        }
        renderItem={({ item }) => (
          <View className="mb-2 bg-surface1 rounded-card border border-border-subtle px-4 py-3">
            <Text className="text-text-low text-text12 mb-1">
              {item.source === 'devin' ? 'Devin' : 'User'}
            </Text>
            <Text selectable className="text-text-hi text-text14">
              {item.message}
            </Text>
          </View>
        )}
        ListFooterComponent={
          messages.hasNextPage ? (
            <CloudSessionButton
              label="Load more messages"
              disabled={messages.isFetching}
              onPress={() => messages.fetchNextPage()}
            />
          ) : null
        }
      />
    </SafeAreaView>
  );
}
