import { useInfiniteQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  SectionList,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  cloudBotId,
  cloudBotLabel,
  cloudQueryKey,
  cloudSessionStatus,
  listCloudSessions,
  type CloudSession,
} from '@api/cloudSessions';
import { useCloudAccess } from '@auth/cloudAccess';
import { useConnections } from '@auth/ConnectionContext';
import { CloudSessionButton, CloudSessionHeader } from '@components/sessions/CloudSessionChrome';
import { useBotMailboxLabels } from '@lib/useBotMailboxLabels';
import { useTheme } from '@theme/index';

export default function CloudSessionsScreen() {
  const router = useRouter();
  const { tokens } = useTheme();
  const enabled = useCloudAccess((state) => state.enabled);
  const mappings = useCloudAccess((state) => state.botMappings);
  const { computers } = useConnections();
  const findGrantLabel = useBotMailboxLabels(computers ?? [], enabled);
  const query = useInfiniteQuery({
    queryKey: [...cloudQueryKey, 'sessions'],
    queryFn: ({ pageParam, signal }) => listCloudSessions(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last, _, current) =>
      last.has_next_page && last.end_cursor !== current
        ? (last.end_cursor ?? undefined)
        : undefined,
    enabled,
    retry: false,
  });
  const sections = (() => {
    const groups = new Map<string, { title: string; data: CloudSession[] }>();
    const seen = new Set<string>();
    for (const page of query.data?.pages ?? []) {
      for (const session of page.items) {
        if (seen.has(session.session_id)) continue;
        seen.add(session.session_id);
        const grant = findGrantLabel(session);
        const bot = grant ? undefined : cloudBotId(session, mappings);
        const key = grant?.key ?? bot ?? '';
        const group = groups.get(key) ?? {
          title: grant ? `Bot · ${grant.name}` : bot ? `Bot · ${cloudBotLabel(bot, mappings)}` : 'Cloud',
          data: [],
        };
        group.data.push(session);
        groups.set(key, group);
      }
    }
    return Array.from(groups, ([key, group]) => ({ key, ...group }));
  })();

  if (!enabled) return null;

  return (
    <SafeAreaView className="flex-1 bg-surface0" edges={['top']}>
      <CloudSessionHeader title="Sessions" fallback="/(main)/sessions" />
      <View className="flex-row gap-2 px-5 pb-3">
        <Pressable
          accessibilityRole="button"
          className="bg-tint-secondary rounded-button px-4 py-2"
          onPress={() => router.dismissTo('/(main)/sessions')}
        >
          <Text className="text-text-mid text-text14">Local</Text>
        </Pressable>
        <View className="bg-tint-blue rounded-button px-4 py-2">
          <Text className="text-brand-text text-text14">Cloud</Text>
        </View>
      </View>
      <SectionList
        className="flex-1 px-5"
        contentContainerClassName="pb-6"
        stickySectionHeadersEnabled={false}
        sections={sections}
        keyExtractor={(session) => session.session_id}
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={() => query.refetch()}
            tintColor={tokens.brand.hex}
          />
        }
        ListHeaderComponent={
          query.error ? (
            <Text accessibilityRole="alert" className="py-3 text-failed text-text14">
              {query.error.message}
            </Text>
          ) : null
        }
        ListEmptyComponent={
          query.isLoading ? (
            <ActivityIndicator color={tokens.brand.hex} />
          ) : query.isError ? null : (
            <Text className="py-3 text-text-mid text-text14">No Cloud sessions yet</Text>
          )
        }
        renderSectionHeader={({ section }) => (
          <Text className="py-2 text-text-low text-text12 font-medium" accessibilityRole="header">
            {section.title}
          </Text>
        )}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            className="mb-2 bg-surface1 rounded-card border border-border-subtle px-4 py-3"
            onPress={() =>
              router.push({ pathname: '/cloud/[id]', params: { id: item.session_id } })
            }
          >
            <Text className="text-text-hi text-text14" numberOfLines={2}>
              {item.title || 'Untitled session'}
            </Text>
            <Text className="text-text-low text-text12 mt-1">{cloudSessionStatus(item)}</Text>
          </Pressable>
        )}
        ListFooterComponent={
          query.hasNextPage ? (
            <CloudSessionButton
              label="Load more sessions"
              disabled={query.isFetching}
              onPress={() => query.fetchNextPage()}
            />
          ) : null
        }
      />
    </SafeAreaView>
  );
}
