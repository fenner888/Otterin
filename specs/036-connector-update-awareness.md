# Connector update awareness

Status: mobile compatibility checks were published in Connector 0.1.5; in-app
desktop installation requires an updater-capable Connector build.

## Purpose

DevinX must tell a paired-computer user when the installed DevinX Connector is too old for the
mobile client. The Connector must also be able to tell its Mac user when a newer signed release is
available. Updates remain explicit and user-approved: the iPhone app cannot
install desktop software, and Connector does not download or install an update
until the desktop user chooses **Install update**.

## Mobile compatibility contract

- Protocol 2 gains an additive authenticated `bridge.version` method guarded by the existing
  `bridge:health` permission and existing per-device rate limit.
- Its strict response is `{ "version": "<semver>" }`, where the version is the Connector's
  three-component semantic version. Existing `bridge.health` and `bridge.features` responses do not change, preserving
  compatibility with already-shipped mobile builds.
- A new mobile client probes `bridge.version` only after loading a stored paired computer. A `400`
  response to this new method is treated as a legacy Connector; unreachable, revoked, malformed,
  and rate-limited responses retain their existing error meanings and are not mislabeled as an
  update.
- The mobile client compares the validated semantic version with its minimum supported Connector
  version. A legacy or older Connector produces a visible **Connector update required** notice and
  an **Open official release** action to
  `https://github.com/fenner888/Otterin/releases/latest`.

## macOS release check

- Connector checks GitHub's public latest-release API after launch. No Devin credentials, paired
  device data, session data, or telemetry are included in the request.
- The response is decoded into a bounded shape. Only stable releases with tags
  matching `connector-vMAJOR.MINOR.PATCH` and the corresponding official
  `github.com/fenner888/Otterin/releases/tag/` URL are accepted.
- Network, decoding, or validation failure is non-fatal and does not affect pairing or sessions.
- For a newer version, preflight the bundle and parent folder before offering **Install update**.
  When the shared **/Applications** copy cannot be replaced, offer **Install for my account** if
  **~/Applications** is writable or can be created by the current user. If neither target is
  usable, offer **Open release page** instead.
- Both install actions use the exact Apple Silicon DMG
  and its SHA-256 sidecar. Only HTTPS from GitHub and its explicitly allowed
  release-asset hosts is accepted. The updater checks the digest, mounts
  read-only, and verifies strict code signing, the existing app's bundle
  identifier and Developer ID team, Gatekeeper acceptance, and the exact
  expected bundle version.
- The updater stages beside the destination, detaches the DMG, and waits for Connector to quit
  before atomically placing or exchanging bundles and reopening the destination. It never
  requests elevation. A personal install leaves the shared copy untouched; it reuses an existing
  verified personal bundle at the requested version or newer, replaces an older verified one,
  and refuses an unrecognized bundle. If relaunch fails, it attempts to undo the change. A next
  launch cleans up abandoned staging without removing a live transaction or the retained backup
  from a failed rollback. Failures offer **Open release page**.
- The personal app keeps the same per-user data and pairing. If launch at login was enabled, move
  the current user's registration from the shared copy to the personal copy on relaunch.
- Before starting the local bridge, route a shared-app launch to a verified personal copy at the
  same or a newer version. A mounted-DMG launch opens a verified installed copy or asks the user
  to install the app. Open targets by bundle path, not by bundle identifier. Only one coordinated
  launch per user may start the bridge; a preferred launch asks older copies to quit and waits
  before starting. Do not modify another user's registration or running copy.

## Windows Store updates

- The Store-packaged Connector checks its own Microsoft Store package via
  `StoreContext`. **Install update** requests the Store-managed download and
  installation. Store confirmation or closing and reopening Connector may
  be necessary.
- Unpackaged Connector builds and Store update failures offer **Open Microsoft
  Store**. No unsigned EXE, ZIP, or MSIX is downloaded or installed.

## Security and release gates

- Every bridge request remains device-signed, server-authorized, strictly validated, replay
  protected, and rate limited.
- No package or dependency is added.
- The public Connector artifact must retain Developer ID signing, Apple notarization, stapling,
  Gatekeeper acceptance, the bundled MIT license, and an adjacent SHA-256 checksum.
- The new iPhone build must pass lint, strict TypeScript, Jest, bridge build, dependency audit, and
  the existing release security gates before TestFlight upload.
