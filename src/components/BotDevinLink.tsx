import { useState } from 'react';
import { Linking, Modal, Text, TextInput, View } from 'react-native';

import { CloudSessionButton } from '@components/sessions/CloudSessionChrome';
import { parseDevinBotPage, type DevinBotLink } from '@lib/devinBotLinks';

export interface BotLinkTarget {
  botId?: string;
  name?: string;
}

export function BotDevinLink({ botId, name, link, onEdit }: BotLinkTarget & {
  link?: DevinBotLink;
  onEdit: () => void;
}) {
  const [error, setError] = useState<string>();
  const label = name ?? link?.name;

  async function open() {
    const page = link && parseDevinBotPage(link.url, botId);
    if (!page) {
      setError('Invalid Bot link. Save its official Devin page URL again.');
      return;
    }
    try {
      setError(undefined);
      await Linking.openURL(page.url);
    } catch {
      setError('Could not open Devin. Check your connection and try again.');
    }
  }

  return (
    <View className="gap-2">
      {link && <CloudSessionButton label={`Open ${label ?? 'bot'} in Devin`} onPress={open} />}
      <CloudSessionButton
        label={link ? `Edit ${label ?? 'bot'} link` : `Save ${label ?? 'bot'} link`}
        onPress={onEdit}
      />
      {error && <Text accessibilityRole="alert" className="text-failed text-text14">{error}</Text>}
    </View>
  );
}

export function BotDevinLinkEditor({ target, link, onClose, onSave }: {
  target: BotLinkTarget;
  link?: DevinBotLink;
  onClose: () => void;
  onSave: (botId: string, link: DevinBotLink) => Promise<void>;
}) {
  const [url, setUrl] = useState(link?.url ?? '');
  const [name, setName] = useState(target.name ?? link?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function save() {
    if (saving) return;
    const page = parseDevinBotPage(url);
    if (!page) {
      setError('Invalid Bot link. Paste the HTTPS Bot page URL from app.devin.ai.');
      return;
    }
    if (target.botId && page.botId !== target.botId) {
      setError('Invalid Bot link. This URL belongs to a different Bot.');
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const displayName = name.trim();
      await onSave(page.botId, { url: page.url, ...(displayName ? { name: displayName } : {}) });
    } catch {
      setError('Could not save the Bot link on this iPhone. Try again.');
      setSaving(false);
    }
  }

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={() => { if (!saving) onClose(); }}>
      <View className="flex-1 bg-surface0 p-5 gap-3">
        <Text accessibilityRole="header" className="text-text-hi text-text16">Save a Devin Bot link</Text>
        <Text className="text-text-mid text-text14">Paste the Bot page URL from Devin. This shortcut does not change workspace access.</Text>
        <TextInput
          accessibilityLabel="Devin Bot URL"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          className="rounded-card bg-surface1 p-3 text-text-hi"
          value={url}
          maxLength={512}
          onChangeText={setUrl}
        />
        {!target.name && (
          <TextInput
            accessibilityLabel="Bot name (optional)"
            placeholder="Bot name (optional)"
            className="rounded-card bg-surface1 p-3 text-text-hi"
            value={name}
            maxLength={160}
            onChangeText={setName}
          />
        )}
        {error && <Text accessibilityRole="alert" className="text-failed text-text14">{error}</Text>}
        <CloudSessionButton label="Save link" disabled={saving} onPress={save} />
        <CloudSessionButton label="Cancel" disabled={saving} onPress={onClose} />
      </View>
    </Modal>
  );
}
