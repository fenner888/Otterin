/**
 * Root layout — wires ThemeProvider, TanStack Query, and the
 * SafeAreaProvider. Expo Router file-based routing lives under /src/app.
 */

import '../../global.css';
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import { Stack, Redirect, useSegments } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import NetInfo from '@react-native-community/netinfo';
import { ThemeProvider, useTheme, loadThemePreference } from '@theme/index';
import { ConnectionProvider, useConnections } from '@auth/ConnectionContext';
import { initializeCloudAccess, useCloudAccess } from '@auth/cloudAccess';
import { cloudQueryKey } from '@api/cloudSessions';
import { ErrorBoundary } from '@components/ErrorBoundary';
import { PrivacyShield } from '@components/PrivacyShield';

loadThemePreference();

// TanStack Query has no built-in focus/online detection on React Native —
// without these, refetchOnWindowFocus/refetchOnReconnect are no-ops and
// polling that stops in the background never restarts on foreground.
onlineManager.setEventListener((setOnline) =>
  NetInfo.addEventListener((state) => {
    setOnline(state.isConnected !== false);
  }),
);
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (status) => {
    focusManager.setFocused(status === 'active');
  });
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 30000),
      staleTime: 30_000,
      gcTime: 5 * 60_000,
    },
  },
});

/** Initial route — declarative redirect based on auth state. */
function InitialRoute() {
  const { isConfigured, isLoading } = useConnections();
  const [group, screen] = Array.from(useSegments());

  const inOnboarding = group === '(onboarding)';
  if (group === 'cloud' || (group === '(main)' &&
    (screen === 'bots' || screen === 'settings' || screen === 'privacy'))) return null;

  // Wait for the Keychain check before redirecting — otherwise every
  // authenticated cold start flashes the onboarding screen.
  if (isLoading) return null;

  if (!isConfigured && !inOnboarding) {
    return <Redirect href="/(onboarding)" />;
  }
  if (isConfigured && inOnboarding) {
    return <Redirect href="/(main)" />;
  }
  return null;
}

function ThemedStack() {
  const { name, tokens } = useTheme();
  return (
    <>
      <StatusBar style={name === 'dark' ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: tokens.surface0.hex },
        }}
      >
        <Stack.Screen name="(onboarding)" />
        <Stack.Screen name="(main)" />
        <Stack.Screen name="cloud" />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  useEffect(() => {
    initializeCloudAccess();
    return useCloudAccess.subscribe((state, previous) => {
      if (previous.enabled && !state.enabled) {
        queryClient.cancelQueries({ queryKey: cloudQueryKey });
        queryClient.removeQueries({ queryKey: cloudQueryKey });
      }
    });
  }, []);

  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <ErrorBoundary>
          <ThemeProvider>
            <ConnectionProvider>
              <InitialRoute />
              <ThemedStack />
              <PrivacyShield />
            </ConnectionProvider>
          </ThemeProvider>
        </ErrorBoundary>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}
