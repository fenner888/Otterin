# Otterin Connector for Windows — physical test checklist

Status: required acceptance evidence for the Windows 11 x64 public test track.

## Use only the verified Store package

Install [Otterin Connector from Microsoft Store](https://apps.microsoft.com/detail/9N52Z3FVMFH8).
Confirm all of the following before pairing:

- in-app product name: **Otterin Connector**
- Microsoft Store listing name: **DevinX Connector** (reserved Store identity)
- publisher: **DevinX Tools**
- Store ID: `9N52Z3FVMFH8`
- package family: `DevinXTools.DevinXConnector_vdtqrt4vd5wrc`
- version: `0.1.7.0` or newer
- device: Windows 11 x64, build `10.0.22000` or newer

Do not download, sideload, or run an unsigned MSIX, EXE, or ZIP from GitHub Actions. Never share a
pairing QR, device credential, Devin credential, Tailscale key, or unredacted diagnostic bundle.

## Prerequisites

- Install and authenticate the official **Devin for Terminal** CLI.
- Confirm `devin --version` works in a normal, non-administrator terminal for the signed-in user.
- Install Tailscale on the Windows PC and iPhone, sign both into the same tailnet, and leave
  Tailscale connected.
- Install the current Otterin TestFlight build on the iPhone.

Record the Windows build, Connector version, Devin CLI version, and iPhone build before testing.

## Required acceptance matrix

### 1. Install and first launch

- If updating from `0.1.4.0` through `0.1.6.0`, use **Microsoft Store → Library → Get updates**. Do not copy files
  from `WindowsApps` or use PowerShell to repair the runtime.
- Install from Microsoft Store as a standard user without running as Administrator.
- Open Connector and confirm it detects both Tailscale and Devin for Terminal.
- Confirm the window reaches **Ready to connect** and shows a non-empty short-lived pairing code
  without exposing credentials.
- Quit and reopen Connector twice. Confirm the pairing code continues to render and no manual
  runtime installation or administrator prompt appears.
- Close the window and confirm Connector remains available from the notification-area icon.
- Choose **Quit Otterin Connector** and confirm the listener stops.

### 2. Pairing and permission separation

- Reopen Connector and generate a fresh code.
- In Otterin, open **Your computer → Scan pairing code**.
- Deny one pairing request and confirm the phone receives a recoverable failure.
- Generate a new code, approve the named iPhone, and grant read access only.
- Confirm session titles/history load but sending and creating remain unavailable.
- Add steering and session-creation grants separately; confirm each capability appears only after
  its grant is approved.
- Let one unused code expire and confirm it cannot be replayed.

### 3. Sessions and interactive work

- Load the local session list and open an existing session with history.
- Create a new local session in an approved workspace.
- Refresh workspaces and models, then confirm Windows workspace paths remain behind opaque handles
  and never appear raw on the iPhone.
- Force or observe a live model-catalog failure. Confirm the paired device remains online,
  workspace selection still works, and a session can still be created with **Default model**. If
  reviewed recent models are available, confirm they remain selectable; otherwise confirm the app
  does not invent model IDs.
- Send a steering message and confirm exactly one response appears.
- Trigger an `AskUserQuestion` request, answer it on the iPhone, and confirm the local session
  continues.
- Change or refresh the model catalog and confirm a failed refresh preserves the prior valid list.
- Lock a session from another client, send from Otterin, and confirm it opens a new continuation
  with the prior context and receives one reply without modifying or closing the original session.
  If history or ACP continuation is unavailable, confirm Otterin reports a recoverable in-use state.

### 4. Connectivity and recovery

- Put the PC to sleep, wake it, and confirm the same paired iPhone reconnects.
- Disconnect and reconnect Tailscale; confirm Connector never falls back to Wi-Fi, LAN, a wildcard
  interface, or a public listener.
- Change the PC's Tailscale address if practical, rescan a fresh code, and confirm the existing
  device record refreshes instead of duplicating.
- Disconnect from the iPhone while Connector is running, then pair again.
- Revoke the iPhone from Connector and confirm further protected requests return a generic failure
  without revealing session existence.
- Confirm the most recently paired device appears first.

### 5. Startup, update, and removal

- Enable **Launch at sign-in**, sign out or reboot, and confirm Connector starts for that user.
- Disable launch at sign-in in Connector and confirm the setting remains off after reboot.
- If Microsoft Store offers an update, install it and confirm pairing and grants remain intact.
- Test **Repair** from Windows settings if available.
- Uninstall Connector and confirm only Connector files/state are removed; Devin CLI and Tailscale
  remain installed.
- Reinstall from Microsoft Store and confirm a fresh QR pairing is required after a full reset.
- Sign into a second Windows user and confirm the first user's Connector identity and grants are
  unavailable.

## Report

Report pass/fail for each numbered section. For any failure, include:

- the numbered step
- Windows build, Connector version, Devin CLI version, and iPhone build
- the exact visible error text
- a screenshot with QR codes, credentials, account identifiers, repository names, and private
  session content redacted
- whether retrying, reopening Connector, or reconnecting Tailscale changed the result

Passing automated CI and Microsoft Store certification does not replace this physical matrix.
