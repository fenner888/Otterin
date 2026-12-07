# Otterin Connector 0.1.21 — Mac branding and update fix

## Changed
- Connector now uses Otterin artwork and a matching menu-bar icon, with separate **This Mac**, **Bot access**, and **Settings** pages.
- **Install update** now passes the signing requirement to macOS correctly. If an update fails, Connector names the step that failed.

## Install
- If you're on Connector 0.1.19 or 0.1.20, install 0.1.21 manually once. Those versions cannot verify an in-app update because they pass the signing requirement as a filename.
  1. Quit Otterin Connector from its menu-bar menu.
  2. Open the official DMG in Finder and drag Otterin Connector to the folder containing your existing copy (usually Applications).
  3. Choose **Replace** and reopen Otterin Connector. Do not use **Uninstall**; replacing the app keeps your pairing.
- After installing 0.1.21, use **Check for updates** and **Install update** in **Settings** for future releases.

Apple Silicon macOS 13 or newer. Developer ID signed, Apple notarized and stapled.

Source: <filled in at publish time>.
SHA-256: `<filled in at publish time>`.
