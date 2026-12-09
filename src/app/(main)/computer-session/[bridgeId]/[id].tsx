import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  ActivityIndicator,
  Alert,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';

import {
  useComputerBridgeFeatures,
  useComputerSessionAccess,
  useComputerSessionActivity,
  useComputerSessionElicitation,
  useComputerCreateOptions,
  useComputerSessionDetail,
  useCancelComputerSession,
  computerSessionAccessQueryKey,
  computerSessionsQueryKey,
  usePromptComputerSession,
  useRespondComputerSessionElicitation,
} from '@api/bridge/queries';
import type { ComputerSessionBoard } from '@api/bridge/queries';
import {
  computerBridgePresentationQueryKey,
  useComputerGrants,
  useComputerPresentation,
} from '@api/bridge/presentation';
import {
  ComputerBridgeError,
  type ComputerElicitationAnswer,
  type ComputerElicitationInteraction,
  type ComputerLoadedSession,
} from '@auth/computerBridge';
import { useConnections } from '@auth/ConnectionContext';
import { useCloudAccess } from '@auth/cloudAccess';
import { computerTransportLabel } from '@auth/pairedComputers';
import { ActivityGroup, groupActivity } from '@components/sessions/ActivityGroup';
import { ComputerPermissionsSheet } from '@components/connections/ComputerPermissionsSheet';
import { DevinMarkdown } from '@components/DevinMarkdown';
import { DevinCompanion } from '@components/pets';
import { ComputerModelPickerSheets } from '@components/sessions/ComputerModelPickerSheets';
import { ComputerHandoffSheet } from '@components/sessions/ComputerHandoffSheet';
import { ComputerElicitationCard } from '@components/sessions/ComputerElicitationCard';
import {
  ComputerInteractionAnsweredRow,
  ComputerInteractionDock,
} from '@components/sessions/ComputerInteractionDock';
import { ComputerPermissionDockItem } from '@components/sessions/ComputerPermissionDockItem';
import { ComputerTerminalQuestionCard } from '@components/sessions/ComputerTerminalQuestionCard';
import { ModelFamilyMark } from '@components/sessions/ModelFamilyMark';
import { KeyboardDismissButton } from '@components/KeyboardDismissButton';
import { VoiceComposerStatus, VoiceMicButton, useVoiceComposer } from '@components/VoiceInput';
import {
  familyForModelId,
  groupComputerModels,
  preferredFamilyVariant,
  splitComputerModelName,
} from '@lib/computer-model-catalog';
import { activityShortLabel } from '@lib/activity-labels';
import { formatFullDate, messageTimeLabels } from '@lib/messageTime';
import { useTheme } from '@theme/index';
import { activityForComputerSession } from '@/pets/devin/activity';
import { localRefreshIntervals } from '@lib/polling';
import { useAppPreferences } from '@store/preferences';

const BRIDGE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const LOCAL_SESSION_ID_PATTERN = /^local_[A-Za-z0-9_-]{43}$/;
const MAXIMUM_HISTORY_REFRESH_ATTEMPTS = 39;

export function devinReplySignature(session: ComputerLoadedSession | undefined): string {
  return JSON.stringify(
    session?.messages
      .filter((message) => message.source === 'devin')
      .map((message) => message.text) ?? [],
  );
}

export function hasSettledNewDevinReply(
  baseline: string,
  previouslyObserved: string | null,
  current: string,
): boolean {
  return current !== baseline && current === previouslyObserved;
}

