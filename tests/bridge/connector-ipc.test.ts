import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import {
  CONNECTOR_IPC_VERSION,
  connectorEventSchema,
  encodeConnectorEvent,
  parseConnectorCommand,
} from '../../bridge/src/connector-ipc';
import {
  createConnectorPlatformAdapter,
  discoverDevinCliFromPath,
  discoverMacOSDevinSessionDb,
  discoverWindowsDevinSessionDb,
  executableCandidates,
  macOSDevinCliCandidates,
  selectPreferredConnectorAddress,
  windowsDevinCliCandidates,
} from '../../bridge/src/connector-platform';
import { connectorStartupErrorCode } from '../../bridge/src/connector-cli';
import { ConnectorController } from '../../bridge/src/connector-controller';
import type { ConnectorPlatformAdapter } from '../../bridge/src/connector-platform';
import type { DesktopBridgeRunner } from '../../bridge/src/runner';

class EmptySecretStore {
  async get(): Promise<string | null> {
    return null;
  }

  async set(): Promise<void> {}

  async delete(): Promise<void> {}
}

function controllerPlatform(): ConnectorPlatformAdapter {
  return {
    id: 'macos',
    createSecretStore: () => new EmptySecretStore(),
    discoverPrivateAddresses: () => ['100.90.80.70'],
    discoverDevinCli: async () => null,
    discoverDevinSessionDb: async () => null,
  };
}

