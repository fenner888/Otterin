import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, useSegments } from 'expo-router';

import { useConnections } from '@auth/ConnectionContext';
import {
  ComputerBridgeError,
  disconnectComputer,
  getComputerBridgeVersion,
  removeComputerFromThisIPhone,
} from '@auth/computerBridge';
import { pairComputerFromQrPayload, type ComputerPairingStatus } from '@auth/computerPairing';
import type { PairedComputerSummary } from '@auth/pairedComputers';
import {
  getQrScannerPermissionStatus,
  isQrScannerAvailable,
  requestQrScannerPermission,
} from '@auth/deviceSigning';
import { OtterinQrScanner } from '@components/connections/DevinXQrScanner';
import { OnboardingProgress } from '@components/onboarding/OnboardingProgress';
import {
  ComputerPermissionsSheet,
  type ComputerGrants,
} from '@components/connections/ComputerPermissionsSheet';
import { useComputerGrants } from '@api/bridge/presentation';
import {
  CONNECTOR_RELEASE_PAGE,
  CONNECTOR_SETUP_PROMPT,
  CONNECTOR_UPDATE_NOTICE,
  MAC_CONNECTOR_UPDATE_STEPS,
  WINDOWS_CONNECTOR_STORE_PAGE,
  WINDOWS_CONNECTOR_UPDATE_STEPS,
} from '@lib/connectorSetup';
import {
  isConnectorUpdateRequired,
  MINIMUM_SUPPORTED_CONNECTOR_VERSION,
} from '@lib/connectorVersion';
import { useTheme } from '@theme/index';

const STEPS = [
  'Send the assisted setup prompt to an AI assistant on your local device.',
  'Approve the signed install, Tailscale login, and visible background setting there.',
  'Scan its code, then approve this iPhone in Otterin Connector.',
];

const TAILSCALE_IOS_GUIDE = 'https://tailscale.com/docs/install/ios';
const DEFAULT_COMPUTER_NAME = 'My computer';

const STATUS_COPY: Record<ComputerPairingStatus, string> = {
  validating: 'Checking the pairing code…',
  checking_bridge_identity: 'Verifying the local-device identity…',
  loading_existing_pairing: 'Checking saved local access…',
  creating_device_identity: 'Creating this iPhone’s secure key…',
  preparing_secure_request: 'Preparing the signed pairing request…',
  submitting: 'Making a secure connection…',
  waiting_for_approval: 'Approve this iPhone on your local device.',
  saving: 'Saving the paired device securely…',
  complete: 'Connected.',
};

const styles = StyleSheet.create({
  scanner: { width: '100%', height: '100%' },
});

function grantsFromPermissions(permissions: PairedComputerSummary['permissions']): ComputerGrants {
  return {
    viewSessions: permissions.includes('session:content:read'),
    sendPrompts: permissions.includes('session:prompt:send'),
    startSessions: permissions.includes('session:create'),
  };
}

function ComputerPermissionChips({ computer }: { computer: PairedComputerSummary }) {
  const { tokens } = useTheme();
  const liveGrantInfo = useComputerGrants(computer.bridgeId, true);
  const grants = liveGrantInfo?.grants ?? grantsFromPermissions(computer.permissions);
  return (
    <View className="flex-row flex-wrap mt-2">
      {[
        { id: 'viewSessions', label: 'View sessions', allowed: grants.viewSessions },
        { id: 'sendPrompts', label: 'Send prompts', allowed: grants.sendPrompts },
        { id: 'startSessions', label: 'Start sessions', allowed: grants.startSessions },
      ].map(({ id, label, allowed }) => (
        <View
          key={id}
          className={`flex-row items-center rounded-chip px-2 py-1 mr-1.5 mb-1 ${allowed ? 'bg-tint-green' : 'bg-tint-secondary'}`}
          accessible
          accessibilityLabel={`${label} ${allowed ? 'allowed' : 'not allowed'}`}
        >
          <Ionicons
            name={allowed ? 'checkmark' : 'close'}
            size={12}
            color={allowed ? tokens.finished.hex : tokens.textLow.hex}
          />
          <Text className={`ml-1 text-text11 ${allowed ? 'text-finished' : 'text-text-low'}`}>
            {label}
          </Text>
        </View>
      ))}
    </View>
  );
}

