# 063 — Opt-in Bot mailbox

The iPhone's Cloud access remains off by default. The Mac and Windows Connectors have a separate, default-off Bot mailbox. Local session discovery, pairing, and permissions do not depend on it. No new listener, public relay, or release is required.

## iPhone journeys

| Situation | Before | After |
| --- | --- | --- |
| First use | On iPhone, enable Cloud and pair a computer before Settings exposes Bot mailbox. On Connector, configure the mailbox. In Devin, have the Bot check in. Refresh manually on the iPhone or Connector and approve there if permitted. | Open **Settings → Bot mailbox → Saved shortcuts and workspace status** from the drawer's **Settings**, or from **Settings** on the welcome screen if unpaired. Show the next missing action and its owner: pair from the iPhone and computer; configure the mailbox on Connector; ask the Bot to check in from Devin; or review its named pending request with the workspace, scope, expiry, and the device that can approve it. Recheck when the iPhone returns to the app. With the mailbox enabled, **Connect a bot** copies the check-in message and tells the user to paste it into their bot chat in Devin. Raw tags and IDs stay under Advanced. While waiting for a first check-in or approval, the visible Bot mailbox screen rechecks that computer every five seconds for up to five minutes. Backgrounding or leaving the screen suspends checks. An approved bot appears without a manual refresh. After timeout the user can check again. The iPhone does not need a Cloud credential to use the mailbox. Local-only use remains available. |
| Paired Mac, approved Frankie | Open Settings, select the Mac and refresh, then read raw grant IDs. No status action. | Open **Settings → Bot mailbox → Saved shortcuts and workspace status → Frankie → Check workspace status**. Keep the paired computer, approval for `swe-2-demo`, `Read status`, expiry, and the last verified result and timestamp distinct. Neither pairing nor approval is repeated. Discover active grants from each paired Connector; same-name Bots on different computers are separate. |
| Mac offline, wrong computer, or expired grant | Undefined and failed reads show the enable instruction. Expired grants can still appear. | On iPhone distinguish loading, enabled, explicitly off, unreachable, denied, and unsupported. Offer reconnect/retry, computer selection, or update/permission guidance as applicable. An old Connector's opaque 404 means unavailable or not permitted, not Off. Expired or revoked access cannot be used; for an expired or replaced grant, the owner reviews access on Connector. Keep older status results visibly historical and discard in-flight responses from an earlier selection. |

## Open a Bot in Devin

On iPhone, go to **Settings → Bot mailbox → Saved shortcuts and workspace status**
to open a saved shortcut or paste the Bot page's URL from Devin to save an
**Open in Devin** shortcut. If no computer is paired, start from **Settings**
on the welcome screen. The mailbox does not supply a verified page URL: its hello contains
a Bot ID and optional display name, not a link or the Bot's current chat
session. Otterin does not infer a URL or Bot identity from a name.

Only `https://app.devin.ai/org/<slug>/bots/<id>` and
`https://app.devin.ai/bots/<id>` are accepted, with no
credentials, port, query, or fragment. On a grant card, the URL's ID must
match the grant's `bot-<id>`; without a grant, the pasted URL supplies the
ID. The phone saves the shortcut by that ID, separately from Connector
grants. The shortcut can open Devin without pairing, a reachable Connector,
or Otterin Cloud opt-in; the phone still needs internet and Devin sign-in.
Saving or opening it cannot grant workspace access or check local status.

## Set up a grant

1. In Connector's **Bot mailbox**, refresh and enter a Devin organization ID and PAT with `ViewOrgSessions` and `ManageOrgSessions`. Connector stores its PAT, grants, and replay records with the rest of its protected state (macOS Keychain or Windows user-scoped DPAPI). This is independent of the iPhone's Cloud credential.
2. Use **Copy Bot check-in message** and give the instruction to each Bot. The Bot starts a dedicated Cloud session, adds the displayed mailbox tag, and posts a Devin-authored hello with its Bot ID and optional display name. In the Mac Connector or paired iPhone, refresh to see requests. Set the workspace, scope and expiry once, then **Allow**, **Dismiss**, or **Allow all**. The defaults are the only or most recently used workspace, read status only, and one day. Requests expire five minutes after the hello.
3. **Add manually** still accepts the exact `devin-…` session ID, its API-returned `user_id`, and the Bot ID for display. Connector grants one local workspace, status and/or start, and at most 30 days. One grant per creator and Cloud session is supported, so **Allow all** is disabled when two pending requests share a creator. They can still be decided one at a time. Copy the opaque workspace ID, not a filesystem path, when the Bot needs to make a scoped request.
4. On iPhone, open **Settings → Bot mailbox**. Choose **Saved shortcuts and workspace status** for shortcuts and status, or **Manage Bot mailbox** for a paired computer to manage its grants. Connector's existing **Start sessions** permission is necessary for the signed mailbox endpoint, even for reads; this is separate from a Bot's **Read status** scope. Keep this gate without granting broader rights. If the desktop owner turns on **Allow paired iPhones to manage grants**, the phone can also add, replace, and revoke grants. This toggle cannot be changed from the phone.

