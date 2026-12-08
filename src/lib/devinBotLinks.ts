import AsyncStorage from '@react-native-async-storage/async-storage';
import { z } from 'zod';

import { DEVIN_BOT_LINKS_KEY } from './localUserData';

const botPage = /^https:\/\/app\.devin\.ai\/(?:org\/[a-zA-Z0-9_-]{1,128}\/)?bots\/([a-zA-Z0-9_-]{1,124})$/;
const savedLinkSchema = z.object({ url: z.string(), name: z.string().max(160).optional() }).strict();

export type DevinBotLink = z.infer<typeof savedLinkSchema>;
export type DevinBotLinks = Record<string, DevinBotLink>;

export function parseDevinBotPage(input: string, expectedBotId?: string) {
  const url = input.trim();
  const id = botPage.exec(url)?.[1];
  if (!id) return;
  const botId = `bot-${id}`;
  if (expectedBotId !== undefined && botId !== expectedBotId) return;
  return { botId, url };
}

export async function readDevinBotLinks(): Promise<DevinBotLinks> {
  const stored = await AsyncStorage.getItem(DEVIN_BOT_LINKS_KEY);
  if (!stored) return {};
  const record = z.record(z.string(), z.unknown()).safeParse(JSON.parse(stored));
  if (!record.success) return {};
  return Object.fromEntries(Object.entries(record.data).flatMap(([botId, value]) => {
    const saved = savedLinkSchema.safeParse(value);
    return saved.success && parseDevinBotPage(saved.data.url, botId) ? [[botId, saved.data]] : [];
  }));
}

export function writeDevinBotLinks(links: DevinBotLinks) {
  return AsyncStorage.setItem(DEVIN_BOT_LINKS_KEY, JSON.stringify(links));
}
