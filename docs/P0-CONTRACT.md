# P0 contract draft — 2026-11-29

Status: frozen 2026-11-29. M1 reviews: msc-kimi PASS, msc-glm PASS. This
contract implements the accepted definition and the P0-0 decision. It reuses
the existing relay session/event/command model where possible.

## 1. Invariants

1. One managed task is one native Claude Code background session. The phone and
   the local terminal attach to that session; the main path never forks.
2. One input owner at a time. Local input always wins; phone input is gated.
3. Risk is computed by the relay, never by the model. The model cannot lower it.
4. No timeout, crash, restart, missing decision or relay outage auto-approves.
5. High-risk and trust-boundary actions are never phone-approvable.
6. A decision is single-use and binds task, session, tool use, nonce and TTL;
   the hook marks it consumed after reading, and replay or reuse is rejected.
7. P0 verification is offline against fake hosts. Real provider, phone, ADB,
   Tailscale, deployment, tag and release remain separate approvals.

## 2. Task root and registration

Default root: `$XDG_STATE_HOME/msc/tasks/<taskId>/`, fallback
`~/.local/state/msc/tasks/<taskId>/`; directory mode `0700`, files `0600`.

```text
<taskRoot>/
  task.json          # registration metadata; no key values
  hook.token         # random per-task hook credential
  hooks/settings.json
  hooks/pre-tool-use.mjs
  presence.json      # local attach heartbeat
  relay-session      # written by the service: relay session id
  logs/
```

`task.json`:

```json
{
  "version": 1,
  "taskId": "tsk_<uuid>",
  "name": "msc-<short>",
  "cwd": "/absolute/project/path",
  "profileId": "deepseek",
  "model": "deepseek-flash[1m]",
  "native": { "shortId": "f5e865ff", "sessionId": "<uuid>", "pid": 1234 },
  "createdAt": "2026-11-29T05:00:00.000Z",
  "state": "starting"
}
```

The service scans task roots every 2 seconds, validates ownership and modes,
merges `claude agents --json` by exact `shortId`/`sessionId`, and reconciles
state. A task root without a live native session is shown `stopped`. Unknown or
foreign roots are ignored. The service never accepts a client-supplied task
root path.

## 3. Managed start

CLI shape:

```text
msc [--profile <id>] [--model <model>] [--name <name>] [--resume <id>] [prompt]
```

- Resolve the provider profile through the existing profile loader; use its
  `baseUrl`, key file and key env. Use a dedicated managed config dir per
  profile: `$XDG_STATE_HOME/msc/claude-config/<profileId>`; never point
  `CLAUDE_CONFIG_DIR` at an interactive `~/.claude` directory. No real-HOME
  fallback.
- Create the task root. Write a task-scoped `--settings` file with the
  `PreToolUse` hook; do not modify the user's global settings.
- The hook matcher covers every mutating tool: `Bash`, `Write`, `Edit`,
  `NotebookEdit` and all `mcp__.*` tools. A mutating tool without a matching
  hook must be blocked in manual mode. A worker attempt to start a nested
  `claude --bg` is classified `trust_boundary` and denied.
- Ensure the exact `cwd` is trusted for this profile config. A new cwd requires
  an explicit local confirmation; store the confirmations in a profile-level
  allowlist at `$XDG_STATE_HOME/msc/trust/<profileId>.json` (0600). Never
  auto-trust a client-supplied path.
- P0 task creation and cwd selection are local CLI only. The phone cannot create
  a task, choose a cwd or change the profile; those are P1.
- Required env: `CLAUDE_CONFIG_DIR`, `TMPDIR`, provider env,
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
  `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`,
  `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`,
  `DISABLE_AUTOUPDATER=1`.
- Require `claude --version` capabilities: background, attach, agents JSON,
  stop and hook `onFailure: block`. Fail with `unsupported_claude_version`
  otherwise.
- Start `claude --bg --name <name> --model <model> --permission-mode manual
  --settings <task-settings> <prompt>`. Capture the short id and session id.
- Wait until `claude agents --json` reports the exact session. Then run the
  local `msc attach` path and record the local presence heartbeat.
- `--resume` resumes an existing conversation; if the native session is still
  running, use attach, never a copy.

