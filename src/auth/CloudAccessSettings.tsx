import { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';

import { useTheme } from '@theme/index';

import { connectCloud, disconnectCloud, useCloudAccess } from './cloudAccess';

export function CloudAccessSettings({ signOutOnly = false }: { signOutOnly?: boolean }) {
  const router = useRouter();
  const { tokens } = useTheme();
  const { enabled, ready, busy } = useCloudAccess();
  const [settingUp, setSettingUp] = useState(false);
  const [pat, setPat] = useState('');
  const [orgId, setOrgId] = useState('');
  const [error, setError] = useState<string>();
  const [retrySignOut, setRetrySignOut] = useState(false);

  async function save() {
    setError(undefined);
    try {
      await connectCloud(pat, orgId);
      setPat('');
      setOrgId('');
      setSettingUp(false);
      setRetrySignOut(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not enable Cloud access.');
    }
  }

  async function signOut() {
    setError(undefined);
    try {
      await disconnectCloud();
      setRetrySignOut(false);
    } catch (failure) {
      setRetrySignOut(true);
      setError(failure instanceof Error ? failure.message : 'Could not sign out of Cloud.');
    }
  }

  if (signOutOnly && !enabled && !retrySignOut) return null;

  return (
    <View className="border-t border-border-subtle">
      {(!signOutOnly || enabled) && (
        <Pressable
          className="flex-row items-center gap-3 px-4 py-3"
          accessibilityRole="switch"
          accessibilityState={{ checked: enabled, disabled: !ready || busy }}
          accessibilityLabel="Cloud access"
          disabled={!ready || busy}
          onPress={() => {
            if (enabled) signOut();
            else {
              setPat('');
              setOrgId('');
              setError(undefined);
              setSettingUp(!settingUp);
            }
          }}
        >
          <View className="flex-1">
            <Text className="text-text-hi text-text14">Cloud access</Text>
            <Text className="text-text-low text-text12 mt-0.5">
              {enabled
                ? 'On · Turn off to sign out'
                : 'Off · Optional access to Devin Cloud sessions'}
            </Text>
          </View>
          <View
            className={`w-12 h-7 rounded-chip p-0.5 ${enabled ? 'bg-brand' : 'bg-tint-primary'}`}
          >
            <View className={`w-6 h-6 rounded-chip bg-surface2 ${enabled ? 'ml-auto' : ''}`} />
          </View>
        </Pressable>
      )}
      {settingUp && !enabled && (
        <View className="px-4 pb-4 gap-2">
          <Text className="text-text-mid text-text13">
            In Devin, go to Settings → Devin API → PATs. Use a short-lived personal access token
            (PAT) and your organization ID. The token has your Devin permissions and is stored in
            your device Keychain.
          </Text>
          <TextInput
            className="text-text-hi text-text14 bg-surface2 rounded-input px-3 py-2.5"
            placeholder="Personal access token"
            placeholderTextColor={tokens.textLow.hex}
            accessibilityLabel="Personal access token"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            value={pat}
            onChangeText={setPat}
            editable={!busy}
          />
          <TextInput
            className="text-text-hi text-text14 bg-surface2 rounded-input px-3 py-2.5"
            placeholder="Organization ID"
            placeholderTextColor={tokens.textLow.hex}
            accessibilityLabel="Organization ID"
            autoCapitalize="none"
            autoCorrect={false}
            value={orgId}
            onChangeText={setOrgId}
            editable={!busy}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: busy || !pat.trim() || !orgId.trim() }}
            disabled={busy || !pat.trim() || !orgId.trim()}
            className="self-start bg-tint-blue rounded-button px-3 py-2"
            onPress={save}
          >
            <Text className="text-brand-text text-text14">Enable Cloud access</Text>
          </Pressable>
        </View>
      )}
      {enabled && !signOutOnly && (
        <Pressable
          accessibilityRole="button"
          className="self-start px-4 pb-3"
          onPress={() => router.push('/cloud')}
        >
          <Text className="text-brand-text text-text14">Open Cloud sessions</Text>
        </Pressable>
      )}
      {error && (
        <Text accessibilityRole="alert" className="text-failed text-text12 px-4 pb-3">
          {error}
        </Text>
      )}
      {retrySignOut && (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          className="self-start px-4 pb-3"
          onPress={signOut}
        >
          <Text className="text-brand-text text-text14">Retry removing credentials</Text>
        </Pressable>
      )}
    </View>
  );
}
