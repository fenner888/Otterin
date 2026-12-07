# 021 — DevinX Connector distribution and cross-platform boundary

Status: Connector 0.1.7 is the supported public release. It adds deterministic macOS child-process pipe cleanup so stdout and stderr monitoring quiesces at EOF and every exit path remains restartable, while preserving the direct CLI model catalog, bounded model cost metadata, and recoverable Windows ACP startup. Windows 11 x64 is publicly distributed through Microsoft Store under Store ID `9N52Z3FVMFH8`; its implementation and release gates are tracked by spec 037. Linux and Intel Mac packages remain roadmap targets.

## Product decision

The local-computer feature is delivered as **DevinX Connector**. It is an optional companion for users who want DevinX on iPhone to discover, read, or explicitly steer sessions running through Devin for Terminal on a computer. Cloud-only users never need to install it.

Tailscale and DevinX Connector have separate required roles in computer mode. Tailscale supplies only the private encrypted network route between the iPhone and computer; it does not start an application service, expose Devin sessions, authorize a phone, or communicate with Devin for Terminal. DevinX Connector is the trusted local service that performs those operations. A Tailscale address, server URL, or shared password cannot replace that service unless a compatible server is already installed and running. The separate Connector app is the current supported distribution of that required local service; a future supported desktop integration could embed the same bridge, but the bridge function itself cannot be omitted from local-computer mode.

The user-facing product term is **Local** and the action is **Connect a local device**. A specific paired device keeps the name its owner gave it, such as **My Mac** or **Windows PC**. Existing internal `computer` route names, storage keys, and connection-mode values remain stable compatibility identifiers and are not user-facing terminology. “Desktop Bridge,” ACP, listener addresses, ports, TLS fingerprints, and service managers are implementation details and must not be prerequisites for normal setup.

On macOS, automatic Devin CLI discovery checks both executable entries inherited through `PATH` and the supported Devin desktop application locations in `/Applications` and the current user's `Applications` directory. A GUI launch must not silently disable session discovery merely because macOS did not inherit the user's interactive-shell `PATH`.

The Connector supervises its ACP subprocess while it remains online. If ACP exits after startup, the authenticated listener stays available and the Connector attempts a bounded restart on a fixed interval. Capability checks fail closed during recovery, and no session request is replayed automatically. A later history or steering request for an existing server-issued session handle may securely re-list and re-load that same session in the replacement ACP process before continuing; the client-supplied message is never retried automatically.

DevinX Connector is not an official Cognition component. It uses the supported Devin CLI ACP surface but owns its installation experience, private listener, QR pairing, device authorization, background lifecycle, and platform packaging.

## Mac Connector presentation

- Reuse the Otterin transparent otter and theme-aware wordmarks from `assets/brand` in the window header. Align the visible wordmark with the Connector subtitle, and use the otter silhouette as the adaptive menu-bar template image.
- Keep a persistent connection status and native segmented navigation for **This Mac**, **Bot access**, and **Settings**. Pairing, iPhone permissions, and connection recovery stay on This Mac; updates and launch-at-login stay in Settings. An update indicator remains visible in navigation, and a new pairing request opens This Mac.
- Use adaptive light/dark native surfaces, rounded cards, blue primary actions, and text of at least 14 points. Retain the existing 520×700 minimum content area (the native title bar adds to the outer height); every page scrolls at that size. Keyboard and accessibility labels remain available. The QR code keeps its black-on-white quiet zone.
- Saved Bot grants lead with the display name (or **Connected Bot** for older grants), workspace name, allowed actions, and readable expiry. Identifiers are selectable under **Details**. Display names are not authorization credentials; grant scopes and revoke commands remain unchanged.
- Bundle the existing artwork in the signed app and compare its hashes during artifact verification. This presentation change does not change pairing, secure storage, updater verification, startup, or mailbox authorization.

## Required setup experience

Before presenting a Connector download or assisted-install action, DevinX and its public documentation must explain that cloud-only use needs no Connector, while computer access needs both Tailscale for private transport and Connector for authorized local Devin session access. The explanation must not imply that Tailscale alone exposes a computer service or that an IP address/password is sufficient without a compatible service listening on the computer.