## 4. Task state

Internal task model:

```json
{
  "taskId": "tsk_...",
  "relaySessionId": "sess_...",
  "kind": "managed",
  "state": "starting|running|waiting_approval|waiting_input|completed|failed|stopped",
  "lastTurn": { "status": "completed|failed|cancelled", "at": "..." },
  "reasonCode": null,
  "reasonMessage": null,
  "project": { "cwd": "...", "label": "..." },
  "profile": { "id": "deepseek", "label": "DeepSeek", "model": "..." },
  "native": { "shortId": "...", "sessionId": "<native-uuid>" },
  "control": {
    "owner": "computer|phone|none",
    "since": "...",
    "revision": 1,
    "localPresent": true
  },
  "freshness": {
    "lastActivityAt": "...",
    "stale": false,
    "currentAction": "...",
    "lastOutput": "..."
  },
  "parentTaskId": null,
  "groupId": null,
  "createdAt": "...",
  "updatedAt": "..."
}
```

`completed` means the last turn completed and the task is idle; it is not a
terminal state. A new message on a live session moves it to `running`. An
explicit resume moves it to `starting` and then `running` when the native session
is observed. Attach only updates presence and control; it never changes state.

| From | Event | To |
|---|---|---|
| starting | native session observed | running |
| running | permission request | waiting_approval |
| waiting_approval | allow or deny | running |
| waiting_approval | request expired or revoked | running if the turn continues, otherwise completed/failed by the turn end |
| waiting_approval | turn-end completed | completed |
| waiting_approval | turn-end failed | failed |
| waiting_approval | turn-end cancelled | stopped if the user stopped it, otherwise failed (`turn_cancelled`) |
| running | question request | waiting_input |
| waiting_input | answer | running |
| waiting_input | question expired | running if the turn continues, otherwise completed/failed by the turn end |
| waiting_input | turn-end completed | completed |
| waiting_input | turn-end failed | failed |
| waiting_input | turn-end cancelled | stopped if the user stopped it, otherwise failed (`turn_cancelled`) |
| running | turn-end completed | completed |
| running | turn-end failed, process error or native mismatch | failed |
| any | Stop | stopped |
| any | native session missing during reconcile | stopped (`reconcile_stopped`) |
| any | attach | no state change; presence and control only |
| completed, failed or stopped | new message on a live session | running |
| completed, failed or stopped | explicit resume | starting, then running when observed |

`reasonCode` is one of `turn_failed`, `turn_cancelled`, `process_exit`,
`native_missing`, `stopped_by_user`, `reconcile_stopped`,
`permission_expired`, `question_expired`, `relay_unavailable`,
`unsupported_version`, `daemon_dead`, `approval_denied`; `reasonMessage` is
bounded text for the UI.

Unmanaged sessions appear in the list with `kind: "unmanaged"` and read-only
state; no decision events and no takeover claim. Stop is available only if a
control channel exists.

## 5. Relay mapping, auth and DTOs

One managed task maps to one existing relay session. The service creates the
session with `kind: "managed"`; it does not spawn an SDK worker. The existing
session, event and command endpoints remain the transport.

### 5.1 Auth matrix

| Endpoint or action | Auth | Scope |
|---|---|---|
| `GET /v1/sessions` | pair/device token | task list |
| `GET /v1/sessions/:id` | client token | one session |
| `POST /v1/sessions/:id/client-token` | pair/device token | managed session only; mints a bound client token |
| `GET /v1/inbox` | pair/device token | managed tasks |
| `GET /v1/sessions/:id/events` | client token | one session |
| `POST /v1/sessions/:id/messages` | client token | one session |
| `POST /v1/sessions/:id/commands` | client token | one session |
| `POST /v1/sessions/:id/control` | client token | one session |
| `POST /v1/hooks/requests` | hook token | one task |
| `GET /v1/hooks/requests/:id` | hook token | one request |
| `POST /v1/hooks/requests/:id/decision` | hook token | local `msc decide` only |

`POST /v1/sessions/:id/client-token` returns
`{ relaySessionId, clientToken, expiresAt }`. The token is bound to the paired
device and the relay session, is revoked by device revocation, and cannot be
minted for an unmanaged session (`403 task_not_managed`). The pair token can
list sessions and read the inbox but cannot read detail, events or commands.

