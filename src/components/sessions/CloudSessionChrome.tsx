import { Ionicons } from '@expo/vector-icons';
import { useRouter, type Href } from 'expo-router';
import { Pressable, Text, View } from 'react-native';

import { useTheme } from '@theme/index';

export function CloudSessionHeader({ title, fallback }: { title: string; fallback: Href }) {
  const router = useRouter();
  const { tokens } = useTheme();
  return (
    <View className="flex-row items-center px-4 pt-2 pb-3">
      <Pressable
        className="w-9 h-9 rounded-full bg-tint-secondary items-center justify-center mr-3"
        onPress={() => {
          if (router.canGoBack()) router.back();
          else router.replace(fallback);
        }}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="Go back"
      >
        <Ionicons name="chevron-back" size={18} color={tokens.textMid.hex} />
      </Pressable>
      <Text className="text-text-hi text-text20 flex-1" numberOfLines={2}>
        {title}
      </Text>
    </View>
  );
}

export function CloudSessionButton({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      className="self-start bg-tint-secondary rounded-button px-4 min-h-11 justify-center"
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
      disabled={disabled}
    >
      <Text className="text-brand-text text-text14">{label}</Text>
    </Pressable>
  );
}
