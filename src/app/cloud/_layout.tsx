import { Redirect, Stack } from 'expo-router';

import { useConnections } from '@auth/ConnectionContext';
import { useCloudAccess } from '@auth/cloudAccess';
import { useTheme } from '@theme/index';

export default function CloudLayout() {
  const { ready, enabled } = useCloudAccess();
  const { isConfigured, isLoading } = useConnections();
  const { tokens } = useTheme();

  if (!ready || (!enabled && isLoading)) return null;
  if (!enabled) return <Redirect href={isConfigured ? '/(main)/sessions' : '/(onboarding)'} />;

  return (
    <Stack
      screenOptions={{ headerShown: false, contentStyle: { backgroundColor: tokens.surface0.hex } }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="[id]" />
    </Stack>
  );
}