The client-token TTL is capped at the remaining pair/device token TTL. Renewal
uses the same mint endpoint with the pair/device token; an expired token returns
`401 token_expired`, and a device that no longer passes pairing cannot renew.
Revocation invalidates the token immediately.

### 5.2 IDs

`relaySessionId` is the stable phone-facing task ID and deep-link key.
`nativeSessionId` is the Claude Code UUID and stays internal to the service,
hooks and evidence. Existing event `sessionId` remains the relay session ID for
compatibility; new events also carry `nativeSessionId` only in manager/hook
payloads. Clients never use the native UUID for routing.

### 5.3 TaskSummary

```json
{
  "relaySessionId": "sess_...",
  "taskId": "tsk_...",
  "kind": "managed",
  "name": "msc-ds",
  "project": { "cwd": "/abs/path", "label": "mobile-session-control" },
  "profile": { "id": "deepseek", "label": "DeepSeek", "model": "..." },
  "state": "starting|running|waiting_approval|waiting_input|completed|failed|stopped",
  "lastTurn": { "status": "completed|failed|cancelled", "at": "..." },
  "reasonCode": null,
  "lastOutput": "...",
  "pending": { "approval": false, "question": false },
  "control": {
    "owner": "computer",
    "localPresent": true,
    "revision": 1,
    "canSend": false,
    "notificationsMuted": true
  },
  "freshness": { "lastActivityAt": "...", "stale": false },
  "guard": { "approvalBurstFrozen": false, "until": null },
  "updatedAt": "..."
}
```

`lastOutput` is bounded to 500 characters. The list is sorted by
`updatedAt` descending; blocked tasks are marked by `pending`.

### 5.4 InboxItem

```json
{
  "itemId": "inb_...",
  "kind": "approval|question|failure|completion",
  "relaySessionId": "sess_...",
  "taskId": "tsk_...",
  "requestId": "dec_...",
  "turnId": null,
  "eventId": null,
  "status": "pending|decided|consumed|expired|revoked|event",
  "blockedAt": "...",
  "createdAt": "...",
  "expiresAt": "...",
  "task": { "name": "msc-ds", "project": "...", "profile": "DeepSeek" },
  "payload": { "summary": "...", "risk": "medium", "tool": "Edit" },
  "allowedActions": ["allow_once", "deny", "stop"],
  "dedupeKey": "request:dec_..."
}
```

Field rules by kind:

| Field | approval/question | failure | completion |
|---|---|---|---|
| `requestId` | required | `null` | `null` |
| `turnId` | `null` | nullable (a failure can happen before the first turn) | required |
| `eventId` | `null` | required | required |
| `status` | `pending`, `decided`, `consumed`, `expired`, `revoked` | `event` | `event` |
| `blockedAt` | required | `null` | `null` |
| `expiresAt` | required | `null` | `null` |
| `allowedActions` | server-generated | `["open"]` | `["open"]` |
| `dedupeKey` | `request:<requestId>` | `failure:<relaySessionId>:<eventId>` | `completion:<relaySessionId>:<turnId>` |
| `itemId` | stable for the request lifetime | event ID | turn ID |

Pending approvals and questions sort by `blockedAt` ascending. Failures and
completions sort by `createdAt` descending and come after pending items.
Decided, consumed, expired and revoked items stay visible for a bounded
retention window and are never shown as pending. The deep link uses
`relaySessionId`; `itemId` is stable for the item lifetime.

A task before its first turn has `lastTurn: null`, `lastOutput: ""`,
`reasonCode: null`, `pending` both false, and `guard.approvalBurstFrozen:
false`. These are explicit null/empty values, not omitted fields.

New control endpoint: `POST /v1/sessions/:id/control` accepts the command
envelope from §8.1:

```json
{
  "commandId": "cmd_<uuid>",
  "type": "control",
  "relaySessionId": "sess_...",
  "payload": { "owner": "computer|phone" },
  "expectedRevision": 1,
  "clientSentAt": "..."
}
```

