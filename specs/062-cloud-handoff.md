# Phase 62 — Local to Cloud handoff

With Cloud access enabled, a loaded Local session offers **Hand off**. The
phone takes only the workspace label from the Local response. The Connector
does not expose the Git remote or branch, so the app loads connected
repositories from Devin's v3 repositories endpoint (`GET /v3/organizations/{org_id}/repositories`),
pre-selects a unique workspace-name match when available, and lets the user
search and pick a repository (with a manual fallback if needed) alongside the
pushed branch and a short summary. The app does not inspect files, change
checkouts, push commits, or collect any conversation context automatically.

The preview displays the exact text to be sent, before **Confirm handoff**.
That button sends one authenticated request using the
[Devin v3 Sessions API](https://docs.devin.ai/api-reference/common-flows#hand-off-a-task-from-anywhere):

- New Cloud session: send the preview as `prompt`.
- Existing Bot session: send the preview as `message` to the selected session.
  The picker uses explicit Bot IDs or Cloud settings mappings matched to
  Devin-reported user/service user IDs, just like the Cloud session list. This
  attribution is not a Connector grant. The public API cannot message a
  Bot's main chat or assign a new Cloud session to a Bot.

The [workspace status check in Settings → Bot mailbox](063-bot-mailbox.md#phone-initiated-status-check)
is separate: it uses a signed request to the paired Connector, the
Connector's existing mailbox credential, and a correlated request from the
grant-bound dedicated session. An ordinary handoff or Cloud message is not
an authenticated status reply and does not replace this flow.

No transcript, diff, local identifier, or attachment is added. Push work to
the branch before sending. The app does not retry writes; if a response is
lost, check Devin before submitting again. Turning Cloud off aborts outstanding
requests but cannot undo a confirmed request already received by Devin.

Cloud-to-Local continuation is not part of this phase. The documented CLI
reverse handoff needs a PR branch and changes the Mac checkout; it is not a
phone-side API operation.
