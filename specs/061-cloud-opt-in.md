# Phase 61 — Optional Cloud sessions

This phase extends [Local-only Otterin](041-local-only-otterin.md) without
changing Local session discovery, pairing, or onboarding when Cloud access is
off. **Settings → Bot mailbox** is available independently of this opt-in; see
[the Bot mailbox journeys](063-bot-mailbox.md#iphone-journeys).

- In Settings → Connections, turn on **Cloud access** by adding a Devin
  personal access token (PAT) and organization ID. Request the shortest
  useful PAT lifetime. Token permissions are those of its owner.
- Cloud is off until the new device-only SecureStore record exists. Legacy
  Cloud credentials are not reused. Turning the switch off signs out, deletes
  the record, aborts in-flight requests and evicts Cloud data from memory.
  Wipe all local data also deletes the Cloud record. Sign-out does not revoke
  the PAT at Devin and does not touch the Local pairing. If no computer
  remains paired, the welcome screen still offers Cloud sign-out.
- Sessions exposes Local and Cloud sources after opt-in. Cloud uses
  the [organization-scoped v3 API](https://docs.devin.ai/api-reference/personal-access-tokens)
  for paginated session lists and read-only session detail/messages. A
  token is sent only to the Devin API service. Cloud detail links only to
  HTTPS on `app.devin.ai`. No Cloud requests are allowed before credentials
  load successfully or after sign-out, including deep links.
- The published v3 API has no Bot directory and does not guarantee Bot
  attribution. Display a Bot group only for an explicit API Bot ID or an
  API-reported user/service user ID matched by a saved Cloud settings mapping.
  The device Keychain stores these label-to-ID mappings with the Cloud
  credentials; signing out removes them. Use **Cloud** for other creators.
  A live Connector grant can supply a Bot label without manual mapping when
  the organization, dedicated session and API creator match that grant on
  its paired computer. Grouping is presentation only and must never
  authorize Connector actions.
- No Local content is sent to Cloud in this phase. Creating and messaging
  from the phone is handled in the separate handoff phase.

Tests cover disabled and signed-out transport, aborted requests, credential
cleanup, API shapes, list pagination, status vocabulary, safe external links,
and the route guard. A new release requires review of the updated privacy
disclosures and a side-by-side Local/Cloud parity review.
