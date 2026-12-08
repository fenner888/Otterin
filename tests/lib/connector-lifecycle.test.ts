import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const connectorSource = readFileSync(
  resolve(__dirname, '../../connector/macos/DevinXConnector.swift'),
  'utf8',
);
const supervisorSource = readFileSync(
  resolve(__dirname, '../../connector/macos/ConnectorProcessSupervisor.swift'),
  'utf8',
);
const updaterSourcePath = resolve(__dirname, '../../connector/macos/ConnectorUpdater.swift');
const updaterSource = readFileSync(updaterSourcePath, 'utf8');

describe('macOS Connector lifecycle', () => {
  it('installs native first-responder Edit commands without changing the Bot access fields', () => {
    expect(connectorSource).toMatch(/func applicationDidFinishLaunching[^\n]*\{\s*installMainMenu\(\)/);
    expect(connectorSource).toContain('let editMenu = NSMenu(title: "Edit")');
    expect(connectorSource).toContain('application.mainMenu = mainMenu');
    expect(connectorSource).toContain('action: NSSelectorFromString(selector)');
    expect(connectorSource).toContain('item.target = nil');
    expect(connectorSource).toContain('modifiers: NSEvent.ModifierFlags = .command');
    expect(connectorSource).toContain('item.keyEquivalentModifierMask = modifiers');
    for (const [title, selector, key] of [
      ['Undo', 'undo:', 'z'], ['Cut', 'cut:', 'x'], ['Copy', 'copy:', 'c'],
      ['Paste', 'paste:', 'v'], ['Select All', 'selectAll:', 'a'],
    ]) {
      expect(connectorSource).toContain(`addEditItem("${title}", "${selector}", "${key}")`);
    }
    expect(connectorSource).toContain('addEditItem("Redo", "redo:", "z", modifiers: [.command, .shift])');
    expect(connectorSource).toContain('SecureField("Devin personal access token", text: $pat)');
    expect(connectorSource).toContain('TextField("Bot ID", text: $botId)');
  });

  it('displays the grant validation error and gates Save as well as IPC submission', () => {
    expect(connectorSource).toContain('Bot ID must start with bot-');
    expect(connectorSource).toMatch(
      /let validationError = grantError\(workspaces: mailbox\.workspaces\)[\s\S]*?Text\(validationError\)[\s\S]*?Button\("Save grant"\)[\s\S]*?guard grantError\(workspaces: mailbox\.workspaces\) == nil else \{ return \}[\s\S]*?model\.mailboxCommand\("mailbox_grant"[\s\S]*?\.disabled\(validationError != nil\)/,
    );
  });

  it('offers explicit in-app installation and an official release page on failure', () => {
    expect(connectorSource).toContain('"Check for updates"');
    expect(connectorSource).toContain('.disabled(model.isCheckingUpdate || model.isInstallingUpdate)');
    expect(connectorSource).toContain('guard !isCheckingUpdate, !isInstallingUpdate');
    expect(connectorSource).toContain('.reloadIgnoringLocalCacheData');
    expect(connectorSource).toContain('Could not check for updates.');
    expect(connectorSource).toContain('You are up to date.');
    expect(connectorSource).toContain('Button("Install update") { model.installUpdate() }');
    expect(connectorSource).toMatch(/if let failure = model\.updateInstallFailure \{\s*Text\(failure\)[\s\S]*?Button\("Open release page"\)/);
    expect(connectorSource).toContain('Your pairing is kept');
  });

  it('preflights macOS install actions and routes the per-account flow to the personal app', () => {
    expect(connectorSource).toMatch(/updateLocation = newer \? ConnectorUpdater\.preflight\(\) : \.unavailable[\s\S]*?availableUpdate = newer \? release : nil/);
    expect(connectorSource).toMatch(/case \.personal:\s*Button\("Install for my account"\) \{ model\.installUpdate\(at: \.personal\) \}/);
    expect(connectorSource).toContain('~/Applications');
    expect(connectorSource).toMatch(/guard ConnectorUpdater\.canRegisterPersonalLoginItem\(from: Bundle\.main\.bundleURL\),[\s\S]*?try SMAppService\.mainApp\.register\(\)/);
    expect(updaterSource).toContain('try stage(.loginItem, migrateLoginItem)');
    expect(updaterSource).toContain('try reopen(target)');
    expect(updaterSource).toContain('UInt32(RENAME_EXCL)');
  });

  it('uses the current official feed and checks the app before swapping bundles', () => {
    expect(updaterSource).toContain('https://api.github.com/repos/fenner888/Otterin/releases/latest');
    expect(updaterSource).toContain('["attach", "-readonly", "-nobrowse", "-noautoopen"');
    expect(updaterSource).toContain('["--verify", "--deep", "--strict", candidate.path]');
    expect(updaterSource).toContain('["--verify", "--strict", "-R", "=\\(requirement)", candidate.path]');
    expect(updaterSource).toContain('kSecCodeInfoTeamIdentifier');
    expect(updaterSource).toContain('["--assess", "--type", "execute"');
    expect(updaterSource).toContain('UInt32(RENAME_SWAP)');
  });

  it('routes launches and arbitrates same-user copies before constructing the bridge model', () => {
    expect(connectorSource).toContain('ConnectorUpdater.isCurrentUserProcess($0.processIdentifier)');
    expect(connectorSource).toMatch(/if let target \{[\s\S]*?try await openCopy\(at: target\)[\s\S]*?if fromVolume \{[\s\S]*?flock\(launchLock, LOCK_EX \| LOCK_NB\)[\s\S]*?peer\.terminate\(\)[\s\S]*?if locked && !waitingForPeer[\s\S]*?let model = ConnectorModel\(\)/);
    expect(connectorSource).toContain('model?.refreshPersonalLoginItem()');
  });

  it('blocks manual requests during a rate limit and rechecks after the retry deadline', () => {
    expect(connectorSource).toContain('guard !isCheckingUpdate, !isInstallingUpdate, updateRetryDate == nil');
    expect(connectorSource).toContain('.disabled(model.updateRetryDate != nil)');
    expect(connectorSource).toMatch(/ConnectorUpdater\.retryDate\(for: http, body: data\)[\s\S]*?scheduleUpdateRetry\(at: retryDate\)/);
    expect(connectorSource).toContain('GitHub has temporarily limited update checks. Connector will retry at');
    expect(connectorSource).toMatch(
      /try await ConnectorUpdater\.waitToRetry\(at: date\)\s+guard let self else \{ return \}\s+self\.updateRetryDate = nil\s+self\.checkForUpdate\(\)/,
    );
  });

  const itOnMac = process.platform === 'darwin' ? it : it.skip;
  itOnMac('typechecks the full Apple Silicon Connector with the updater', () => {
    const sourceDirectory = resolve(__dirname, '../../connector/macos');
    const compilation = spawnSync(
      '/usr/bin/xcrun',
      [
        'swiftc', '-parse-as-library', '-typecheck', '-target', 'arm64-apple-macos13.0',
        ...[
          'ConnectorPairingCode.swift', 'ConnectorProcessSupervisor.swift',
          'ConnectorUpdater.swift', 'DevinXConnector.swift',
        ].map((file) => join(sourceDirectory, file)),
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect({ status: compilation.status, stderr: compilation.stderr }).toEqual({
      status: 0,
      stderr: '',
    });
  }, 65_000);

  itOnMac('validates release selection, redirects, versions, and checksums in Swift', () => {
    const work = mkdtempSync(join(tmpdir(), 'otterin-updater-test-'));
    const executable = join(work, 'updater-harness');
    const harness = resolve(__dirname, '../../scripts/connector/ConnectorUpdaterHarness.swift');
    try {
      const compilation = spawnSync(
        '/usr/bin/xcrun',
        ['swiftc', '-parse-as-library', updaterSourcePath, harness, '-o', executable],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect({ status: compilation.status, stderr: compilation.stderr }).toEqual({
        status: 0,
        stderr: '',
      });
      const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 10_000 });
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
      expect(run.stdout).toContain('PASS release selection, redirect policy, version comparison and SHA-256');
      expect(run.stdout).toContain('PASS GitHub rate limits and delayed retry');
      expect(run.stdout).toContain('PASS install preflight, personal copy policy, interruption cleanup and login-item target');
      expect(run.stdout).toContain('PASS same-user launch, volume routing and personal-copy priority');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 75_000);

  it('keeps the runtime available after the window closes and exposes explicit menu actions', () => {
    expect(connectorSource).toMatch(
      /applicationShouldTerminateAfterLastWindowClosed[\s\S]*?\n\s*false/,
    );
    expect(connectorSource).toContain('window.isReleasedWhenClosed = false');
    expect(connectorSource).toContain('NSStatusBar.system.statusItem');
    expect(connectorSource).toContain('Open Otterin Connector');
    expect(connectorSource).toContain('Quit Otterin Connector');
    expect(connectorSource).toContain('NSApplication.shared.setActivationPolicy(.accessory)');
  });

  it('can remove protected state when the bridge runtime is unavailable during uninstall', () => {
    expect(connectorSource).toContain('private func removeProtectedStateWithHelper()');
    expect(connectorSource).toContain(
      'task.arguments = ["delete", keychainService, keychainAccount]',
    );
    expect(connectorSource).toMatch(
      /private func runtimeDidTerminate\(_ terminationStatus: Int32\) \{[\s\S]*?if uninstalling \{[\s\S]*?removeProtectedStateWithHelper\(\)/,
    );
    expect(connectorSource).toMatch(
      /if runtime\.isRunning \{[\s\S]*?type": "reset"[\s\S]*?\} else \{[\s\S]*?removeProtectedStateWithHelper\(\)/,
    );
  });

  it('owns stdout and stderr handlers in one idempotent cleanup path', () => {
    expect(connectorSource).toContain('private let runtime = ConnectorProcessSupervisor()');
    expect(supervisorSource).toContain('private func handleEOF');
    expect(supervisorSource).toContain('private func finish');
    expect(supervisorSource).toContain('context.cleaned = true');
    expect(supervisorSource).toContain('readabilityHandler = nil');
    expect(supervisorSource).toContain('close(context.error.fileHandleForWriting)');
  });

  it('shows the newest paired iPhone first and marks that row as most recent', () => {
    expect(connectorSource).toContain('$0.pairedAt > $1.pairedAt');
    expect(connectorSource).toContain('let activeDevices = model.devices.filter { $0.status == "active" }');
    expect(connectorSource).toContain('let keep = activeDevices.first');
    expect(connectorSource).toContain('let older = Array(activeDevices.dropFirst())');
    expect(connectorSource).toContain('device.id == keep?.id');
  });

  it('warns before revoking older active iPhones and uses the existing revoke command', () => {
    expect(connectorSource).toContain(
      'Image(systemName: "exclamationmark.triangle.fill")',
    );
    expect(connectorSource).toContain('Revoke older iPhones…');
    expect(connectorSource).toContain(
      '"Revoke \\(older.count) older iPhone\\(older.count == 1 ? "" : "s")?"',
    );
    expect(connectorSource).toContain(
      '"\\(older.count) older iPhone\\(older.count == 1 ? "" : "s") can still connect to this Mac. Revoke any you no longer use."',
    );
    expect(connectorSource).toContain(
      '"Only \\(keep.deviceName), paired \\(Date(timeIntervalSince1970: keep.pairedAt / 1_000).formatted(date: .abbreviated, time: .shortened)), stays connected. Revoked iPhones must pair again."',
    );
    expect(connectorSource).toContain('model.revokeDevices(older)');
    expect(connectorSource).toContain('func revokeDevices(_ devices: [ConnectorDevice])');
    expect(connectorSource).toMatch(
      /func revokeDevices\(_ devices: \[ConnectorDevice\]\) \{[\s\S]*?for device in devices \{[\s\S]*?revokeDevice\(device\)/,
    );
    expect(connectorSource).toContain('"type": "revoke_device"');
  });

  it('invalidates QR presentation on stop and termination and clears expired review state', () => {
    expect(connectorSource).toMatch(/func stop\(\) \{\s*clearPairingCode\(\)/);
    expect(connectorSource).toMatch(/func runtimeDidTerminate[^{]+\{\s*clearPairingCode\(\)/);
    expect(connectorSource).toMatch(/case "pairing_offer":[\s\S]*?pendingPairingId = nil/);
    expect(connectorSource).toContain('pairingCodeLifetime.consumeExpiry(now: Date())');
    expect(connectorSource).toContain(
      'On iPhone: Otterin → Your computer → Pair a computer → Scan pairing code',
    );
    expect(connectorSource).not.toContain('Settings → Computers');
  });
});

describe('Windows Connector updates', () => {
  it('uses the Store APIs only for the official packaged Connector and preserves the Store fallback', () => {
    const source = readFileSync(resolve(__dirname, '../../connector/windows/Program.cs'), 'utf8');
    expect(source).toContain('if (!IsStorePackage()) throw new InvalidOperationException();');
    expect(source).toContain('global::WinRT.Interop.InitializeWithWindow.Initialize(context, Handle);');
    expect(source).toContain('GetAppAndOptionalStorePackageUpdatesAsync()');
    expect(source).toContain('RequestDownloadAndInstallStorePackageUpdatesAsync(availableUpdates)');
    expect(source).toContain('releasesButton.Visible = !usesStoreUpdates;');
    expect(source).toMatch(/private void ShowStoreInstallFallback\(\)\s*\{[^}]*releasesButton\.Visible = true;/);
  });
});

it('keeps the Mac same-creator reason visible for a blocked or rejected batch', () => {
  const message = 'Two requests come from the same Bot; allow them one at a time';
  const mac = readFileSync(resolve(__dirname, '../../connector/macos/DevinXConnector.swift'), 'utf8');
  expect(mac).toContain(message);
  expect(mac).toContain('.disabled(!canAllow || sameCreator)');
  expect(mac).toMatch(/"mailbox_access_same_creator"\s*\{\s*mailboxNotice = sameBotRequests/);
});

describe('Windows Connector Bot mailbox', () => {
  const source = readFileSync(resolve(__dirname, '../../connector/windows/Program.cs'), 'utf8');

  it('warns when allowing a request will replace a current grant', () => {
    expect(source).toContain('[JsonPropertyName("replacesGrant")]');
    expect(source).toMatch(/if \(request\.ReplacesGrant\)\s+card\.Controls\.Add\(new Label \{ Text = "Allowing replaces this Bot's current grant"/);
  });

  it('offers owner decisions for waiting requests through the shared mailbox IPC', () => {
    expect(source).toContain('[JsonPropertyName("accessRequests")]');
    expect(source).toContain('Name given by the Bot');
    expect(source).toContain('action = "allow_access", requestId = request.Id, scope = Scope(workspace)');
    expect(source).toContain('action = "dismiss_access", requestId = request.Id');
    expect(source).toContain('action = "allow_all_access", requestIds = active.Select(request => request.Id).ToArray()');
    expect(source).toContain('workspaceId = workspace.Id, status = status.Checked, start = start.Checked, durationDays = (int)days.Value');
    expect(source.match(/type = "mailbox_access", command/g)).toHaveLength(3);
    expect(source).toContain('ExpiresAt <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()');
    expect(source).toContain('mailbox.AccessRequests.Where(request => !request.Expired).ToArray()');
    expect(source).toContain('action.Allow.Enabled = canAllow && !expired');
    expect(source).toContain('action.Dismiss.Enabled = !expired');
  });

  it('blocks same-creator batches and brings bridge errors into view', () => {
    expect(source).toContain('[JsonPropertyName("hasSameCreatorAccessRequests")]');
    expect(source).toContain('Two requests come from the same Bot; allow them one at a time');
    expect(source).toContain('active.Select(request => request.CreatorGroup).Distinct().Count() != active.Length');
    expect(source).toContain('allowAll.Enabled = canAllow && active.Length > 1 && !sameCreator;');
    expect(source).toContain('if (!CanAllow() || active.Length < 2 || HasSameCreator(active) ||');
    expect(source).toMatch(/case "error" when connectorEvent.Code == "mailbox_failed":\s+ShowMailboxError\(/);
    expect(source).toMatch(/SelectPage\(1\);\s+botPage.ScrollControlIntoView\(mailboxNotice\)/);
    expect(source).toMatch(/connectorEvent.Code == "mailbox_access_unavailable":\s+ShowMailboxError\("This access request expired or was already decided\."/);
    expect(source).toMatch(/connectorEvent.Code == "mailbox_access_same_creator":\s+ShowMailboxError\(SameBotRequests\)/);
  });

  it('asks for richer details and removes expired or resolved Bot request cards', () => {
    expect(source).toContain('type = "mailbox_list", accessRequestDetails = true');
    expect(source).toContain('[JsonPropertyName("sessionSuffix")]');
    expect(source).toContain('[JsonPropertyName("checkedInAt")]');
    expect(source).toContain('Text = $"Session …{suffix} · {time}"');
    expect(source).toContain('action.Card.Visible = !expired;');
    expect(source).toContain('timer.Tick += (_, _) => UpdateAccessActions();');
    expect(source).toMatch(/case "mailbox" when connectorEvent.Mailbox is not null:\s+RenderMailbox\(connectorEvent.Mailbox\)/);
    expect(source).toContain('while (mailboxPanel.Controls.Count > 0) mailboxPanel.Controls[0].Dispose();');
  });

  it('copies a hello instruction and gates the manual grant on field validation', () => {
    expect(source).toContain('Copy Bot check-in message');
    expect(source).toContain('tagged {mailbox.Tag}');
    expect(source).toContain('OTTERIN_MAILBOX_V1');
    expect(source).toContain('Text = "Add manually"');
    expect(source).toContain(String.raw`\Abot-[A-Za-z0-9_-]{1,124}\z`);
    expect(source).toContain('var botIdEdited = false;');
    expect(source).toMatch(/botId\.TextChanged \+= \(_, _\) =>\s*\{\s*botIdEdited = true;\s*UpdateManualGrant\(\);/);
    expect(source).toContain('validation.Visible = botIdEdited && error is not null;');
    expect(source).toContain('grantButton.Enabled = error is null');
    expect(source).toContain('|| GrantError() is not null) return;');
  });
});