type ScreenPhase = 'intro' | 'requesting_permission' | 'scanning' | 'pairing' | 'success';

function pairingFailureMessage(error: unknown, stage: ComputerPairingStatus | null): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === 'pairing_version_incompatible') {
    return 'This pairing code uses a different connection version. Update Otterin on this iPhone and Otterin Connector on your local device, then scan again.';
  }
  if (code === 'pairing_code_expired') {
    return 'This pairing code expired. Generate a new code in Otterin Connector and scan it promptly. Check that both devices use automatic date and time.';
  }
  if (code === 'pairing_code_invalid') {
    return 'This is not a supported Otterin pairing code. Scan the code shown inside Otterin Connector.';
  }
  if (code === 'ERR_PINNED_HTTPS_NETWORK') {
    return 'Otterin could not reach Otterin Connector. Confirm Tailscale is connected on this iPhone and local device, then generate a new code.';
  }
  if (code === 'unavailable' && stage === 'submitting') {
    return 'The signed request could not reach Otterin Connector through Tailscale.';
  }
  if (code === 'ERR_PINNED_HTTPS_CERTIFICATE_MISMATCH') {
    return 'The pairing code no longer matches Otterin Connector. Generate a new code and scan it again.';
  }
  if (
    code === 'ERR_PINNED_HTTPS_INVALID_INPUT' ||
    code === 'ERR_PINNED_HTTPS_INVALID_RESPONSE' ||
    code === 'ERR_PINNED_HTTPS_RESPONSE_TOO_LARGE'
  ) {
    return 'Otterin and Otterin Connector are not using a compatible secure connection. Update both and try again.';
  }
  if (stage === 'checking_bridge_identity') {
    return 'This iPhone could not verify the Connector identity in the pairing code.';
  }
  if (stage === 'loading_existing_pairing') {
    return 'This iPhone could not validate its saved local pairing state.';
  }
  if (stage === 'creating_device_identity') {
    return 'This iPhone could not create its secure local-device signing key in Keychain.';
  }
  if (stage === 'preparing_secure_request') {
    return 'This iPhone could not prepare the signed pairing request.';
  }
  return 'Pairing could not be completed. Generate a new code in Otterin Connector and try again.';
}

