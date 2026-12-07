# 063 — Opt-in Bot mailbox

The iPhone's Cloud access remains off by default. The Mac and Windows Connectors have a separate, default-off Bot mailbox. Local session discovery, pairing, and permissions do not depend on it. No new listener, public relay, or release is required.

## Set up a grant

1. In Connector's **Bot mailbox**, refresh and enter a Devin organization ID and PAT with `ViewOrgSessions` and `ManageOrgSessions`. Connector stores its PAT, grants, and replay records with the rest of its protected state (macOS Keychain or Windows user-scoped DPAPI). This is independent of the iPhone's Cloud credential.
2. Add the displayed mailbox tag to a dedicated Cloud session that the Bot started. In Connector, save a grant with the session's exact `devin-…` ID, its API-returned `user_id`, and the Bot ID for display. Grant one local workspace, status and/or start, and set an expiry of at most 30 days. One grant per creator and Cloud session is supported. Copy the selected workspace's opaque ID from the paired phone or Connector; do not send a local filesystem path to Devin.
3. For Frankie, set the displayed Bot ID to `bot-3a27bf35ea634f0994a0f0cb545b23fe` and use the API-returned creator ID (expected to be `service-user-abc8bc2538054c07ba107dbea4bb8b9e`). Neither ID is built into the authorization code.
4. With Cloud enabled on iPhone, go to **Settings → Bot mailbox**, choose the paired computer, and refresh. Connector's existing **Start sessions** permission is necessary to use this signed endpoint. If the desktop owner turns on **Allow paired iPhones to manage grants**, the phone can also add, replace, and revoke them. This toggle cannot be changed from the phone.

## Mailbox format

Connector persists the PAT and organization ID only in its protected state, not in a separate plaintext file. The PAT travels in the outbound HTTPS authorization header; neither credential is returned to the phone or included in native IPC replies or audit events. Connector verifies the organization and token with the v3 session-list endpoint before saving. A rejected configuration leaves the old credentials and grants intact; a validated switch to a different organization clears the old organization's grants.

Connector polls the organization's v3 sessions and messages endpoints over outbound HTTPS. It checks the returned organization, tag, Cloud session ID, and creator `user_id` against the grant. Only a Devin-authored message (`source: 'devin'`) with this exact prefix and a single JSON object is a request:

```text
OTTERIN_MAILBOX_V1 {"action":"status","workspaceId":"<opaque workspace ID>"}
OTTERIN_MAILBOX_V1 {"action":"start","workspaceId":"<opaque workspace ID>","prompt":"Summarize the local build documentation."}
```

User-authored messages, unknown actions, out-of-scope workspaces or sessions, and ungranted creators are rejected. A Devin-authored message can still be influenced by untrusted content; the prefix is not proof of intent. The displayed Bot ID is not an authorization credential. Use a dedicated, short-lived mailbox session. Polling is bounded to four pages of 25 messages per matched session per cycle and advances by cursor while the Connector runs; a long backlog can make a request expire before Connector sees it.

In explicitly monitored sessions, a well-formed request refused for scope, revocation, expiry, or an unknown creator records a reason-only audit code and gets one reply of the form `OTTERIN_MAILBOX_V1 {"result":"refused","reason":"out_of_scope"}`. The other reason codes are `revoked`, `expired`, and `unknown_bot`. The Connector polls recently revoked or expired session IDs for up to five minutes for refusals only; tag-only sessions are not monitored. Revoking a pending start also sends a refusal. Refusals never contain the request prompt, workspace, identities, or credentials.

Requests must be newer than their grant and expire five minutes after the message's API timestamp. Connector claims each Cloud session/event pair in protected state before dispatch; it does not retry a claimed request after a failure or restart. Replacing/revoking grants drops pending starts and invalidates captured grant revisions, and disconnecting clears the mailbox token and grants. Revocation does not stop an already-dispatched session.

Status reads summarize only whether the inspected workspace has an active local session; no local IDs, titles, paths, transcript, or files are posted. A start waits in memory for explicit phone approval. Refresh to see the Bot, workspace, and exact prompt, then confirm the start or decline it; there is no push notification. Connector rechecks the device and grant before starting a new session with auto-approval disabled. Subsequent sensitive operations still use Devin's existing approval flow. Connector posts a short result to the same Cloud session (Devin may resume a suspended session when it receives the result). Local audit events contain only action codes and timestamps.