The service validates presence, refuses phone takeover while local presence is
fresh, and returns `409 control_revision_stale` for a stale revision. Stop uses
the existing `stop` command and is allowed from the phone even when read-only.

## 6. Decisions and hook

The existing `permission-request` event is extended:

```json
{
  "type": "permission-request",
  "requestId": "dec_<uuid>",
  "nonce": "<random>",
  "taskId": "tsk_...",
  "relaySessionId": "sess_...",
  "toolUseId": "toolu_...",
  "tool": "Bash",
  "detail": "...",
  "action": { "command": "...", "paths": ["..."], "diffSummary": "...", "testSummary": "..." },
  "actionFingerprint": "sha256:<hex>",
  "risk": { "level": "auto|medium|high|trust_boundary", "reasons": ["write_path"], "autoAllowed": false },
  "trigger": { "source": "user_instruction|model_proposed", "promptId": "...", "excerpt": "..." },
  "pinnedOwner": "computer|phone",
  "allowedActions": ["allow_once", "deny", "stop", "handoff"],
  "status": "pending",
  "expiresAt": "2026-11-29T05:15:00.000Z"
}
```

`actionFingerprint` is computed by the relay over the canonical immutable action,
the tool use ID and the nonce. Canonical JSON means recursively sorted keys,
UTF-8 and no insignificant whitespace; the hash is SHA-256. The hook verifies it
before execution; a mismatch is a deny and a 409. The model cannot supply or
change it.

The client-facing `permission-request` omits `nativeSessionId`; only the hook
request body carries it to the relay. Events carry the relay session ID for
routing.

The hook flow:

1. The hook reads stdin JSON and `hook.token`.
2. It posts `POST /v1/hooks/requests` with `Authorization: Bearer <hookToken>`
   and `{ relaySessionId, nativeSessionId, toolUseId, tool, action, nonce }`.
   The relay computes the fingerprint and returns
   `{ requestId, actionFingerprint, expiresAt }`.
3. It polls `GET /v1/hooks/requests/:requestId?nonce=<nonce>` with the same
   token until a decision or its own timeout. The hook timeout is longer than
   the decision TTL. Pending returns 202; a decision returns 200.
4. It prints `permissionDecision` `allow` or `deny`; `onFailure: block` makes a
   timeout or relay outage block the tool.
5. The relay deletes the decision after the hook reads it; the hook writes a
   consumed marker in the task root. Replay, wrong nonce, wrong fingerprint and
   an already-consumed request all return 409. The hook token is per task and
   rotates on task restart, not on a service restart.

Decision command: existing `permission-decision` extended with `commandId`,
`nonce` and `actionFingerprint`:

```json
{
  "commandId": "cmd_<uuid>",
  "type": "permission-decision",
  "relaySessionId": "sess_...",
  "payload": {
    "requestId": "dec_...",
    "nonce": "...",
    "actionFingerprint": "sha256:<hex>",
    "decision": "allow_once|deny",
    "reason": "..."
  },
  "clientSentAt": "..."
}
```

Reject with 409 on stale, reused, wrong-nonce, wrong-fingerprint or
already-resolved requests. No decision auto-allows on expiry.

Permission and question requests share a lifecycle event:

```json
{
  "type": "request-status",
  "requestId": "dec_...",
  "kind": "permission|question",
  "relaySessionId": "sess_...",
  "status": "issued|decided|consumed|expired|revoked",
  "decision": "allow_once|deny|null",
  "actor": "user|computer|system",
  "at": "...",
  "actionFingerprint": "sha256:<hex>|null"
}
```

`decided` means a decision was accepted; `consumed` means the hook read it. For
`allow_once` the tool may proceed; for `deny` it does not execute. The UI
disables a card on `decided` and shows `consumed`, `expired` or `revoked` as a
terminal result. The inbox exposes `expired` and `revoked`; neither remains
pending. Questions use the same lifecycle with `kind: "question"` and no action
fingerprint. Expiry and revocation are audit events.

Risk table:

| Level | Phone behavior |
|---|---|
| auto | Read-only, no network, inside the task path, reversible; allow and audit |
| medium | Write, test or task-scoped command; one-screen card, allow once or deny |
| high | Destructive, credentials, network exposure, or any Bash command whose write path cannot be parsed; computer only |
| trust_boundary | Permission mode/settings, hooks, commit/push/tag/release, package install, ADB, deploy, device trust, nested background session; computer only |