export default function ComputerConnectionScreen() {
  const router = useRouter();
  const { returnTo } = useLocalSearchParams();
  const inOnboarding = useSegments()[0] === '(onboarding)';
  const { tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const { computers = [], refreshComputers } = useConnections();
  const [computerName, setComputerName] = useState(DEFAULT_COMPUTER_NAME);
  const [nameEdited, setNameEdited] = useState(false);
  const [phase, setPhase] = useState<ScreenPhase>('intro');
  const [pairingStatus, setPairingStatus] = useState<ComputerPairingStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [howItWorksOpen, setHowItWorksOpen] = useState<boolean | null>(null);
  const [selectedComputer, setSelectedComputer] = useState<PairedComputerSummary | null>(null);
  const [removingBridgeId, setRemovingBridgeId] = useState<string | null>(null);
  const [updateRequiredBridgeIds, setUpdateRequiredBridgeIds] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const expanded = howItWorksOpen ?? computers.length === 0;
  const selectedComputerGrantInfo = useComputerGrants(
    selectedComputer?.bridgeId ?? '',
    selectedComputer !== null,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (computers.length === 0) return undefined;
    let cancelled = false;
    Promise.all(
      computers.map(async (computer) => {
        try {
          const status = await getComputerBridgeVersion(computer.bridgeId);
          return status.kind === 'legacy' || isConnectorUpdateRequired(status.version)
            ? computer.bridgeId
            : null;
        } catch {
          return null;
        }
      }),
    ).then((bridgeIds) => {
      if (!cancelled) setUpdateRequiredBridgeIds(new Set(bridgeIds.filter(Boolean) as string[]));
    });
    return () => {
      cancelled = true;
    };
  }, [computers]);

  function resetForRetry(message?: string) {
    abortRef.current?.abort();
    abortRef.current = null;
    setPhase('intro');
    setPairingStatus(null);
    setError(message ?? null);
  }

  function goBack() {
    abortRef.current?.abort();
    router.back();
  }

  function confirmDisconnect(bridgeId: string, computerLabel: string) {
    Alert.alert(
      `Disconnect ${computerLabel}?`,
      'This revokes this iPhone on the local device, then erases its local pairing key.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disconnect',
          style: 'destructive',
          onPress: () => {
            setRemovingBridgeId(bridgeId);
            disconnectComputer(bridgeId)
              .then(refreshComputers)
              .catch((disconnectError: unknown) => {
                if (
                  disconnectError instanceof ComputerBridgeError &&
                  disconnectError.code === 'unavailable'
                ) {
                  Alert.alert(
                    'Local device unavailable',
                    'Otterin cannot revoke this iPhone on the local device while Connector is offline. You can retry later, or remove the pairing key from this iPhone now. The inactive device record will remain until you revoke it in Otterin Connector.',
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Remove from this iPhone',
                        style: 'destructive',
                        onPress: () => {
                          setRemovingBridgeId(bridgeId);
                          removeComputerFromThisIPhone(bridgeId)
                            .then(refreshComputers)
                            .catch(() =>
                              setError(
                                'The local-device pairing could not be removed securely. Try again.',
                              ),
                            )
                            .finally(() => setRemovingBridgeId(null));
                        },
                      },
                    ],
                  );
                  return;
                }
                setError(
                  'The local device could not be securely disconnected. Open Otterin Connector and try again.',
                );
              })
              .finally(() => setRemovingBridgeId(null));
          },
        },
      ],
    );
  }

  function shareAssistedSetup() {
    setError(null);
    Share.share({
      title: 'Set up Otterin Connector',
      message: CONNECTOR_SETUP_PROMPT,
    }).catch(() => setError('The assisted setup prompt could not be shared. Try again.'));
  }

  async function startScanning() {
    if (!computerName.trim()) {
      setError('Enter a name for this local device.');
      return;
    }
    setError(null);
    setShowSettings(false);
    setPhase('requesting_permission');
    Keyboard.dismiss();
    try {
      if (!isQrScannerAvailable()) {
        throw new Error('scanner_unavailable');
      }
      let permission = await getQrScannerPermissionStatus();
      if (permission === 'notDetermined') permission = await requestQrScannerPermission();
      if (!mountedRef.current) return;
      if (permission !== 'authorized') {
        setShowSettings(permission === 'denied' || permission === 'restricted');
        resetForRetry('Camera access is required to scan the Otterin Connector pairing code.');
        return;
      }
      setPhase('scanning');
    } catch {
      if (!mountedRef.current) return;
      resetForRetry('QR scanning requires the current Otterin iPhone build.');
    }
  }

  async function completePairing(payload: string) {
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('pairing');
    setPairingStatus('validating');
    setError(null);
    let latestStatus: ComputerPairingStatus | null = 'validating';
    try {
      await pairComputerFromQrPayload(payload, {
        computerName: computerName.trim(),
        useConnectorComputerName: !nameEdited,
        signal: controller.signal,
        onStatus: (status) => {
          latestStatus = status;
          if (mountedRef.current && !controller.signal.aborted) setPairingStatus(status);
        },
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      setPhase('success');
      setPairingStatus('complete');
      await refreshComputers();
      if (mountedRef.current && !controller.signal.aborted) {
        router.replace(returnTo === 'bots' ? '/(main)/bots' : '/(main)');
      }
    } catch (pairingError) {
      if (!mountedRef.current) return;
      resetForRetry(
        controller.signal.aborted
          ? 'Pairing was cancelled.'
          : pairingFailureMessage(pairingError, latestStatus),
      );
    }
  }

  function handleScannerError(code: string) {
    const message =
      code === 'invalid_code'
        ? 'That QR code is not a valid Otterin pairing code.'
        : 'The camera could not scan a pairing code. Try again.';
    resetForRetry(message);
  }

  const busy = phase === 'requesting_permission' || phase === 'pairing' || phase === 'success';
  const canScan = computerName.trim().length > 0 && !busy;

  return (
    <SafeAreaView className="flex-1 bg-surface0" edges={['top', 'bottom']}>
      <Modal
        visible={phase === 'scanning'}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => resetForRetry()}
      >
        <View
          className="flex-1 bg-surface0 px-4"
          style={{
            paddingTop: Math.max(insets.top, 16) + 12,
            paddingBottom: Math.max(insets.bottom, 16),
          }}
        >
          <View className="flex-row items-center justify-between mb-3">
            <View className="flex-1 pr-4">
              <Text className="text-text-hi text-text20 font-semibold">Scan pairing code</Text>
              <Text className="text-text-low text-text12 leading-4 mt-1">
                Point your camera at the code shown in Otterin Connector.
              </Text>
            </View>
            <Pressable
              className="w-10 h-10 rounded-full bg-tint-secondary items-center justify-center"
              onPress={() => resetForRetry()}
              accessibilityRole="button"
              accessibilityLabel="Cancel QR scanning"
            >
              <Ionicons name="close" size={22} color={tokens.textMid.hex} />
            </Pressable>
          </View>

          <View className="w-full aspect-square rounded-card overflow-hidden bg-surface2 border border-border">
            <OtterinQrScanner
              active={phase === 'scanning'}
              style={styles.scanner}
              onCode={completePairing}
              onError={handleScannerError}
            />
            <View
              pointerEvents="none"
              className="absolute inset-7 rounded-card border-2 border-brand"
            />
          </View>
          <Text className="text-text-low text-text12 text-center mt-3">
            Hold the code inside the frame.
          </Text>
        </View>
      </Modal>

      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        testID="computer-connection-keyboard-viewport"
      >
        <ScrollView
          contentContainerClassName="px-6 py-8 flex-grow"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
          testID="computer-connection-scroll"
        >
          <Pressable
            className="w-9 h-9 rounded-full bg-tint-secondary items-center justify-center mb-6"
            onPress={goBack}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <Ionicons name="chevron-back" size={18} color={tokens.textMid.hex} />
          </Pressable>

          {inOnboarding && <OnboardingProgress current={3} total={3} />}

          <View className="w-14 h-14 rounded-card bg-tint-blue items-center justify-center mb-5">
            <Ionicons name="desktop-outline" size={27} color={tokens.brandText.hex} />
          </View>
          <Text className="text-text-hi text-text24 font-semibold mb-2">
            Pair a computer
          </Text>
          <Text className="text-text-mid text-text14 leading-5 mb-7">
            Tailscale provides the private route to your computer. Connector provides authorized local
            session access; your Devin sign-in stays there.
          </Text>

          {phase === 'pairing' || phase === 'success' ? (
            <View className="bg-surface1 border border-border-subtle rounded-card px-5 py-6 items-center mb-5">
              {phase === 'pairing' ? (
                <ActivityIndicator size="large" color={tokens.brand.hex} />
              ) : (
                <Ionicons name="checkmark-circle" size={34} color={tokens.finished.hex} />
              )}
              <Text className="text-text-hi text-text14 font-medium mt-4 text-center">
                {pairingStatus ? STATUS_COPY[pairingStatus] : 'Connecting…'}
              </Text>
              {pairingStatus === 'waiting_for_approval' && (
                <Text className="text-text-low text-text12 leading-4 text-center mt-2">
                  Choose metadata-only or read-only session content in Connector. The request
                  expires automatically if it is not approved.
                </Text>
              )}
              {phase === 'pairing' && (
                <Pressable
                  className="mt-4 px-4 py-2"
                  onPress={() => resetForRetry('Pairing was cancelled.')}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel local-device pairing"
                >
                  <Text className="text-link text-text13">Cancel</Text>
                </Pressable>
              )}
            </View>
          ) : (
            <>
              <View className="mb-4">
                <Text className="text-text-mid text-text13 mb-2">Name this computer</Text>
                <TextInput
                  className="bg-surface2 border border-border rounded-input px-4 py-3 text-text14 text-text-hi"
                  value={computerName}
                  onChangeText={(value) => {
                    setNameEdited(true);
                    setComputerName(value);
                  }}
                  onSubmitEditing={Keyboard.dismiss}
                  placeholder={DEFAULT_COMPUTER_NAME}
                  placeholderTextColor={tokens.textLow.hex}
                  maxLength={80}
                  autoCapitalize="words"
                  autoCorrect={false}
                  returnKeyType="done"
                  accessibilityLabel="Paired local-device name"
                />
              </View>

              {error && (
                <View className="mb-4 bg-tint-red rounded-card px-4 py-3">
                  <Text className="text-failed text-text13 leading-5">{error}</Text>
                  {showSettings && (
                    <Pressable
                      className="mt-2 self-start"
                      onPress={() => Linking.openSettings().catch(() => {})}
                      accessibilityRole="button"
                      accessibilityLabel="Open iPhone settings"
                    >
                      <Text className="text-link text-text13 font-medium">Open Settings</Text>
                    </Pressable>
                  )}
                </View>
              )}

              <Pressable
                className={`rounded-button px-buttonPrimaryX py-buttonPrimaryY mb-6 ${canScan ? 'bg-brand' : 'bg-tint-secondary'}`}
                disabled={!canScan}
                onPress={startScanning}
                accessibilityRole="button"
                accessibilityLabel="Scan Otterin Connector pairing code"
              >
                {phase === 'requesting_permission' ? (
                  <ActivityIndicator size="small" color={tokens.textAlwaysWhite.hex} />
                ) : (
                  <Text
                    className={`text-center text-text14 font-medium ${canScan ? 'text-text-always-white' : 'text-text-low'}`}
                  >
                    Scan pairing code
                  </Text>
                )}
              </Pressable>
            </>
          )}

          {computers.length > 0 && (
            <View className="mb-6">
              <Text className="text-text-mid text-text13 mb-2">Paired local devices</Text>
              <View className="rounded-card border border-border-subtle bg-surface1">
                {computers.map((computer, index) => {
                  return (
                    <View
                      key={computer.bridgeId}
                      className={`px-4 py-3 ${index < computers.length - 1 ? 'border-b border-border-subtle' : ''}`}
                    >
                      <Pressable
                        className="flex-row items-start"
                        onPress={() => setSelectedComputer(computer)}
                        accessibilityRole="button"
                        accessibilityLabel={`Permissions for ${computer.computerName}`}
                      >
                        <Ionicons name="desktop-outline" size={18} color={tokens.brandText.hex} />
                        <View className="ml-3 flex-1">
                          <Text className="text-text-hi text-text14">{computer.computerName}</Text>
                          <Text className="mt-0.5 text-text-low text-text12">Tailscale</Text>
                          <ComputerPermissionChips computer={computer} />
                        </View>
                        <View className="self-center ml-2">
                          <Ionicons name="chevron-forward" size={16} color={tokens.textLow.hex} />
                        </View>
                      </Pressable>
                      <Pressable
                        className="self-end px-2 py-1 mt-1"
                        onPress={() => confirmDisconnect(computer.bridgeId, computer.computerName)}
                        disabled={removingBridgeId !== null}
                        accessibilityRole="button"
                        accessibilityLabel={`Disconnect ${computer.computerName}`}
                      >
                        {removingBridgeId === computer.bridgeId ? (
                          <ActivityIndicator size="small" color={tokens.failed.hex} />
                        ) : (
                          <Text className="text-failed text-text12 font-medium">Disconnect</Text>
                        )}
                      </Pressable>
                    </View>
                  );
                })}
              </View>
              <View className="bg-tint-blue border border-border-subtle rounded-card px-4 py-3 mt-3">
                <View className="flex-row items-start">
                  <Ionicons name="arrow-up-circle-outline" size={18} color={tokens.brandText.hex} />
                  <View className="ml-2 flex-1">
                    <Text className="text-text-hi text-text13 font-semibold">
                      {updateRequiredBridgeIds.size > 0
                        ? 'Connector update required'
                        : 'Updating Otterin Connector'}
                    </Text>
                    {updateRequiredBridgeIds.size > 0 && (
                      <Text className="text-text-mid text-text12 leading-4 mt-1">
                        Install Otterin Connector {MINIMUM_SUPPORTED_CONNECTOR_VERSION} or later to
                        keep local sessions compatible.
                      </Text>
                    )}
                    <Text className="text-text-mid text-text12 leading-4 mt-2">
                      {CONNECTOR_UPDATE_NOTICE}
                    </Text>
                    <Text className="text-text-mid text-text12 leading-4 mt-2">
                      {MAC_CONNECTOR_UPDATE_STEPS}
                    </Text>
                    <Text className="text-text-mid text-text12 leading-4 mt-2">
                      {WINDOWS_CONNECTOR_UPDATE_STEPS}
                    </Text>
                    <View className="flex-row mt-2">
                      <Pressable
                        className="mr-4"
                        onPress={() => Linking.openURL(CONNECTOR_RELEASE_PAGE).catch(() => {})}
                        accessibilityRole="link"
                        accessibilityLabel="Open official Otterin Connector update for Mac"
                      >
                        <Text className="text-link text-text12 font-medium">Mac update</Text>
                      </Pressable>
                      <Pressable
                        onPress={() =>
                          Linking.openURL(WINDOWS_CONNECTOR_STORE_PAGE).catch(() => {})
                        }
                        accessibilityRole="link"
                        accessibilityLabel="Open Otterin Connector update in Microsoft Store"
                      >
                        <Text className="text-link text-text12 font-medium">Windows update</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              </View>
            </View>
          )}

          {computers.length === 0 && (
            <View className="bg-surface1 border border-border-subtle rounded-card px-4 py-4 mb-5">
              <View className="flex-row items-start">
                <View className="w-9 h-9 rounded-input bg-tint-blue items-center justify-center mr-3">
                  <Ionicons name="sparkles-outline" size={18} color={tokens.brandText.hex} />
                </View>
                <View className="flex-1">
                  <Text className="text-text-hi text-text14 font-semibold">
                    Set up Otterin Connector
                  </Text>
                  <Text className="text-text-mid text-text12 leading-4 mt-1">
                    Tailscale alone does not expose Devin sessions. Send a guarded setup prompt to
                    install the signed local service that connects Otterin to Devin for Terminal.
                  </Text>
                </View>
              </View>

              <Pressable
                className="bg-brand rounded-button px-buttonPrimaryX py-buttonPrimaryY mt-4"
                onPress={shareAssistedSetup}
                accessibilityRole="button"
                accessibilityLabel="Share assisted Otterin Connector setup prompt"
              >
                <View className="flex-row items-center justify-center">
                  <Ionicons name="share-outline" size={17} color={tokens.textAlwaysWhite.hex} />
                  <Text className="text-text-always-white text-text14 font-medium ml-2">
                    Send assisted setup prompt
                  </Text>
                </View>
              </Pressable>

              <View className="flex-row mt-3">
                <Pressable
                  className="flex-1 border border-border rounded-button px-3 py-buttonPrimaryY mr-1.5"
                  onPress={() => Linking.openURL(CONNECTOR_RELEASE_PAGE).catch(() => {})}
                  accessibilityRole="link"
                  accessibilityLabel="Open official Otterin Connector release for Mac"
                >
                  <Text className="text-text-hi text-text13 font-medium text-center">
                    Mac release
                  </Text>
                </Pressable>
                <Pressable
                  className="flex-1 border border-border rounded-button px-3 py-buttonPrimaryY ml-1.5"
                  onPress={() => Linking.openURL(WINDOWS_CONNECTOR_STORE_PAGE).catch(() => {})}
                  accessibilityRole="link"
                  accessibilityLabel="Open Otterin Connector in Microsoft Store"
                >
                  <Text className="text-text-hi text-text13 font-medium text-center">
                    Windows Store
                  </Text>
                </Pressable>
              </View>

              <Text className="text-text-low text-text11 leading-4 text-center mt-3">
                Already installed? Name this computer and scan its pairing code above.
              </Text>
            </View>
          )}

          <View className="mb-5">
            <Pressable
              className="flex-row items-center justify-between py-3"
              onPress={() => setHowItWorksOpen(!expanded)}
              accessibilityRole="button"
              accessibilityLabel="How it works"
              accessibilityState={{ expanded }}
            >
              <Text className="text-text-mid text-text13">How it works</Text>
              <Ionicons
                name={expanded ? 'chevron-up' : 'chevron-down'}
                size={18}
                color={tokens.textLow.hex}
              />
            </Pressable>
            {expanded && (
              <>
                <Text className="text-text-mid text-text13 mb-2">Private connection</Text>
                <View className="bg-tint-blue rounded-card px-4 py-3 mb-4">
                  <View className="flex-row items-start">
                    <Ionicons
                      name="shield-checkmark-outline"
                      size={16}
                      color={tokens.brandText.hex}
                    />
                    <Text className="text-brand-text text-text12 leading-4 ml-2 flex-1">
                      Tailscale supplies the private network. Connector supplies the local Devin
                      service, and Otterin verifies the local device and this iPhone for every
                      request.
                    </Text>
                  </View>
                  <Pressable
                    className="mt-2 self-start"
                    onPress={() => Linking.openURL(TAILSCALE_IOS_GUIDE).catch(() => {})}
                    accessibilityRole="link"
                    accessibilityLabel="Open Tailscale setup guide"
                  >
                    <Text className="text-brand-text text-text12 font-medium">
                      Open Tailscale setup guide
                    </Text>
                  </Pressable>
                </View>

                <View className="bg-surface1 border border-border-subtle rounded-card px-4 py-2 mb-5">
                  {STEPS.map((step, index) => (
                    <View
                      key={step}
                      className={`flex-row items-start py-3 ${index < STEPS.length - 1 ? 'border-b border-border-subtle' : ''}`}
                    >
                      <View className="w-6 h-6 rounded-full bg-tint-blue items-center justify-center mr-3 mt-0.5">
                        <Text className="text-brand-text text-text12 font-medium">{index + 1}</Text>
                      </View>
                      <Text className="text-text-mid text-text14 leading-5 flex-1">{step}</Text>
                    </View>
                  ))}
                </View>
              </>
            )}
          </View>

        </ScrollView>
      </KeyboardAvoidingView>
      {selectedComputer && (
        <ComputerPermissionsSheet
          visible={selectedComputer !== null}
          onClose={() => setSelectedComputer(null)}
          computerName={selectedComputer.computerName}
          grants={
            selectedComputerGrantInfo?.grants ??
            grantsFromPermissions(selectedComputer.permissions)
          }
          source={selectedComputerGrantInfo?.source ?? 'pairing'}
        />
      )}
    </SafeAreaView>
  );
}