function singleParameter(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

function publicErrorMessage(error: unknown): string {
  if (!(error instanceof ComputerBridgeError)) {
    return 'The local session could not be loaded.';
  }
  if (
    error.code === 'not_paired' ||
    error.code === 'permission_denied' ||
    error.code === 'authorization_failed'
  ) {
    return 'This iPhone does not have permission to read that local session.';
  }
  if (error.code === 'invalid_response') {
    return 'The paired local device returned an incompatible session history.';
  }
  if (error.code === 'session_in_use') {
    return 'This session is open in Devin Desktop or another Devin client. Close it there, then try again.';
  }
  if (error.code === 'rate_limited') {
    return 'The paired local device is busy. Wait a moment and try again.';
  }
  return 'Open Otterin Connector and confirm the secure local connection is available.';
}

export function promptErrorMessage(error: unknown, computerName?: string): string {
  if (!(error instanceof ComputerBridgeError)) {
    return 'The message could not be sent. Try again.';
  }
  if (error.code === 'busy') {
    return 'Devin is finishing the previous turn. Try again in a moment.';
  }
  if (error.code === 'session_in_use') {
    return 'This session is open in another Devin client. Close it there, then try sending again.';
  }
  if (error.code === 'authorization_failed') {
    return 'This iPhone is no longer authorized. Re-pair this local device in Settings.';
  }
  if (error.code === 'permission_denied') {
    return 'This iPhone does not have permission to steer this session.';
  }
  if (error.code === 'rate_limited') {
    return 'Too many requests were sent. Wait a moment and try again.';
  }
  if (error.code === 'unavailable') {
    return 'Otterin Connector is temporarily unavailable. Confirm it is running on your local device.';
  }
  if (error.code === 'auto_approve_unavailable') {
    return `Auto-approve isn't allowed on ${computerName ?? 'your computer'} (organization policy). Your message wasn't sent.`;
  }
  return 'The message could not be sent. Try again.';
}

function BackButton({ onPress }: { onPress: () => void }) {
  const { tokens } = useTheme();
  return (
    <Pressable
      className="w-9 h-9 rounded-full bg-tint-secondary items-center justify-center mr-3"
      onPress={onPress}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      accessibilityRole="button"
      accessibilityLabel="Go back"
    >
      <Ionicons name="chevron-back" size={18} color={tokens.textMid.hex} />
    </Pressable>
  );
}

function HistoryMessage({
  message,
  daySeparator,
  time,
}: {
  message: ComputerLoadedSession['messages'][number];
  daySeparator?: string;
  time?: string;
}) {
  const [showFullDate, setShowFullDate] = useState(false);
  const isUser = message.source === 'user';
  const hasTimestamp = message.createdAt !== undefined;
  const author = isUser ? 'You' : 'Devin';
  const authorLine = time ? `${author} · ${time}` : author;

  function authorLabel() {
    return (
      <>
        <Text
          className={isUser ? 'mt-1 text-text-low text-text11' : 'mt-1.5 text-text-low text-text11'}
          testID={time ? `message-time-${message.sequence}` : undefined}
        >
          {authorLine}
        </Text>
        {showFullDate && message.createdAt !== undefined && (
          <Text
            className="mt-0.5 text-text-low text-text11"
            testID={`message-full-date-${message.sequence}`}
          >
            {formatFullDate(message.createdAt)}
          </Text>
        )}
      </>
    );
  }

  const messageContent = isUser ? (
    <>
      <View className="rounded-2xl bg-tint-primary px-4 py-3">
        <Text className="text-text-hi text-text14" selectable>
          {message.text}
        </Text>
      </View>
      {authorLabel()}
    </>
  ) : (
    <>
      <DevinMarkdown>{message.text}</DevinMarkdown>
      {authorLabel()}
    </>
  );

  const messageWrapperClass = isUser
    ? 'mb-4 max-w-[88%] self-end items-end'
    : 'mb-5';

  return (
    <>
      {daySeparator && (
        <Text
          className="mb-4 w-full text-center text-text-low text-text11"
          testID="message-day-separator"
        >
          {daySeparator}
        </Text>
      )}
      {hasTimestamp ? (
        <Pressable
          className={messageWrapperClass}
          onLongPress={() => setShowFullDate((visible) => !visible)}
          delayLongPress={350}
          accessibilityLabel={`${author}: ${message.text}`}
          accessibilityHint="Long press to show the full date"
        >
          {messageContent}
        </Pressable>
      ) : (
        <View className={messageWrapperClass}>{messageContent}</View>
      )}
    </>
  );
}

function elicitationSummary(
  response: ComputerElicitationAnswer,
  interaction: ComputerElicitationInteraction | null | undefined,
): string {
  if (response.action !== 'accept' || !interaction) return 'You skipped this question';
  const values = interaction.fields.flatMap((field) => {
    const value = response.content[field.key];
    if (value === undefined) return [];
    if (Array.isArray(value)) {
      return value.map(
        (item) => field.options?.find((option) => option.value === item)?.label ?? item,
      );
    }
    if (typeof value === 'boolean') return [value ? 'Yes' : 'No'];
    return [field.options?.find((option) => option.value === String(value))?.label ?? String(value)];
  });
  return `You answered · ${values.join(', ') || 'Answered'}`.slice(0, 200);
}

export default function ComputerSessionDetailScreen() {
  const parameters = useLocalSearchParams<{
    bridgeId?: string | string[];
    id?: string | string[];
    continuing?: string | string[];
    started?: string | string[];
  }>();
  const bridgeId = singleParameter(parameters.bridgeId);
  const sessionId = singleParameter(parameters.id);
  const continuationPending = singleParameter(parameters.continuing) === '1';
  const startedPending = singleParameter(parameters.started) === '1';
  const steeringPending = continuationPending || startedPending;
  const router = useRouter();
  const { tokens } = useTheme();
  const pollingMode = useAppPreferences((state) => state.pollingMode);
  const autoApproveSessions = useAppPreferences((state) => state.autoApproveSessions);
  const setAutoApproveSession = useAppPreferences((state) => state.setAutoApproveSession);
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const { computers } = useConnections();
  const cloudEnabled = useCloudAccess((state) => state.enabled);
  const [companionActive, setCompanionActive] = useState(false);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const [interactionDockHeight, setInteractionDockHeight] = useState(0);
  const [answeredSummary, setAnsweredSummary] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [steeringActive, setSteeringActive] = useState(steeringPending);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showVariantPicker, setShowVariantPicker] = useState(false);
  const [showPermissions, setShowPermissions] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  const historyRef = useRef<ScrollView>(null);
  const nearBottomRef = useRef(true);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptStartedAt = useRef<number | null>(null);
  const refreshGeneration = useRef(0);
  const continuationRefreshStarted = useRef(false);
  const validParameters =
    BRIDGE_ID_PATTERN.test(bridgeId) && LOCAL_SESSION_ID_PATTERN.test(sessionId);
  const computer = computers.find((item) => item.bridgeId === bridgeId);
  const access = useComputerSessionAccess(bridgeId, validParameters && Boolean(computer));
  const presentationEnabled = validParameters && Boolean(computer) && Boolean(access.data);
  const bridgeFeatures = useComputerBridgeFeatures(bridgeId, presentationEnabled);
  const presentation = useComputerPresentation(bridgeId, presentationEnabled);
  const computerGrants = useComputerGrants(bridgeId, presentationEnabled);
  const mayReadContent = validParameters && Boolean(access.data?.capabilities.sessionLoad);
  const query = useComputerSessionDetail(
    bridgeId,
    sessionId,
    mayReadContent && presentation.settled,
    { timestamps: presentation.data?.messageTimestamps === true },
  );
  const refetchHistory = query.refetch;
  const handoffWorkspace = cloudEnabled && mayReadContent ? query.data?.session.workspaceName : undefined;
  useEffect(() => {
    if (!handoffWorkspace) setShowHandoff(false);
  }, [handoffWorkspace, bridgeId, sessionId]);
  const queryClient = useQueryClient();
  const currentBoard = queryClient.getQueryData<ComputerSessionBoard>(
    computerSessionsQueryKey(computers),
  );
  const listItem = (currentBoard?.sessions ?? [])
    .find((session) => session.bridgeId === bridgeId && session.id === sessionId);
  const refreshLocalSession = useCallback(() => {
    Promise.all([
      queryClient.invalidateQueries({ queryKey: computerBridgePresentationQueryKey }),
      queryClient.invalidateQueries({ queryKey: computerSessionAccessQueryKey }),
      query.refetch(),
    ]).catch(() => {});
  }, [query, queryClient]);
  const workspaceSubtitle =
    listItem?.title !== undefined
      ? (query.data?.session.workspaceName ?? listItem.workspaceName)
      : undefined;
  const sessionActivity = useComputerSessionActivity(bridgeId, sessionId, mayReadContent);
  const activitySupported = bridgeFeatures.data?.activityTimeline === true;
  const activityGroups = activitySupported
    ? groupActivity(query.data?.activity ?? [])
    : new Map();
  const timeLabels = messageTimeLabels(query.data?.messages ?? [], Date.now());
  const activityIndicatorKind =
    activitySupported && sessionActivity.data?.active ? (sessionActivity.data.kind ?? 'thinking') : null;
  const liveTurn =
    activitySupported &&
    steeringActive &&
    promptStartedAt.current !== null &&
    sessionActivity.data?.turn !== undefined &&
    sessionActivity.data.turn.startedAt >= promptStartedAt.current
      ? sessionActivity.data.turn
      : null;
  const prompt = usePromptComputerSession(bridgeId, sessionId);
  const cancel = useCancelComputerSession(bridgeId, sessionId);
  const autoApproveKey = `${bridgeId}:${sessionId}`;
  const autoApproveEnabled = autoApproveSessions[autoApproveKey] === true;
  const autoApproveSupported =
    bridgeFeatures.data?.autoApprove === true && bridgeFeatures.data.autoApproveGranted === true;
  const historyRefreshIntervalMs = localRefreshIntervals(pollingMode).history;
  const canPrompt = Boolean(access.data?.capabilities.sessionPrompt);
  const awaiting =
    sessionActivity.data?.awaiting ??
    (sessionActivity.data?.label === 'Waiting for your answer' ? 'answer' : undefined);
  const awaitingInteraction = awaiting === 'answer' || awaiting === 'approval';
  const mayAnswerQuestions =
    mayReadContent &&
    canPrompt &&
    ((Boolean(bridgeFeatures.data?.sessionElicitation) &&
      Boolean(sessionActivity.data?.active) &&
      sessionActivity.data?.label === 'Waiting for your answer') ||
      (bridgeFeatures.data?.sessionElicitation === true && awaiting === 'answer'));
  const elicitation = useComputerSessionElicitation(bridgeId, sessionId, mayAnswerQuestions);
  const activeElicitation = mayAnswerQuestions ? elicitation.data?.interaction : null;
  const mayApprove =
    mayReadContent &&
    canPrompt &&
    bridgeFeatures.data?.permissionPrompts === true &&
    awaiting === 'approval';
  const terminalQuestions =
    awaiting === 'answer' ? sessionActivity.data?.terminalQuestion?.questions : undefined;
  const terminalQuestionPresent = Boolean(terminalQuestions?.length);
  const connectorQuestionUpdateRequired =
    mayReadContent &&
    canPrompt &&
    sessionActivity.data?.label === 'Waiting for your answer' &&
    bridgeFeatures.data?.sessionElicitation === false;
  const answerElicitation = useRespondComputerSessionElicitation(bridgeId, sessionId);
  const sessionBusy = Boolean(sessionActivity.data?.active);
  const previousSessionBusy = useRef(sessionBusy);
  const composerOverlayHeight = canPrompt && mayReadContent ? Math.max(composerHeight, 160) : 0;
  const interactionDockVisible = Boolean(
    activeElicitation || mayApprove || terminalQuestionPresent || answeredSummary,
  );
  const interactionKey = activeElicitation
    ? `elicitation:${activeElicitation.id}`
    : mayApprove
      ? 'permission:pending'
      : terminalQuestionPresent
        ? `terminal:${JSON.stringify(terminalQuestions)}`
        : null;
  const previousInteractionKey = useRef<string | null>(null);
  const computerName = computer?.computerName ?? 'your computer';
  const terminalHint = `Answer in Terminal on ${computerName}`;
  const localOptions = useComputerCreateOptions(bridgeId, canPrompt && Boolean(computer));
  const localModels = useMemo(() => localOptions.data?.models ?? [], [localOptions.data?.models]);
  const modelFamilies = useMemo(() => groupComputerModels(localModels), [localModels]);
  const selectedFamily = familyForModelId(modelFamilies, selectedModelId);
  const selectedVariant = selectedFamily
    ? preferredFamilyVariant(selectedFamily, selectedModelId)
    : undefined;
  const fallbackModel = splitComputerModelName(query.data?.session.model?.name ?? 'Default model');
  const modelLabel = selectedFamily?.name ?? fallbackModel.family;
  const variantLabel = selectedVariant?.label ?? fallbackModel.variant;
  const canChooseModel = localModels.length > 0 && !localOptions.isLoading && !localOptions.error;
  const companionActivity = activityForComputerSession(sessionActivity.data, steeringActive);
  const voice = useVoiceComposer({
    value: draft,
    onChangeText: setDraft,
    disabled:
      !canPrompt || prompt.isPending || steeringActive || sessionBusy || terminalQuestionPresent,
    hints: {
      repositories: query.data?.session.workspaceName ? [query.data.session.workspaceName] : [],
    },
    scribeContext: {
      destination: computerName,
      repository: query.data?.session.workspaceName,
    },
  });

  useEffect(() => {
    if (selectedModelId !== null || localModels.length === 0) return;
    const currentModelId = query.data?.session.model?.id;
    if (currentModelId && localModels.some((model) => model.id === currentModelId)) {
      setSelectedModelId(currentModelId);
    }
  }, [localModels, query.data?.session.model?.id, selectedModelId]);

  useEffect(() => {
    if (interactionKey && interactionKey !== previousInteractionKey.current) {
      setAnsweredSummary(null);
    }
    previousInteractionKey.current = interactionKey;
  }, [interactionKey]);

  useEffect(() => {
    if (!mayReadContent || !sessionBusy || steeringActive) return;
    const refreshInterval = setInterval(() => {
      if (AppState.currentState === 'active') {
        refetchHistory().catch(() => {});
      }
    }, historyRefreshIntervalMs);
    return () => clearInterval(refreshInterval);
  }, [historyRefreshIntervalMs, mayReadContent, refetchHistory, sessionBusy, steeringActive]);

  useEffect(() => {
    const wasSessionBusy = previousSessionBusy.current;
    previousSessionBusy.current = sessionBusy;
    if (wasSessionBusy && !sessionBusy && !steeringActive) {
      refetchHistory().catch(() => {});
    }
  }, [refetchHistory, sessionBusy, steeringActive]);

  useEffect(() => {
    if (!steeringPending || !mayReadContent || continuationRefreshStarted.current) return;
    continuationRefreshStarted.current = true;
    const generation = refreshGeneration.current + 1;
    refreshGeneration.current = generation;
    let previouslyObserved: string | null = null;
    const refreshUntilComplete = async (attempt: number) => {
      const refreshResult = await query.refetch();
      if (refreshGeneration.current !== generation) return;
      const currentReply = refreshResult.data ? devinReplySignature(refreshResult.data) : '[]';
      if (currentReply !== '[]' && currentReply === previouslyObserved) {
        setSteeringActive(false);
        return;
      }
      previouslyObserved = currentReply === '[]' ? null : currentReply;
      if (attempt >= MAXIMUM_HISTORY_REFRESH_ATTEMPTS) {
        setSteeringActive(false);
        return;
      }
      refreshTimer.current = setTimeout(
        () => refreshUntilComplete(attempt + 1),
        historyRefreshIntervalMs,
      );
    };
    refreshTimer.current = setTimeout(() => refreshUntilComplete(0), historyRefreshIntervalMs);
  }, [steeringPending, historyRefreshIntervalMs, mayReadContent, query]);

  useEffect(
    () => () => {
      refreshGeneration.current += 1;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );

  useEffect(() => {
    const showSubscription = Keyboard.addListener('keyboardDidShow', () => {
      setKeyboardVisible(true);
    });
    const hideSubscription = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardVisible(false);
    });
    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, []);

  function sendPrompt() {
    const text = draft.trim();
    if (!text || !canPrompt || prompt.isPending || steeringActive || sessionBusy) return;
    Keyboard.dismiss();
    setAnsweredSummary(null);
    setSteeringActive(true);
    // The Connector keeps the previous turn until the next prompt starts;
    // the skew slack keeps a just-started turn visible under clock drift.
    promptStartedAt.current = Date.now() - 5_000;
    setPendingText(text);
    setDraft('');
    const generation = refreshGeneration.current + 1;
    refreshGeneration.current = generation;
    const baselineReply = devinReplySignature(query.data);
    const baselineUser = JSON.stringify(
      query.data?.messages
        .filter((message) => message.source === 'user')
        .map((message) => message.text) ?? [],
    );
    prompt.mutate(
      {
        text,
        ...(selectedModelId ? { modelId: selectedModelId } : {}),
        ...(autoApproveSupported ? { autoApprove: autoApproveEnabled } : {}),
      },
      {
        onSuccess: (result) => {
          if (result?.sessionId && result.sessionId !== sessionId) {
            setPendingText(null);
            setSteeringActive(false);
            router.replace(`/computer-session/${bridgeId}/${result.sessionId}?continuing=1`);
            return;
          }
          let observedReply: string | null = null;
          const refreshUntilComplete = async (attempt: number) => {
            const refreshResult = await query.refetch();
            if (refreshGeneration.current !== generation) return;
            if (refreshResult.isSuccess && refreshResult.data) {
              const currentReply = devinReplySignature(refreshResult.data);
              const currentUser = JSON.stringify(
                refreshResult.data.messages
                  .filter((message) => message.source === 'user')
                  .map((message) => message.text),
              );
              if (currentUser !== baselineUser) setPendingText(null);
              if (hasSettledNewDevinReply(baselineReply, observedReply, currentReply)) {
                setPendingText(null);
                setSteeringActive(false);
                promptStartedAt.current = null;
                return;
              }
              observedReply = currentReply === baselineReply ? null : currentReply;
            }
            if (attempt >= MAXIMUM_HISTORY_REFRESH_ATTEMPTS) {
              setPendingText(null);
              setSteeringActive(false);
              promptStartedAt.current = null;
              return;
            }
            refreshTimer.current = setTimeout(
              () => refreshUntilComplete(attempt + 1),
              historyRefreshIntervalMs,
            );
          };
          refreshTimer.current = setTimeout(
            () => refreshUntilComplete(0),
            historyRefreshIntervalMs,
          );
        },
        onError: () => {
          if (refreshGeneration.current === generation) {
            setPendingText(null);
            setDraft(text);
            setSteeringActive(false);
            promptStartedAt.current = null;
          }
        },
      },
    );
  }

  function toggleAutoApprove() {
    if (autoApproveEnabled) {
      setAutoApproveSession(bridgeId, sessionId, false);
      return;
    }
    Alert.alert(
      'Auto-approve commands?',
      "Devin will run commands and edit files in this folder without asking you first. Your organization's rules still apply. Takes effect from your next message.",
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Turn on', onPress: () => setAutoApproveSession(bridgeId, sessionId, true) },
      ],
    );
  }

  function stopTurn() {
    setCancelError(null);
    cancel.mutate(undefined, {
      onSuccess: () => {
        refreshGeneration.current += 1;
        setPendingText(null);
        setSteeringActive(false);
        promptStartedAt.current = null;
      },
      onError: (error) => {
        setCancelError(
          error instanceof ComputerBridgeError && error.code === 'conflict'
            ? `This turn was started in Terminal on ${computerName}. Stop it there.`
            : "Couldn't stop the turn. Try again.",
        );
      },
    });
  }

  function answerQuestion(response: ComputerElicitationAnswer) {
    const baselineReply = devinReplySignature(query.data);
    answerElicitation.mutate(response, {
      onSuccess: () => {
        setAnsweredSummary(elicitationSummary(response, activeElicitation));
        setSteeringActive(true);
        promptStartedAt.current = Date.now() - 5_000;
        const generation = refreshGeneration.current + 1;
        refreshGeneration.current = generation;
        let observedReply: string | null = null;
        const refreshUntilComplete = async (attempt: number) => {
          const refreshResult = await query.refetch();
          if (refreshGeneration.current !== generation) return;
          const currentReply = refreshResult.data
            ? devinReplySignature(refreshResult.data)
            : baselineReply;
          if (hasSettledNewDevinReply(baselineReply, observedReply, currentReply)) {
            setSteeringActive(false);
            promptStartedAt.current = null;
            return;
          }
          observedReply = currentReply === baselineReply ? null : currentReply;
          if (attempt >= MAXIMUM_HISTORY_REFRESH_ATTEMPTS) {
            setSteeringActive(false);
            promptStartedAt.current = null;
            return;
          }
          refreshTimer.current = setTimeout(
            () => refreshUntilComplete(attempt + 1),
            historyRefreshIntervalMs,
          );
        };
        refreshTimer.current = setTimeout(
          () => refreshUntilComplete(0),
          historyRefreshIntervalMs,
        );
      },
    });
  }

  useEffect(() => {
    if (nearBottomRef.current) historyRef.current?.scrollToEnd({ animated: true });
  }, [
    activeElicitation?.id,
    pendingText,
    query.data?.messages.length,
    steeringActive,
    liveTurn?.reply,
    liveTurn?.activity.length,
  ]);

  function handleHistoryScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
    nearBottomRef.current = layoutMeasurement.height + contentOffset.y >= contentSize.height - 80;
  }

  useFocusEffect(
    useCallback(() => {
      setCompanionActive(true);
      return () => setCompanionActive(false);
    }, []),
  );

  return (
    <SafeAreaView className="flex-1 bg-canvas" edges={['top']}>
      <View className="flex-row items-center border-b border-border-subtle px-4 py-3">
        <BackButton onPress={() => router.back()} />
        <View className="flex-1 min-w-0">
          <Text className="text-text-hi text-text16" numberOfLines={1}>
            {listItem?.title ?? query.data?.session.workspaceName ?? 'Local session'}
          </Text>
          {listItem?.title !== undefined && workspaceSubtitle ? (
            <Text className="text-text-low text-text12" numberOfLines={1}>
              {workspaceSubtitle}
            </Text>
          ) : null}
          <View className="mt-0.5 flex-row items-center">
            <Ionicons name="desktop-outline" size={12} color={tokens.brandText.hex} />
            <Text className="ml-1.5 min-w-0 shrink text-brand-text text-text12" numberOfLines={1}>
              {computerName}
            </Text>
            {(activityIndicatorKind || awaitingInteraction) && (
              <>
                <Text className="mx-1.5 text-text-low text-text12">·</Text>
                <View
                  className="min-w-0 shrink flex-row items-center"
                  testID="computer-session-activity-indicator"
                >
                  <View
                    className="mr-1 h-1.5 w-1.5 rounded-dot"
                    style={{
                      backgroundColor:
                        awaitingInteraction ? tokens.brand.hex : tokens.running.hex,
                    }}
                  />
                  <Text
                    className={
                      awaitingInteraction
                        ? 'min-w-0 shrink text-brand-text text-text12'
                        : 'min-w-0 shrink text-text-low text-text12'
                    }
                    numberOfLines={1}
                  >
                    {awaitingInteraction
                      ? 'Waiting for your answer'
                      : activityShortLabel(activityIndicatorKind ?? 'thinking')}
                  </Text>
                </View>
              </>
            )}
            <Text className="mx-1.5 text-text-low text-text12">·</Text>
            <Pressable
              className="shrink-0 flex-row items-center rounded-full bg-tint-secondary px-2 py-0.5"
              onPress={() => setShowPermissions(true)}
              testID="computer-session-permissions-chip"
              accessibilityRole="button"
              accessibilityLabel={`${canPrompt ? 'Steering enabled' : 'Read only'}. Show permissions`}
            >
              {!canPrompt && (
                <Ionicons name="lock-closed-outline" size={11} color={tokens.textLow.hex} />
              )}
              <Text className="mx-1 text-text-low text-text12">
                {canPrompt ? 'Steering enabled' : 'Read only'}
              </Text>
              <Ionicons name="chevron-forward" size={10} color={tokens.textLow.hex} />
            </Pressable>
            {query.data?.session.model && (
              <>
                <Text className="mx-1.5 text-text-low text-text12">·</Text>
                <Text className="min-w-0 shrink text-text-low text-text12" numberOfLines={1}>
                  {query.data.session.model.name}
                </Text>
              </>
            )}
            {computer && (
              <>
                <Text className="mx-1.5 text-text-low text-text12">·</Text>
                <Text className="text-text-low text-text12">
                  {computerTransportLabel(computer.transportKind)}
                </Text>
              </>
            )}
          </View>
        </View>
        {handoffWorkspace && (
          <Pressable
            className="ml-2 min-h-11 justify-center rounded-button bg-tint-secondary px-2"
            accessibilityRole="button"
            onPress={() => setShowHandoff(true)}
          >
            <Text className="text-brand-text text-text12">Hand off</Text>
          </Pressable>
        )}
      </View>

      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Absolute overlays must live inside the flex child KAV shrinks above the keyboard. */}
        <View className="flex-1" testID="computer-session-keyboard-viewport">
          <View className="flex-1">
            {!validParameters || !computer || !mayReadContent ? (
              <View className="flex-1 items-center justify-center px-8">
                <Ionicons name="lock-closed-outline" size={28} color={tokens.textLow.hex} />
                <Text className="mt-4 text-center text-text-hi text-text16">
                  Local history is not available
                </Text>
                <Text className="mt-2 text-center text-text-mid text-text13 leading-5">
                  Pair this iPhone with permission to read session content, then open the session
                  again.
                </Text>
              </View>
            ) : query.isLoading ? (
              <View className="flex-1 items-center justify-center">
                <ActivityIndicator color={tokens.brand.hex} />
                <Text className="mt-3 text-text-mid text-text13">Loading from your local device…</Text>
              </View>
            ) : !query.data ? (
              <View className="flex-1 items-center justify-center px-8">
                <Ionicons name="desktop-outline" size={28} color={tokens.textLow.hex} />
                <Text className="mt-4 text-center text-text-hi text-text16">
                  Could not load local history
                </Text>
                <Text className="mt-2 text-center text-text-mid text-text13 leading-5">
                  {publicErrorMessage(query.error)}
                </Text>
                <Pressable
                  className="mt-5 rounded-card bg-brand px-5 py-3"
                  onPress={refreshLocalSession}
                  accessibilityRole="button"
                  accessibilityLabel="Try loading local session again"
                >
                  <Text className="text-text-always-white text-text14 font-medium">Try again</Text>
                </Pressable>
              </View>
            ) : (
              <ScrollView
                ref={historyRef}
                className="flex-1"
                contentContainerClassName="px-5 pt-5"
                contentContainerStyle={{
                  paddingBottom:
                    composerOverlayHeight + (interactionDockVisible ? interactionDockHeight : 0) + 128,
                }}
                testID="computer-session-history"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                keyboardShouldPersistTaps="handled"
                onScroll={handleHistoryScroll}
                scrollEventThrottle={100}
                onContentSizeChange={() => {
                  if (nearBottomRef.current) historyRef.current?.scrollToEnd({ animated: false });
                }}
                refreshControl={
                  <RefreshControl
                    refreshing={query.isRefetching}
                    onRefresh={refreshLocalSession}
                    tintColor={tokens.brand.hex}
                  />
                }
              >
                {query.data.truncated && (
                  <View className="mb-5 flex-row items-start rounded-card border border-border-subtle bg-surface1 px-3 py-3">
                    <Ionicons
                      name="information-circle-outline"
                      size={16}
                      color={tokens.textMid.hex}
                    />
                    <Text className="ml-2 flex-1 text-text-mid text-text12 leading-4">
                      Older content was omitted to keep this private-device transfer small.
                    </Text>
                  </View>
                )}
                {continuationPending && (
                  <View className="mb-5 flex-row items-start rounded-card border border-border-subtle bg-surface1 px-3 py-3">
                    <Ionicons name="git-branch-outline" size={16} color={tokens.brandText.hex} />
                    <Text className="ml-2 flex-1 text-text-mid text-text12 leading-4">
                      {steeringActive ? 'Continuing' : 'Continued'} in a new local session while
                      the original remains open in Devin Desktop.
                    </Text>
                  </View>
                )}
                {activitySupported && (activityGroups.get(0)?.length ?? 0) > 0 && (
                  <ActivityGroup
                    bridgeId={bridgeId}
                    sessionId={sessionId}
                    groupKey="g0"
                    entries={activityGroups.get(0) ?? []}
                    defaultExpanded={false}
                  />
                )}
                {query.data.messages.length === 0 ? (
                  <View className="items-center py-12">
                    <Text className="text-text-mid text-text14">
                      No replayable text was returned.
                    </Text>
                  </View>
                ) : (
                  query.data.messages.map((message, index) => {
                    const group = activitySupported
                      ? (activityGroups.get(message.sequence) ?? [])
                      : [];
                    const suppressTrailing =
                      liveTurn !== null && message.sequence === query.data.messages.length;
                    return (
                      <View key={message.sequence}>
                        <HistoryMessage
                          message={message}
                          daySeparator={timeLabels[index]?.daySeparator}
                          time={timeLabels[index]?.time}
                        />
                        {group.length > 0 && !suppressTrailing && (
                          <ActivityGroup
                            bridgeId={bridgeId}
                            sessionId={sessionId}
                            groupKey={`g${message.sequence}`}
                            entries={group}
                            defaultExpanded={false}
                          />
                        )}
                      </View>
                    );
                  })
                )}
                {pendingText && (
                  <View className="mb-4 max-w-[88%] self-end items-end opacity-70">
                    <View className="rounded-2xl bg-tint-primary px-4 py-3">
                      <Text className="text-text-hi text-text14">{pendingText}</Text>
                    </View>
                    <Text className="mt-1 text-text-low text-text11">Sending…</Text>
                  </View>
                )}
                {liveTurn && (
                  <ActivityGroup
                    bridgeId={bridgeId}
                    sessionId={sessionId}
                    groupKey={`live-${liveTurn.startedAt}`}
                    entries={liveTurn.activity}
                    live
                    defaultExpanded
                    reply={liveTurn.reply || undefined}
                  />
                )}
                {connectorQuestionUpdateRequired && (
                  <View className="mb-4 flex-row items-start rounded-card border border-border-subtle bg-surface1 px-3 py-3">
                    <Ionicons name="download-outline" size={16} color={tokens.brandText.hex} />
                    <Text className="ml-2 flex-1 text-text-mid text-text12 leading-4">
                      Update Otterin Connector on this local device to answer structured Devin questions from
                      your iPhone.
                    </Text>
                  </View>
                )}
              </ScrollView>
            )}
            {query.data && !interactionDockVisible && (
              <View
                pointerEvents="none"
                className="absolute inset-x-0 px-4 pb-1"
                style={{ bottom: composerOverlayHeight }}
                testID="computer-session-companion-dock"
              >
                <DevinCompanion
                  state={companionActivity.state}
                  size={112}
                  message={companionActivity.message}
                  active={companionActive}
                  travel={companionActivity.travel}
                  travelTrack
                  accessibilityLabel={`Devin companion, ${companionActivity.message ?? companionActivity.state}`}
                />
              </View>
            )}
            {interactionDockVisible && (
              <ComputerInteractionDock
                bottom={composerOverlayHeight}
                maxHeight={window.height * 0.55}
                onHeightChange={(height) =>
                  setInteractionDockHeight((current) =>
                    Math.abs(current - height) < 1 ? current : height,
                  )
                }
              >
                {answeredSummary ? (
                  <ComputerInteractionAnsweredRow sentence={answeredSummary} />
                ) : activeElicitation ? (
                  <ComputerElicitationCard
                    interaction={activeElicitation}
                    pending={answerElicitation.isPending}
                    error={
                      answerElicitation.error
                        ? 'Your answer could not be sent securely. Try again.'
                        : undefined
                    }
                    onRespond={answerQuestion}
                  />
                ) : mayApprove ? (
                  <ComputerPermissionDockItem
                    bridgeId={bridgeId}
                    sessionId={sessionId}
                    onAnswered={setAnsweredSummary}
                  />
                ) : (
                  terminalQuestions?.map((question, index) => (
                    <View className="mb-2" key={`${index}-${question.question}`}>
                      <ComputerTerminalQuestionCard
                        question={question}
                        computerName={computerName}
                      />
                    </View>
                  ))
                )}
              </ComputerInteractionDock>
            )}
          </View>
          {canPrompt && mayReadContent && query.data && (
            <View
              className="absolute inset-x-0 bottom-0 px-4 pt-2"
              style={{ paddingBottom: Math.max(insets.bottom + 8, 16) }}
              onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}
              testID="computer-session-composer-shell"
            >
              {cancelError && <Text className="mb-2 text-failed text-text12">{cancelError}</Text>}
              {autoApproveSupported && autoApproveEnabled && (
                <Text className="mb-2 text-text-mid text-text12">
                  Auto-approve is on. Devin won't ask before running commands.
                </Text>
              )}
              {prompt.error && (
                <Text className="mb-2 text-failed text-text12">
                  {promptErrorMessage(prompt.error, computerName)}
                </Text>
              )}
              <View
                className="rounded-card border border-border px-3 pt-2 pb-2"
                style={{ backgroundColor: tokens.composerSurface.hex }}
                testID="computer-session-composer"
              >
                <TextInput
                  ref={voice.inputRef}
                  className="min-h-[44px] max-h-24 px-1 text-text-hi text-text14"
                  value={draft}
                  onChangeText={(value) => setDraft(value.slice(0, 100_000))}
                  placeholder={
                    terminalQuestionPresent
                      ? terminalHint
                      : 'Send a message to this Devin session…'
                  }
                  placeholderTextColor={tokens.textLow.hex}
                  multiline
                  textAlignVertical="top"
                  editable={
                    !prompt.isPending && !steeringActive && !sessionBusy && !terminalQuestionPresent
                  }
                  accessibilityLabel="Local session message"
                  onSelectionChange={voice.onSelectionChange}
                  onFocus={() => setKeyboardVisible(true)}
                />
                <VoiceComposerStatus voice={voice} />
                <View className={`mt-1 flex-row items-center ${voice.isRecording ? 'hidden' : ''}`}>
                  <Pressable
                    className="mr-1 min-w-0 flex-row items-center rounded-full px-2 py-2"
                    onPress={() => canChooseModel && setShowModelPicker(true)}
                    disabled={!canChooseModel || steeringActive || sessionBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Model: ${modelLabel}`}
                  >
                    <ModelFamilyMark name={modelLabel} size={17} />
                    <Text className="ml-1.5 max-w-24 text-text-mid text-text13" numberOfLines={1}>
                      {modelLabel}
                    </Text>
                    {canChooseModel && (
                      <Ionicons name="chevron-down" size={12} color={tokens.textLow.hex} />
                    )}
                  </Pressable>
                  <Pressable
                    className="min-w-0 flex-row items-center rounded-full px-2 py-2"
                    onPress={() =>
                      selectedFamily &&
                      selectedFamily.variants.length > 1 &&
                      setShowVariantPicker(true)
                    }
                    disabled={
                      !selectedFamily ||
                      selectedFamily.variants.length <= 1 ||
                      steeringActive ||
                      sessionBusy
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`Reasoning and speed: ${variantLabel}`}
                  >
                    <Ionicons name="sparkles-outline" size={14} color={tokens.textMid.hex} />
                    <Text className="ml-1.5 max-w-20 text-text-mid text-text13" numberOfLines={1}>
                      {variantLabel}
                    </Text>
                    {selectedFamily && selectedFamily.variants.length > 1 && (
                      <Ionicons name="chevron-down" size={12} color={tokens.textLow.hex} />
                    )}
                  </Pressable>
                  <View className="ml-auto flex-row items-center gap-1">
                    <KeyboardDismissButton visible={keyboardVisible} />
                    {autoApproveSupported && (
                      <Pressable
                        className="h-10 w-10 items-center justify-center rounded-full"
                        onPress={toggleAutoApprove}
                        accessibilityRole="button"
                        accessibilityLabel={
                          autoApproveEnabled ? 'Auto-approve on' : 'Auto-approve off'
                        }
                        hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
                      >
                        <Ionicons
                          name={autoApproveEnabled ? 'shield-checkmark' : 'shield-outline'}
                          size={19}
                          color={autoApproveEnabled ? tokens.brand.hex : tokens.textMid.hex}
                        />
                      </Pressable>
                    )}
                    <VoiceMicButton
                      voice={voice}
                      disabled={
                        !canPrompt ||
                        prompt.isPending ||
                        steeringActive ||
                        sessionBusy ||
                        terminalQuestionPresent
                      }
                    />
                    {(steeringActive || sessionBusy) && bridgeFeatures.data?.sessionCancel ? (
                      <Pressable
                        className="h-10 w-10 items-center justify-center rounded-full bg-destructive"
                        onPress={stopTurn}
                        disabled={cancel.isPending}
                        accessibilityRole="button"
                        accessibilityLabel="Stop this turn"
                        hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
                      >
                        {cancel.isPending ? (
                          <ActivityIndicator size="small" color={tokens.textAlwaysWhite.hex} />
                        ) : (
                          <Ionicons name="stop" size={18} color={tokens.textAlwaysWhite.hex} />
                        )}
                      </Pressable>
                    ) : (
                      <Pressable
                        className={`h-10 w-10 items-center justify-center rounded-full ${draft.trim() && !prompt.isPending && !steeringActive && !sessionBusy ? 'bg-brand' : 'bg-tint-secondary'}`}
                        onPress={sendPrompt}
                        disabled={!draft.trim() || prompt.isPending || steeringActive || sessionBusy}
                        accessibilityRole="button"
                        accessibilityLabel="Send local session message"
                      >
                        {prompt.isPending ? (
                          <ActivityIndicator size="small" color={tokens.textAlwaysWhite.hex} />
                        ) : (
                          <Ionicons
                            name="arrow-up"
                            size={19}
                            color={draft.trim() ? tokens.textAlwaysWhite.hex : tokens.textLow.hex}
                          />
                        )}
                      </Pressable>
                    )}
                  </View>
                </View>
              </View>
              <View className="flex-row items-center px-1 pt-2">
                <View className="mr-4 flex-row items-center">
                  <Ionicons name="desktop-outline" size={14} color={tokens.textLow.hex} />
                  <Text className="ml-1.5 text-text-low text-text12" numberOfLines={1}>
                    {computerName}
                  </Text>
                </View>
                <View
                  className="min-w-0 flex-1 flex-row items-center"
                  accessibilityLabel={`Workspace: ${query.data.session.workspaceName}`}
                >
                  <Ionicons name="folder-outline" size={15} color={tokens.textLow.hex} />
                  <Text className="ml-1.5 flex-1 text-text-mid text-text12" numberOfLines={1}>
                    {query.data.session.workspaceName}
                  </Text>
                </View>
              </View>
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
      <ComputerModelPickerSheets
        models={localModels}
        selectedModelId={selectedModelId}
        modelVisible={showModelPicker}
        variantVisible={showVariantPicker}
        onSelect={setSelectedModelId}
        onCloseModel={() => setShowModelPicker(false)}
        onCloseVariant={() => setShowVariantPicker(false)}
        catalogSource={localOptions.data?.catalogSource}
        onRefresh={localOptions.refreshCatalog}
        refreshing={localOptions.isRefreshingCatalog}
        refreshError={Boolean(localOptions.refreshCatalogError)}
      />
      {computer && computerGrants && (
        <ComputerPermissionsSheet
          visible={showPermissions}
          onClose={() => setShowPermissions(false)}
          computerName={computer.computerName}
          grants={computerGrants.grants}
          source={computerGrants.source}
        />
      )}
      {showHandoff && handoffWorkspace && (
        <ComputerHandoffSheet
          key={`${bridgeId}:${sessionId}`}
          workspaceName={handoffWorkspace}
          computers={computers}
          onClose={() => setShowHandoff(false)}
        />
      )}
    </SafeAreaView>
  );
}