describe('Otterin Connector platform and IPC boundary', () => {
  it('checks only the roaming Windows session database path', async () => {
    const file = { isFile: () => true, isSymbolicLink: () => false };
    const inspect = jest.fn<Promise<typeof file>, [string]>();
    inspect.mockResolvedValue(file);
    const appData = 'C:\\Users\\tester\\AppData\\Roaming';
    const db = appData + '\\devin\\cli\\sessions.db';
    await expect(
      discoverWindowsDevinSessionDb(
        { NODE_ENV: 'test', APPDATA: appData, LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
        inspect,
      ),
    ).resolves.toBe(db);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith(db);
    inspect.mockRejectedValueOnce(new Error('not readable'));
    await expect(
      discoverWindowsDevinSessionDb({ NODE_ENV: 'test', APPDATA: appData }, inspect),
    ).resolves.toBeNull();
    inspect.mockClear();
    for (const APPDATA of [undefined, 'relative', 'C:relative', '\\\\server\\share']) {
      await expect(
        discoverWindowsDevinSessionDb({ NODE_ENV: 'test', APPDATA }, inspect),
      ).resolves.toBeNull();
    }
    expect(inspect).not.toHaveBeenCalled();
  });

  it('requires an active Tailscale address without a LAN fallback', () => {
    expect(
      selectPreferredConnectorAddress([
        '192.168.1.10',
        '100.90.80.70',
        'fd7a:115c:a1e0::1234:5678',
      ]),
    ).toBe('100.90.80.70');
    expect(() => selectPreferredConnectorAddress(['192.168.1.10'])).toThrow('Tailscale');
    expect(() => selectPreferredConnectorAddress([])).toThrow('Tailscale');
    expect(
      connectorStartupErrorCode(
        new Error('Tailscale is not connected. Connect this computer to Tailscale and try again'),
      ),
    ).toBe('tailscale_unavailable');
    expect(connectorStartupErrorCode(new Error('private startup detail'))).toBe(
      'bridge_start_failed',
    );
  });

  it('discovers only absolute executable candidates from PATH', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devinx-connector-path-'));
    const executable = join(directory, 'devin');
    try {
      await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      await chmod(executable, 0o700);
      expect(
        executableCandidates({ NODE_ENV: 'test', PATH: `${directory}:relative::${directory}` }),
      ).toEqual([executable]);
      await expect(discoverDevinCliFromPath({ NODE_ENV: 'test', PATH: directory })).resolves.toBe(
        executable,
      );
      await chmod(executable, 0o600);
      await expect(
        discoverDevinCliFromPath({ NODE_ENV: 'test', PATH: directory }),
      ).resolves.toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('checks the supported Devin desktop installation when a GUI PATH omits the CLI', () => {
    const candidates = macOSDevinCliCandidates({
      HOME: '/Users/tester',
      NODE_ENV: 'test',
      PATH: '/usr/bin:/bin',
    });

    expect(candidates).toContain(
      '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin',
    );
    expect(candidates).toContain(
      '/Users/tester/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin',
    );
    expect(candidates.every((candidate) => candidate.startsWith('/'))).toBe(true);
  });

  it('checks the official Windows install before absolute Path entries', () => {
    expect(
      windowsDevinCliCandidates({
        NODE_ENV: 'test',
        LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
        Path: 'C:\\Program Files\\Devin;relative;;D:\\Tools',
      }),
    ).toEqual([
      'C:\\Users\\tester\\AppData\\Local\\devin\\cli\\bin\\devin.exe',
      'C:\\Program Files\\Devin\\devin.exe',
      'D:\\Tools\\devin.exe',
    ]);
    expect(windowsDevinCliCandidates({ NODE_ENV: 'test', Path: 'relative;;' })).toEqual([]);
    expect(
      windowsDevinCliCandidates({
        NODE_ENV: 'test',
        LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
      }),
    ).toEqual(['C:\\Users\\tester\\AppData\\Local\\devin\\cli\\bin\\devin.exe']);
  });

  it('derives the read-only Devin session store only from an absolute home', async () => {
    await expect(
      discoverMacOSDevinSessionDb({ NODE_ENV: 'test', HOME: 'relative' }),
    ).resolves.toBeNull();
    await expect(
      discoverMacOSDevinSessionDb({ NODE_ENV: 'test', HOME: '/missing-home' }),
    ).resolves.toBeNull();
  });

  it('strictly validates bounded local connector commands and events', () => {
    const pairingId = 'pairing_1234567890abcdef';
    expect(
      parseConnectorCommand(
        JSON.stringify({
          version: CONNECTOR_IPC_VERSION,
          type: 'approve',
          pairingId,
          allowSessionContent: true,
        }),
      ),
    ).toEqual({
      version: CONNECTOR_IPC_VERSION,
      type: 'approve',
      pairingId,
      allowSessionContent: true,
    });
    expect(() =>
      parseConnectorCommand(
        JSON.stringify({
          version: CONNECTOR_IPC_VERSION,
          type: 'approve',
          pairingId,
          allowSessionContent: true,
          token: 'not-allowed',
        }),
      ),
    ).toThrow();
    expect(() => parseConnectorCommand('{')).toThrow('not valid JSON');
    expect(
      parseConnectorCommand(
        JSON.stringify({
          version: CONNECTOR_IPC_VERSION,
          type: 'update_device',
          deviceId: 'device_1234567890abcdef',
          allowSessionContent: true,
          allowSessionPrompt: false,
          allowSessionCreate: false,
          allowSessionAutoApprove: true,
        }),
      ),
    ).toMatchObject({
      type: 'update_device',
      allowSessionContent: true,
      allowSessionCreate: false,
      allowSessionAutoApprove: true,
    });
    expect(
      parseConnectorCommand(
        JSON.stringify({
          version: CONNECTOR_IPC_VERSION,
          type: 'revoke_device',
          deviceId: 'device_1234567890abcdef',
        }),
      ),
    ).toMatchObject({ type: 'revoke_device' });
    expect(
      parseConnectorCommand(JSON.stringify({ version: CONNECTOR_IPC_VERSION, type: 'reset' })),
    ).toEqual({ version: CONNECTOR_IPC_VERSION, type: 'reset' });

    const line = encodeConnectorEvent({
      version: CONNECTOR_IPC_VERSION,
      type: 'ready',
      transport: 'tailscale_vpn',
      sessionDiscoveryEnabled: true,
      cliDetected: true,
    });
    expect(line.endsWith('\n')).toBe(true);
    expect(connectorEventSchema.parse(JSON.parse(line))).toMatchObject({ type: 'ready' });
    expect(
      connectorEventSchema.parse({
        version: CONNECTOR_IPC_VERSION,
        type: 'devices',
        devices: [
          {
            deviceId: 'device_1234567890abcdef',
            deviceName: 'Frank’s iPhone',
            pairedAt: 1_800_000_000_000,
            status: 'active',
            allowSessionContent: true,
            allowSessionPrompt: false,
            allowSessionCreate: false,
            allowSessionAutoApprove: true,
          },
        ],
      }),
    ).toMatchObject({
      type: 'devices',
      devices: [{ deviceName: 'Frank’s iPhone', allowSessionAutoApprove: true }],
    });
    expect(
      connectorEventSchema.parse(
        JSON.parse(
          encodeConnectorEvent({
            version: CONNECTOR_IPC_VERSION,
            type: 'pairing_diagnostic',
            route: 'pairing_submit',
            phase: 'handler',
            status: 404,
          }),
        ),
      ),
    ).toEqual({
      version: CONNECTOR_IPC_VERSION,
      type: 'pairing_diagnostic',
      route: 'pairing_submit',
      phase: 'handler',
      status: 404,
    });
    expect(
      connectorEventSchema.parse({
        version: CONNECTOR_IPC_VERSION,
        type: 'pairing_diagnostic',
        route: 'protected_request',
        phase: 'handler',
        status: 200,
      }),
    ).toMatchObject({ route: 'protected_request', status: 200 });
    expect(
      connectorEventSchema.parse({
        version: CONNECTOR_IPC_VERSION,
        type: 'reset_complete',
      }),
    ).toEqual({ version: CONNECTOR_IPC_VERSION, type: 'reset_complete' });
  });

  it('selects only implemented connector platform adapters', () => {
    expect(createConnectorPlatformAdapter('darwin').id).toBe('macos');
    expect(createConnectorPlatformAdapter('win32').id).toBe('windows');
    expect(() => createConnectorPlatformAdapter('linux')).toThrow('Linux');
  });

  it('stops the active controller and confirms protected-state removal before uninstall', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const resetPersistentState = jest.fn<Promise<void>, []>().mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 25);
        }),
    );
    const runner = {
      start: async () => ({
        endpoint: 'http://100.90.80.70:45831/',
        pairingOfferExpiresAt: Date.now() + 60_000,
        sessionDiscoveryEnabled: false,
        transportKind: 'tailscale_vpn' as const,
      }),
      pendingReviews: () => [],
      showPairingOffer: () => Date.now() + 60_000,
      recoverSessionDiscovery: async () => false,
      pairedDevices: () => [],
      resetPersistentState,
      stop: async () => {},
    } as unknown as DesktopBridgeRunner;
    const controller = new ConnectorController({
      input,
      output,
      platform: controllerPlatform(),
      pollIntervalMs: 1,
      createRunner: () => runner,
    });

    const running = controller.run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    input.write(`${JSON.stringify({ version: CONNECTOR_IPC_VERSION, type: 'reset' })}\n`);
    await running;

    expect(resetPersistentState).toHaveBeenCalledTimes(1);
    expect(Buffer.concat(chunks).toString('utf8')).toContain('"type":"reset_complete"');
  });

  it('accepts a UTF-8 BOM before a Connector command', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const resetPersistentState = jest.fn<Promise<void>, []>().mockImplementation(async () => {});
    const runner = {
      start: async () => ({
        endpoint: 'http://100.90.80.70:45831/',
        pairingOfferExpiresAt: Date.now() + 60_000,
        sessionDiscoveryEnabled: false,
        transportKind: 'tailscale_vpn' as const,
      }),
      pendingReviews: () => [],
      showPairingOffer: () => Date.now() + 60_000,
      recoverSessionDiscovery: async () => false,
      pairedDevices: () => [],
      resetPersistentState,
      stop: async () => {},
    } as unknown as DesktopBridgeRunner;
    const controller = new ConnectorController({
      input,
      output,
      platform: controllerPlatform(),
      pollIntervalMs: 1,
      createRunner: () => runner,
    });

    const running = controller.run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    input.write(
      Buffer.concat([
        Buffer.from('\uFEFF', 'utf8'),
        Buffer.from(`${JSON.stringify({ version: CONNECTOR_IPC_VERSION, type: 'reset' })}\n`),
      ]),
    );
    await running;

    expect(resetPersistentState).toHaveBeenCalledTimes(1);
    const encoded = Buffer.concat(chunks).toString('utf8');
    expect(encoded).toContain('"type":"reset_complete"');
    expect(encoded).not.toContain('"code":"command_invalid"');
  });

  it('fails closed when protected Connector state cannot be removed', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    const runner = {
      start: async () => ({
        endpoint: 'http://100.90.80.70:45831/',
        pairingOfferExpiresAt: Date.now() + 60_000,
        sessionDiscoveryEnabled: false,
        transportKind: 'tailscale_vpn' as const,
      }),
      pendingReviews: () => [],
      showPairingOffer: () => Date.now() + 60_000,
      recoverSessionDiscovery: async () => false,
      pairedDevices: () => [],
      resetPersistentState: async () => {
        throw new Error('private Keychain detail');
      },
      stop: async () => {},
    } as unknown as DesktopBridgeRunner;
    const controller = new ConnectorController({
      input,
      output,
      platform: controllerPlatform(),
      pollIntervalMs: 1,
      createRunner: () => runner,
    });

    const running = controller.run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    input.write(`${JSON.stringify({ version: CONNECTOR_IPC_VERSION, type: 'reset' })}\n`);
    await running;

    const encoded = Buffer.concat(chunks).toString('utf8');
    expect(encoded).toContain('"code":"uninstall_failed"');
    expect(encoded).not.toContain('private Keychain detail');
  });
});