`Bash` is never `auto`. A compound or unparseable command, a missing write-path
extraction, or any uncertainty escalates to `high` / computer only. A
`task-scoped` command means the cwd and allowed paths, no network, no delete and
a reversible effect; otherwise it is `high`.

## 7. Attach, input and control

- Local: `msc attach` runs `claude attach <shortId>` in a PTY and writes a
  presence heartbeat every few seconds. Raw `claude attach` is supported for
  viewing but is not presence-aware; the supported local path is `msc attach`.
- Phone: the service runs one PTY `claude attach <shortId>` per active phone
  control session. Phone messages are written to that PTY; terminal output is
  fallback only. Structured state still comes from transcript and hooks.
- Two attach clients may coexist; the product relies on the service gate, not
  on Claude Code locking. Local presence freshness wins; a stale heartbeat
  (default 15 seconds) allows phone takeover.
- Control owner is visible on both sides. Phone Stop is allowed even when the
  phone is otherwise read-only.
- A decision pins the control owner at issue time. A later control flip does not
  transfer or invalidate an already-issued decision; `allowedActions` is
  computed at issue time and carried on the card.
- The relay enforces decision authority. A local hook-token decision is accepted
  for any pending request, because local input always wins. A phone
  client-token decision is accepted only when `pinnedOwner: "phone"`; otherwise
  it returns `403 decision_owner_mismatch`, and the phone can only stop or
  hand off. `deny` is a decision and follows the same authority. `handoff`
  transfers `pinnedOwner` to the computer.
- Raw `claude attach` can input without a heartbeat. It is unsupported for
  presence and is a documented residual risk; the supported local path is
  `msc attach`.

### 7.1 Action matrix

`allowedActions` is authoritative. The client never invents buttons.

| Risk | owner=computer | owner=phone | owner=none |
|---|---|---|---|
| auto | allow and audit | allow and audit | take control, then allow |
| medium | stop, handoff; allow and deny only on the computer | allow once, deny, stop | take control, then allow or deny |
| high | stop, handoff; allow and deny only on the computer | deny, stop, handoff; allow requires handoff to the computer | take control; phone still cannot allow |
| trust_boundary | stop, handoff; allow and deny only on the computer | deny, stop, handoff | take control; phone still cannot allow |

- `canSend` is false while local presence is fresh; `notificationsMuted` is true
  at the same time.
- `handoff` is a command that changes the decision owner to the computer and
  the control owner to the computer; the local user decides with
  `msc inbox` / `msc decide <requestId> allow|deny`, which posts to
  `POST /v1/hooks/requests/:id/decision` with the task's hook token. The hook
  stays blocked until the decision or expiry.
- A phone `allow_once` for high or trust-boundary returns
  `403 decision_forbidden`.
- `control.revision` increments on every owner change; commands carry
  `expectedRevision`; a stale revision returns `409 control_revision_stale`.
- Phone Stop is always allowed, even when `canSend` is false.
- `owner=none` requires an explicit `control` command before allow or deny; the
  displayed owner does not change implicitly.

### 7.2 Approval burst guard

Every task has a decision-request rate limit. Default: 10 requests in 10
minutes; configurable per task. When the limit is crossed:

- subsequent requests are computer-only; phone `allowedActions` are `stop` and
  `handoff`; the computer can allow or deny;
- phone cards are disabled for decisions, and the task shows
  `approvalBurstFrozen` with an `until` time;
- the hook stays blocked; the relay does not auto-deny;
- the freeze clears after 10 quiet minutes or a local decision;
- the event log records the threshold crossing as a possible prompt-injection
  signal.

A phone `allow_once` or `deny` while frozen returns `403 decision_forbidden`.

## 8. Reconnect and idempotency

### 8.1 Command envelope

Every mutating request uses one envelope:

```json
{
  "commandId": "cmd_<uuid>",
  "type": "message|permission-decision|question-answer|stop|control|handoff",
  "relaySessionId": "sess_...",
  "payload": {},
  "expectedRevision": 1,
  "clientSentAt": "..."
}
```

