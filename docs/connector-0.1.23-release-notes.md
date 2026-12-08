# Otterin Connector 0.1.23 — Test candidate

## Changed

- **Install for my account** can install a verified update in `~/Applications` when the shared copy is not writable. It leaves the shared copy in place and preserves pairing and settings.
- The native Edit menu provides standard text-editing commands and shortcuts.

## Candidate verification

- Verify Developer ID signing, notarization, stapling, and Gatekeeper acceptance before sharing the DMG.
- Verify an upgrade from 0.1.22 preserves pairing, including when the shared copy is not writable.
