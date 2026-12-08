# Connector update guidance

Explain the separate iPhone and local Connector update paths without implying
that a mobile update installs desktop software or that every version check is
live release discovery.

- Keep update help and official Mac/Windows links visible on the paired Local
  device screen, including when version discovery fails or is compatible.
- Preserve the minimum-version warning; do not mark an offline device outdated
  or change compatibility, pairing, permissions or networking.
- On Mac, **Check for updates** bypasses cached release responses. **Install
  update** verifies the official DMG and app, installs the update, and restarts
  Connector without changing pairing. If a user cannot replace the shared
  copy, **Install for my account** explains that the verified update opens from
  **~/Applications**, keeping pairing and leaving the shared copy installed.
  A coordinated shared-copy launch hands off to a verified personal copy when it is at least as
  new, including when the shared copy is opened from an old Dock tile or Login Items. Opening
  Connector from the mounted DMG opens a verified installed copy if available.
  On failure, **Open release page** offers
  the manual signed-DMG path. Users on older versions without this button must
  install an updater-capable version manually once.
- On Windows, **Check for updates** and **Install update** use Microsoft Store
  from within the Store-packaged Connector. **Open Microsoft Store** remains
  available as a fallback and for unpackaged copies.
- Disable duplicate in-flight actions and show explicit progress and failure
  feedback. Do not alter pairing or update the iPhone app from Connector.
- Test rendering and links for legacy, compatible and unavailable Connectors,
  native copy and Swift compilation. Visual parity and new binaries remain
  release gates; existing published binaries are unchanged.