`expectedRevision` rules:

| Type | Rule |
|---|---|
| `message` | required; a stale revision returns `409 control_revision_stale` |
| `stop` | omitted; always allowed |
| `permission-decision`, `question-answer` | optional; a phone decision requires `pinnedOwner=phone`, otherwise `403 decision_owner_mismatch`; a provided stale revision returns `409 control_revision_stale` |
| `control`, `handoff` | required; a stale revision returns `409 control_revision_stale` |

A delayed phone decision is rejected by the pin only when the request is pinned
to the computer. A request pinned to the phone remains valid across a control
flip by design. A delayed message, control or handoff is rejected by the
revision. The envelope is used by message, decision, answer, Stop, control and
handoff; no mutation endpoint accepts a bare payload.

Payloads:

- `message`: `{ content }`
- `permission-decision`: `{ requestId, nonce, actionFingerprint, decision, reason }`
- `question-answer`: `{ requestId, answers }`
- `stop`: `{}`
- `control`: `{ owner }`
- `handoff`: `{ requestId }`; changes the decision and control owner to the
  computer and keeps the request pending for `msc decide`.

### 8.2 Dedupe rules

- Scope is one relay session plus `commandId`; the mapping is persisted across
  service restart.
- Same `commandId` and same canonical payload returns the original result with
  `duplicate: true` (HTTP 200). Canonical payload means recursively sorted keys,
  UTF-8 and no insignificant whitespace.
- Same `commandId` and different payload returns `409 command_id_conflict`.
- Different `commandId` is a new command, even if semantically identical; the
  layer that must be single-use is the decision request, not the command.
- Dedupe covers at least the P0 retention window; expired results are retained
  until the task closes.

### 8.3 Accepted versus executed

A command has its own state: `accepted`, `consumed`, `executed`, `failed`,
`expired`. The POST returns `202 accepted` with a `commandSeq`; it never means
the action already ran. A `command-status` event reports every transition:

```json
{ "type": "command-status", "commandId": "cmd_...", "status": "accepted|consumed|executed|failed|expired", "reason": "...", "at": "..." }
```

- Message: `consumed` when written to the PTY; `executed` when the turn starts.
- Decision: accepted, then `request-status decided`, then `request-status
  consumed` when the hook reads it.
- Stop: `executed` when the native stop completes, otherwise `failed`.
- Control: `executed` on owner change; `failed` with `control_denied` or
  `control_revision_stale`.
- The client must not show "executed" until the corresponding event.

### 8.4 Reconnect and restart

- Pending decisions persist across reconnect and service restart; expired
  decisions never replay.
- After a service restart or daemon death, reconcile task roots, `agents --json`
  and transcripts; mark missing tasks `stopped`; do not auto-resume (C12).
- The phone loads events after its last sequence; no duplicate messages.
- An upgrade drains busy workers before replacing the version, then reruns the
  P0 spike suite (C15).

## 9. Revocation

`POST /v1/device/revoke` existing behavior plus:

- revoke the device token, its pairing token and all session bindings;
- close the phone SSE/poll streams;
- kill the service-owned phone PTY attach;
- invalidate every pending decision held by that device, fail closed; each is
  recorded `revoked`, never left pending;
- return control to the local owner;
- keep the local task and its conversation untouched;
- require re-pairing; write an audit event.
- A revoked device cannot list, approve, send, take control or stop.

## 10. Task group extension (P1)

Reserved fields: `parentTaskId`, `groupId`, `delegation` on the task/decision.
P1 behavior is defined in the task-group design: parent 90 s,
user 15 min, parent allow/deny/escalate, exception card, no auto-allow on
timeout. P0 does not implement delegation; it only reserves the fields so the
contract does not break.

## 11. Error codes