1. After choosing **Local** or **Cloud + Local**, the user receives an assisted setup prompt as the primary path. The iPhone share sheet lets them send or copy it to an AI assistant running on the local device. **Official releases** and **Already installed** remain visible alternatives.
2. The assisted prompt uses only the official platform distribution: the DevinX GitHub Releases
   page for the notarized macOS DMG and adjacent checksum, or Microsoft Store ID
   `9N52Z3FVMFH8` for Windows 11 x64. It tells the computer-side assistant to stop when the
   platform distribution or required trust checks are unavailable; it never substitutes a source
   checkout, guessed package, unsigned artifact, or third-party mirror.
3. The user downloads and explicitly approves the trusted connector for the computer's operating
   system. The Windows Store package must report identity `DevinXTools.DevinXConnector`,
   publisher `CN=43D84E24-857C-4C40-9DAA-1A6983913CD9`, and package family
   `DevinXTools.DevinXConnector_vdtqrt4vd5wrc`. iPhone never claims it can silently install or
   remotely launch an unpaired computer application.
4. The connector detects Devin for Terminal and an active Tailscale IPv4 address without reading Devin credentials.
5. Tailscale is the only v1 connection path. The connector fails closed when no active `100.64.0.0/10` address exists and never falls back to LAN.
6. On macOS, the bridge binds only to the selected active `100.64.0.0/10` tailnet interface. The connector never binds to a LAN, wildcard, or public interface and reports a bounded health status.
7. The connector presents a large short-lived QR code after first launch. DevinX opens its camera only after an explicit **Scan pairing code** tap.
8. DevinX scans the QR and the connector displays the requesting device name and requested permissions locally.
9. The computer owner approves or denies the device. Content access, prompt steering, and session creation remain separate explicit grants.
10. The connector can run as the signed-in user after login, show status, regenerate a code, list/revoke paired devices, stop, repair, update, and uninstall.

The phone never asks for a server URL, IP address, port, shared password, certificate fingerprint, or Tailscale authentication key. The AI-assisted prompt is the primary installation guide, but it cannot bypass platform installation consent, Tailscale login, Connector device approval, or macOS background-item approval.

## macOS window and background lifecycle

The Connector window is a control surface, not the service lifetime. Closing its last window keeps the signed-in-user Connector process and protected Tailscale listener running. A visible menu-bar item provides bounded status, **Open DevinX Connector**, and an explicit **Quit DevinX Connector** action. Reopening the app or choosing the menu command restores the same control window. Only explicit Quit, uninstall, logout without an enabled login item, or process failure stops the runtime.

Launch at login remains an explicit visible user choice through `SMAppService`; the assisted prompt may direct the user to enable it but may not silently register it. The Connector does not install a root daemon or hidden LaunchAgent. After pairing, the user may close the control window and continue using DevinX through the menu-bar background process.

## Shared architecture

The connector has one platform-neutral TypeScript bridge core and narrow operating-system adapters:

```text
[Platform UI / installer]
          |
   bounded local IPC
          |
[Connector controller]
          |
[Bridge core + ACP adapter]
          |
[Devin for Terminal]
```

Shared code owns:

- strict configuration and IPC schemas;
- active Tailscale-address discovery and selection policy;
- Devin CLI capability negotiation;
- QR offer creation and expiry;
- pairing review, approval, denial, and device permissions;
- Tailscale-bound private networking and signed request authorization;
- authenticated endpoint refresh when an already-paired computer receives a new Tailscale address;
- health state and redacted diagnostics; and
- platform-independent lifecycle states.

Platform adapters own only:

- secure secret storage;
- executable discovery conventions;
- background-service registration;
- native UI integration;
- code signing, packaging, update, and uninstall behavior; and
- operating-system-specific diagnostics.

No platform adapter may weaken bridge authentication, expose HTTP outside an exact active `100.64.0.0/10` Tailscale interface, bind to `0.0.0.0`, persist a QR payload, or substitute a shared bearer password.

For Tailscale, the connector binds an HTTP listener directly to the Mac's exact active `100.64.0.0/10` tailnet interface. It does not depend on Tailscale Serve, which may be disabled by a tailnet administrator, and it never binds that listener to a LAN, public, or wildcard interface. Tailscale WireGuard provides encrypted network transport; DevinX still requires the QR proof, unique device key, signed expiring requests, replay protection, rate limits, and server-side permission checks. The iOS client accepts this mode only for canonical explicit-port HTTP origins in `100.64.0.0/10`, with a correspondingly scoped ATS exception.

