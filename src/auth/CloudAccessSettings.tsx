import { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';

import { useTheme } from '@theme/index';

import {
  connectCloud,
  disconnectCloud,
  removeCloudBotMapping,
  saveCloudBotMapping,
  useCloudAccess,
} from './cloudAccess';

export function CloudAccessSettings({ signOutOnly = false }: { signOutOnly?: boolean }) {
  const router = useRouter();
  const { tokens } = useTheme();
  const { enabled, ready, busy, botMappings } = useCloudAccess();
  const [settingUp, setSettingUp] = useState(false);
  const [pat, setPat] = useState('');
  const [orgId, setOrgId] = useState('');
  const [error, setError] = useState<string>();
  const [retrySignOut, setRetrySignOut] = useState(false);
  const [botLabel, setBotLabel] = useState('');
  const [botUserId, setBotUserId] = useState('');
  const [editingLabel, setEditingLabel] = useState<string>();

  function resetBotEditor() {
    setBotLabel('');
    setBotUserId('');
    setEditingLabel(undefined);
  }

  async function updateBot(saveMapping: boolean, label: string) {
    setError(undefined);
    try {
      if (saveMapping) await saveCloudBotMapping(label, botUserId, editingLabel);
      else await removeCloudBotMapping(label);
      if (saveMapping || label === editingLabel) resetBotEditor();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update Bot mappings.');
    }
  }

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
      resetBotEditor();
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
      {enabled && !signOutOnly && (
        <View className="gap-2 px-4 pb-3">
          <Text className="text-text-hi text-text14">Bot mappings</Text>
          <Text className="text-text-low text-text12">
            Match a Bot label to its Devin user or service user ID. This does not grant Connector
            access.
          </Text>
          {botMappings.map(({ label, id }) => (
            <View key={label} className="flex-row flex-wrap items-center gap-3">
              <Text className="text-text-hi text-text14">{label}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Edit ${label}`}
                disabled={busy}
                className="min-h-11 justify-center"
                onPress={() => {
                  setEditingLabel(label);
                  setBotLabel(label);
                  setBotUserId(id);
                }}
              >
                <Text className="text-brand-text text-text14">Edit</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove ${label}`}
                disabled={busy}
                className="min-h-11 justify-center"
                onPress={() => updateBot(false, label)}
              >
                <Text className="text-brand-text text-text14">Remove</Text>
              </Pressable>
            </View>
          ))}
          <TextInput
            accessibilityLabel="Bot label"
            placeholder="Bot label"
            placeholderTextColor={tokens.textLow.hex}
            className="rounded-input bg-surface2 px-3 py-2.5 text-text-hi text-text14"
            maxLength={80}
            value={botLabel}
            onChangeText={setBotLabel}
            editable={!busy}
          />
          <TextInput
            accessibilityLabel="Devin user ID"
            placeholder="Devin user or service user ID"
            placeholderTextColor={tokens.textLow.hex}
            className="rounded-input bg-surface2 px-3 py-2.5 text-text-hi text-text14"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={128}
            value={botUserId}
            onChangeText={setBotUserId}
            editable={!busy}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || !botLabel.trim() || !botUserId.trim()}
            className="self-start min-h-11 justify-center"
            onPress={() => updateBot(true, botLabel)}
          >
            <Text className="text-brand-text text-text14">Save Bot mapping</Text>
          </Pressable>
          {editingLabel !== undefined && (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              className="self-start min-h-11 justify-center"
              onPress={resetBotEditor}
            >
              <Text className="text-brand-text text-text14">Cancel editing Bot mapping</Text>
            </Pressable>
          )}
        </View>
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