| Code | Meaning |
|---|---|
| `unsupported_claude_version` | Required native capability missing |
| `task_root_invalid` | Task root ownership/mode/path validation failed |
| `task_not_found` | Unknown task |
| `task_not_managed` | Operation requires a managed task |
| `decision_not_pending` | No matching pending decision |
| `decision_nonce_invalid` | Wrong or reused nonce |
| `decision_expired` | TTL elapsed; no execution |
| `decision_forbidden` | Risk class not phone-approvable, or approval burst frozen |
| `decision_owner_mismatch` | Phone decision on a request pinned to the computer |
| `action_fingerprint_mismatch` | Decision does not match the issued action |
| `control_denied` | Local presence owns input |
| `control_revision_stale` | Control owner changed after the command was prepared |
| `command_id_conflict` | Same command ID with a different payload |
| `hook_unauthorized` | Bad hook token |
| `relay_unavailable` | Hook must fail closed |
| `native_session_mismatch` | shortId/sessionId does not match the task |
| `reconcile_stopped` | Task vanished; state set to stopped, no auto-resume |

## 12. Acceptance tests

Offline only, fake providers:

1. Start, list, detail, attach, close-terminal survival.
2. Two clients see one session; local presence gates phone input.
3. Allow, deny, question answer, Stop.
4. Decision replay, wrong nonce, wrong `actionFingerprint`, expiry and timeout
   all fail closed.
5. Risk table: auto/medium/high/trust-boundary cases; every Bash case is at
   least medium and unparseable Bash is high.
6. Network drop, duplicate command, service restart, daemon death. Same
   command ID with the same payload returns `duplicate: true`; a different
   payload returns `409 command_id_conflict`; the duplicate result survives
   restart.
7. Device revocation closes phone access, invalidates that device's pending
   decisions and returns control to the local owner.
8. Egress assertion: only the fake provider; no marketplace clone; DNS checked.
9. No fork on the main path; stop/attach returns the same session id.
10. Every mutating tool matcher is present; an unmatched mutating tool blocks in
    manual mode; a nested `claude --bg` is denied as `trust_boundary`.
11. Two managed tasks sharing one profile config dir complete turns without
    `.claude.json` corruption.
12. An expired decision appears as `expired` in the inbox with lifecycle audit
    entries; it never remains pending.
13. The phone cannot create a task, choose a cwd or change the profile.
14. `POST /v1/sessions/:id/client-token` mints a bound token for a managed
    session; an unmanaged session returns `403 task_not_managed`; revocation
    invalidates the token; the TTL never exceeds the pair token's remaining
    TTL; renewal requires a valid paired device; expiry returns
    `401 token_expired`.
15. State transitions cover `waiting_input`, `completed -> running` on a new
    message, `failed` with `reasonCode`, a failure before the first turn (null
    `turnId`, required `eventId`), and `stopped` on reconcile.
16. TaskSummary and InboxItem contain every field in §5.3/§5.4; the deep link
    uses `relaySessionId`; pending, decided, consumed, expired and revoked are
    distinguishable after reconnect.
17. A decision has separate `decided` and `consumed` events; questions have the
    equivalent lifecycle.
18. Action matrix: high-risk phone allow is `403 decision_forbidden`; a phone
    decision, including a question answer, on a computer-pinned request is
    `403 decision_owner_mismatch`; a local hook-token decision is accepted for
    any pending request; handoff transfers the pin; stale `expectedRevision` is
    409; local presence sets `canSend=false` and `notificationsMuted=true`.
19. Reconnect after a decided or expired card leaves it disabled; a stale owner
    command cannot re-open it.
20. Approval burst: after the configured threshold, later requests have no
    phone allow, cards show frozen, the hook stays blocked and the action is not
    auto-denied; the freeze clears after the quiet window.
21. A hook token from a previous task run returns `401 hook_unauthorized` after
    task restart; the new token works.
22. Ownership-cycle stale message: a phone message prepared at revision 1 is
    delayed while the computer takes over at revision 2 and the phone returns at
    revision 3; the delayed message is rejected with
    `409 control_revision_stale` and does not run; the current-revision message
    is accepted.
23. Evidence manifest with PASS/NO_GO/`NO_DATA`.

## 13. Open items for review

- Managed config is the dedicated per-profile dir described in §3; never the
  interactive `~/.claude`. Fresh config is used only in tests.
- Raw `claude attach` is unsupported for presence but allowed for viewing; the
  residual input-without-heartbeat risk is documented.
- Presence heartbeat interval and stale threshold; proposal: 5 s / 15 s.
- Hook token rotation is defined as per task, on task restart.
