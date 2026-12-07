# Local recovery and release integrity

## Scope

Restore iPhone-to-Mac pairing and the Local product vocabulary using current
main as the release baseline. Preserve Windows recovery and macOS process
cleanup. Do not roll back signing, consent, authentication, or permissions.

## Evidence (2026-09-15)

- User confirms iOS build 81; camera recognizes QR, pairing subsequently fails.
- The build-81 checkout and commit 813de8c use strict pairing protocol 1 and
  HTTPS-only QR endpoints. Current main and installed Connector 0.1.7 use
  protocol 2 and explicit Tailscale transport security. Actual uploaded binary
  source remains to be verified; checkout evidence alone is not binary proof.
- Current main contains Local labels and newer session/model/Windows behavior
  absent from that old branch. Recovery must not build from the old checkout.
- Mac shell retains QR images after runtime termination and has no independent
  expiry display guard. The runtime already refreshes offers, but a new offer
  does not clear a stale pending-review view after its approval window expires.
- Live local ACP discovery succeeds with CLI 3000.10.27. Capabilities must be
  individually mapped; desktop feature parity is not implied by ACP support.

## Required behavior

1. Current iOS and Connector pairing schemas agree on version, transport,
   signed identity, expiry, approval and granular permissions. Reject malformed,
   expired and incompatible offers with actionable messages, without relaxing
   validation or displaying QR secrets.
2. Visible product mode is Local; persisted computer identifiers remain stable.
3. Connector must not present stale QR offers as usable. Refresh expired offers
   while running, preserve pending approval, and clear QR on stop/failure.
4. QR has an opaque white quiet zone and crisp rendering in either appearance.
5. ACP audit distinguishes supported, exposed, unavailable and untested paths;
   capability failures must not report a paired but unreachable device as Ready.
   Cold model discovery uses the bounded account catalog before any legacy
   session-load fallback, including accounts without sessions.
6. Release provenance records source commit, clean status, app/native versions,
   pairing protocol and minimum Connector version. Prevent stale-branch release.

## Release gates

- Typecheck, lint, pairing/permission regressions, full tests, bridge build,
  dependency audit and secret scan.
- Native build and QR decode/lifecycle checks after Xcode setup is available.
- Physical iPhone pairing/approval, saved-pairing restart, Local session list,
  models/configuration, create/send/read/cancel and consent testing. A fixture
  test is not a physical-device pass.
- Signed iOS build newer than 81, App Store Connect processing, internal Team
  (Expo) and external DevinX Early Access assignment/Beta Review verified live.
- If Connector changes ship: signed/notarized/stapled release and installed
  runtime verification. Source changes alone are not a distributed fix.

## Status

Build 82 is Testing in both TestFlight groups; Mark confirms physical pairing
works with Connector 0.1.8. Session read testing exposed these further failures:
the installed Devin database is schema 17 (`subagent_heads`), and session/load
now returns -32015 for a session already open in another process.

### Connector 0.1.9 compatibility correction

- Review and allow schemas 16–21 only. Schema 17 adds separate subagent
  heads; schemas 18/19 add auxiliary tool-call metadata and FTS search; schemas
  20/21 add `live_row_times` and `session_window_tools`. None changes the queried
  session or message-node columns. Continue reading
  exclusively `sessions.main_chain_id`, never subagent chains, tools, reasoning
  or metadata. Preserve read-only SQL, owner/permissions, column checks, bounds
  and per-iPhone content authorization.
- Recognize both observed session-in-use error codes (-32600 and -32015) with
  the existing message guard. Preserve ownership locks and the existing explicit
  continuation behavior rather than trying to force access to desktop sessions.
- Verify both schemas and rejection of unknown versions in fixtures, and load
  current local sessions through the production adapter without logging content.
- Align per-message clipping with the existing 100,000-character phone/bridge
  contract; 100 KiB of ASCII previously exceeded it and rejected long histories.
- Build, sign, notarize and install a new Connector before asking Mark to retest.
  iOS build 82 remains unchanged; no new phone build is needed for these changes.

### Windows distribution follow-up

Partner Center confirms the published Windows package is 0.1.7.0. Package the
shared catalog and history compatibility corrections as Store version 0.1.8.0,
retaining the existing identity, signing route and permissions. Windows CI must
validate the bundled runtime, DPAPI helper, lifecycle and MSIX identity before
upload. Store submission is not physical Windows acceptance; keep that gate
explicit and do not describe the Mac checks as Windows end-to-end coverage.

### Publication decision

Mark reconfirmed the iPhone history/send result and explicitly requested push
after being informed that parity screenshots were still unrecorded. Record that
release exception without claiming visual QA was completed. Mac 0.1.9 is public
Latest; Windows 0.1.8.0 is submitted for certification, not yet public.
