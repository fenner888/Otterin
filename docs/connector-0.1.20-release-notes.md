# Otterin Connector 0.1.20 — Bot access requests and update check polish

## Changed
- Bots can now check in and request access directly in Connector instead of typing grant IDs, with automatic expiration, deduplication, and clearer labels.
- Connector validates Bot grants before submitting and replies with an audit trail when a Bot mailbox request is refused.
- Update checks now retry gracefully when GitHub rate-limits the release check.

## Install
- On Connector 0.1.19: open Otterin Connector, click **Check for updates**, then click **Install update**.
- Or install manually:
  1. Choose Quit Otterin Connector from the menu-bar menu.
  2. Open the DMG and drag Otterin Connector into Applications.
  3. Replace the existing Otterin Connector app when prompted.
  4. Open Otterin Connector.

Apple Silicon macOS 13 or newer. Developer ID signed, Apple notarized and stapled.

Source: <filled in at publish time>.
SHA-256: `<filled in at publish time>`.