## Mailbox format

Connector persists the PAT and organization ID only in its protected state, not in a separate plaintext file. The PAT travels in the outbound HTTPS authorization header; neither credential is returned to the phone or included in native IPC replies or audit events. Connector verifies the organization and token with the v3 session-list endpoint before saving. A rejected configuration leaves the old credentials and grants intact; a validated switch to a different organization clears the old organization's grants.

Connector polls the organization's v3 sessions and messages endpoints over outbound HTTPS. It checks the returned organization, tag, Cloud session ID, and creator `user_id` against the grant. Only a Devin-authored message (`source: 'devin'`) with this exact prefix and a single JSON object is a request:

```text
OTTERIN_MAILBOX_V1 {"action":"hello","botId":"bot-your-id","name":"Your Bot name"}
OTTERIN_MAILBOX_V1 {"action":"status","workspaceId":"<opaque workspace ID>"}
OTTERIN_MAILBOX_V1 {"action":"start","workspaceId":"<opaque workspace ID>","prompt":"Summarize the local build documentation."}
```

User-authored messages, unknown actions, and ungranted or out-of-scope status and start requests cannot access a workspace. A Devin-authored message can still be influenced by untrusted content; the prefix is not proof of intent. The displayed Bot ID and name are not authorization credentials. A name in a hello is limited to 80 characters, sanitized, and labeled **Name given by the Bot**; when missing or empty, the Connector uses the sanitized session title. The Connector binds the real creator and session IDs from the API. It does not retain message content for access requests.

Tag-only discovery examines a bounded page of recent unarchived sessions for hello messages only. A valid fresh hello from a previously ungranted creator/session pair gets one `OTTERIN_MAILBOX_V1 {"result":"pending"}` reply and waits for a decision. Access cards show a short session ID suffix and check-in time to distinguish same-name Bots. If the creator has an active grant for another session, the card warns that Allow replaces the current grant. Allow replies with `{"result":"granted"}`; Dismiss replies with `{"result":"refused","reason":"dismissed"}`, using the same prefix. Five minutes after the hello's API timestamp, both screens hide the pending request without a refresh. On the next poll the Connector claims the expiry and sends `{"result":"refused","reason":"expired"}` to that session. Connector persists the request and final outcome before posting, and does not retry a claimed reply after a failure or restart. Discovery runs after saving the mailbox key, on refresh, and on the normal poll interval.

Polling is bounded to four pages of 25 messages per matched session per cycle and advances by cursor for granted and recently retired sessions while the Connector runs; a long backlog can make a request expire before Connector sees it.

In explicitly monitored sessions, a well-formed status or start request refused for scope, revocation, expiry, or an unknown creator records a reason-only audit code and gets one reply of the form `OTTERIN_MAILBOX_V1 {"result":"refused","reason":"out_of_scope"}`. The other reason codes are `revoked`, `expired`, and `unknown_bot`. The Connector polls recently revoked or expired session IDs for up to five minutes for refusals only. Revoking a pending start also sends a refusal. Refusals never contain the request prompt, workspace, identities, or credentials.

Requests must be newer than their grant and expire five minutes after the message's API timestamp. Connector claims each Cloud session/event pair in protected state before dispatch; it does not retry a claimed request after a failure or restart. Replacing/revoking grants drops pending starts and invalidates captured grant revisions, and disconnecting clears the mailbox token and grants. Revocation does not stop an already-dispatched session.

Status reads summarize only whether the inspected workspace has an active local session; no local IDs, titles, paths, transcript, or files are posted. A start waits in memory for explicit phone approval. Refresh to see the Bot, workspace, and exact prompt, then confirm the start or decline it; there is no push notification. Connector rechecks the device and grant before starting a new session with auto-approval disabled. Subsequent sensitive operations still use Devin's existing approval flow. Connector posts a short result to the same Cloud session (Devin may resume a suspended session when it receives the result). Local audit events contain only action codes and timestamps.

## Phone-initiated status check

The signed bridge negotiates the richer mailbox view and status commands without changing the legacy response contract. Connector initiates a check using its existing mailbox credential; the phone neither receives that credential nor needs its own Cloud credential. The phone selects a grant on its paired computer, not an arbitrary session, creator, or workspace.

1. Connector validates the active grant and posts an ordinary instruction, with a fresh nonce, to its dedicated Devin session. The v3 message API cannot write a Devin-authored message, target a Bot main chat, or correlate later replies on its own.
2. The Bot emits a Devin-authored status command echoing the nonce. Connector verifies the configured organization, tag, creator and session, workspace, scope, expiry, and grant revision before checking local activity. It publishes the correlated result to that same session.
3. The phone polls the same authenticated Connector by nonce. Only a real Connector result can display active or idle. An incomplete listing without activity is not verified idle. A missing Bot response, unsupported Connector, missing check-in, expired/revoked grant, denial, or unreachable computer gets its own recovery guidance, not a success.