Certificate-pinned LAN transport may remain temporarily in the shared implementation only for backward compatibility with development credentials. It is dormant in the v1 product: the signed Connector does not start it, neither UI exposes it, and Tailscale startup never falls back to it. The endpoint and `transportSecurity` value remain cryptographically bound into the QR proof, pairing request, signed receipt, and stored credential. A mode/scheme mismatch fails closed.

When a QR identifies a computer already paired on the iPhone, DevinX may update the stored endpoint only after the persisted bridge identity, transport security mode, and applicable TLS identity match and a signed protected health request succeeds through the candidate endpoint. It reuses the existing device key and permissions; it does not create a second device grant or trust an endpoint based on QR contents alone.

## Platform sequence

### macOS — first supported release

- Keychain-backed bridge identity and device registry.
- Exact Tailscale-interface binding, with no LAN or wildcard listener and no dependency on Tailscale Serve.
- Native signed and notarized connector application.
- Per-user login item; never a root daemon.
- Local QR and approval UI.
- Deliberate signed-DMG replacement updates. v1 does not run a silent network updater.
- Confirmed native uninstall that stops the listener, deletes only DevinX Connector Keychain state,
  unregisters launch at login, and moves the app to Trash.

### Windows — required follow-up

- Same shared bridge protocol and mobile pairing contract.
- Credential Manager/DPAPI-backed secrets.
- Microsoft Store-signed per-user application with exact Partner Center identity and appropriate
  background lifecycle.
- Tailscale and Devin CLI discovery validated on supported Windows versions.

### Linux — required follow-up

- Same shared bridge protocol and mobile pairing contract.
- Secret Service-compatible keyring storage; fail closed when secure storage is unavailable.
- User-level systemd service where available, with a documented foreground fallback.
- Signed/checksummed packages for supported distributions.

Windows and Linux implementation may follow macOS validation, but shared interfaces must not encode Darwin-only assumptions.

## Local UI protocol

The native connector owns the bridge child process through inherited pipes. Messages in both directions are newline-delimited JSON parsed through strict Zod schemas with bounded line sizes. The protocol carries only presentation state and explicit commands:

- ready/listening state and transport label;
- a short-lived QR payload for immediate in-memory rendering;
- a sanitized pending-device review;
- regenerate, approve, deny, stop, and health commands; and
- allowlisted error categories with no paths, credentials, prompts, session content, keys, or raw ACP data.

The QR payload may cross only the inherited local IPC pipe and native render path. It must not enter stdout/stderr logs, files, crash reports, analytics, environment variables, command-line arguments, clipboard, browser history, notifications, or persistent application state.

## Security and release gates

- The connector runs as the signed-in user and never requests administrator privileges for normal use.
- Installation never modifies Devin credentials or copies them to the phone.
- Every protected bridge request repeats server-side authentication and authorization.
- All IPC, endpoint, configuration, and ACP inputs are schema validated.
- Unauthorized resources return a generic `404` path.
- Pairing and write endpoints remain rate limited and replay protected.
- Tailscale requests accept HTTP only for canonical explicit-port `100.64.0.0/10` origins and never fall back to LAN or public transport.
- Background startup is opt-in and visible; no silent LaunchAgent, root daemon, or systemd installation. Closing the macOS control window must not terminate an already-running Connector.
- Release artifacts require code signing, notarization where applicable, checksums, provenance, a dependency audit, secret scan, authorization matrix, and clean-machine install/update/uninstall tests.
- Every distributed app bundle and disk image includes the repository's MIT license notice, and artifact verification fails closed when either copy is missing or changed.
- The public setup prompt references only an official signed release. It must never guess a package, repository, executable path, or download URL.

## Distribution boundary

The connector may live in this repository while its protocol and mobile client evolve together. Public releases should be published as a separately downloadable companion artifact under the DevinX project. Splitting it into a separate repository is optional and must not happen until the shared protocol versioning, release ownership, security reporting, and coordinated mobile compatibility policy are established.
