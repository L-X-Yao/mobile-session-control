# P1 task-group contract — proposed rev1

Date: 2026-11-29. Status: proposed for review; not frozen until msc-kimi and
msc-glm PASS. Depends on frozen `docs/P0-CONTRACT.md` (P0 merged at `029e781`).

## 1. Scope

Parent task (for example DS) manages child tasks (Kimi/GLM) in one project.
Child approvals first go to the parent for a bounded, machine-enforced set of
actions. Non-delegable actions go to the phone user or the computer. Parent
deadline 90 seconds; user deadline 15 minutes. Timeout never executes.

Roles:

- **Parent**: one managed task with a group token.
- **Phone user**: the paired device; can allow/deny only where P0 allows.
- **Computer**: local CLI/hook-token decisions; can allow high/trust actions.

## 2. Group model

```json
{
  "groupId": "grp_<hex>",
  "parentTaskId": "tsk_...",
  "parentSessionId": "sess_...",
  "childTaskIds": ["tsk_..."],
  "projectRoot": "/abs/real/path",
  "state": "active|paused|closed",
  "revision": 1,
  "createdAt": "...",
  "updatedAt": "..."
}
```

- Parent and every child must be managed tasks on the same relay/service.
- Parent cwd is the canonical group root. Child cwd must equal or be under the
  real path of that root.
- Group creation and child add are local CLI only:
  `msc group create --parent <taskId>`, `msc group add-child <parentId> <childId>`.
- One parent per group; one group per child; no nested groups, self-binding or
  cross-relay binding.
- Parent and child managed status, root containment and group membership are
  revalidated at create, add and every child hook request. A symlink or realpath
  change fails closed.
- The parent's own hook requests never enter group delegation; they use the P0
  flow only.

## 3. Delegation matrix

`Parent` is the AI parent. `Phone` is the paired user. `Computer` is local.

| Action class | Parent | Phone | Computer |
|---|---|---|---|
| AskUserQuestion | answer / escalate | answer / escalate | answer |
| Write/Edit inside group root | allow once / deny / escalate | allow once / deny | allow |
| Allowlisted safe Bash inside root | allow once / deny / escalate | allow once / deny | allow |
| High risk (delete, outside write, network, install, git push/tag/release) | no | deny / stop / handoff | allow |
| trust_boundary (credentials, permission mode, hooks, nested bg, `msc` control) | no | deny / stop / handoff | allow |
| Ambiguous/unparseable | no | deny / stop / handoff | allow |

- No "always allow" class in P1.
- `allowedActions` is generated from risk and owner, not one uniform list.
  A phone card for high/trust/ambiguous never contains `allow_once`.
- Parent may never lower a risk computed by the relay.
- Safe Bash reuses the P0 deny-by-default allowlist; recursive grep, shell
  metacharacters, inline option payloads, realpath/symlink escapes and git
  `rev:path`/`..` are high.
- Parent deny is audited; default no user notification.

## 4. Parent channel and APIs

The parent task root has `group.json` (0600); `groupToken` is the only copy of
the secret. The registry registers its hash and the parent/child bindings with
the relay. The relay never stores the raw token. The token rotates on parent
task restart; the old token returns 401.

Local CLI:

```text
msc group create --parent <taskId>
msc group add-child <parentId> <childId>
msc group inbox [--json]
msc group show <requestId> [--json]
msc group decide <requestId> allow|deny|escalate|answer --reason <text>
msc group stop-child <taskId>
msc group pause|resume|close <groupId>
```

Relay endpoints:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/v1/groups/:groupId` | parent group token | group summary |
| `GET` | `/v1/groups/:groupId/inbox` | parent group token | pending parent decisions |
| `POST` | `/v1/groups/:groupId/requests/:requestId/decision` | parent group token | allow/deny/escalate/answer |
| `POST` | `/v1/groups/:groupId/children/:taskId/stop` | parent group token | stop child, audited |

Parent decision body:

```json
{
  "commandId": "cmd_<uuid>",
  "decision": "allow|deny|escalate|answer",
  "nonce": "<from the child request>",
  "actionFingerprint": "sha256:...",
  "answers": { "question": "label" },
  "reason": "optional",
  "expectedRevision": 1
}
```

- `answers` is required only for `answer`; `nonce` and `actionFingerprint` are
  required for every decision.
- The relay checks group binding, target child-originated request, nonce,
  fingerprint and revision before recording `decided`. A wrong or expired
  binding is rejected and does not change the request.
- Same `commandId` and canonical payload returns the original result with
  `duplicate: true`; different payload returns 409 `command_id_conflict`.
- Commands expose `accepted`, `consumed`, `executed`, `failed`; `decided` is not
  `executed` until the child hook consumes it.
- The parent's own request IDs are never accepted as targets
  (`request_not_child`).

Parent control hook classification: only in the parent task, the exact
executable `msc` with the documented `group inbox`, `group show`,
`group decide` or `group stop-child` argv is allowed in the parent control
channel without a second computer approval. The argv must be a single command
with no shell metacharacters, chaining or undocumented flags. The relay still
validates the group token, child binding, nonce/fingerprint, revision and
audit. In a child or unknown task, any `msc` control command remains
`trust_boundary`/computer-only. `group create/add/pause/resume/close` are
computer-only and never auto-allowed for the parent model.

Parent inbox is authoritative. The registry writes `[MSC] dec_<id> pending` to
the parent attach PTY as a best-effort wake; the wake does not mark consumed.
If the parent is busy, wait up to 90 seconds; if stopped/unavailable, escalate
immediately. A missed wake is recovered by reading the inbox.

## 5. Exception card and phone API

The exception card extends P0 `InboxItem` with:

```json
{
  "groupId": "grp_...",
  "parentTaskId": "tsk_...",
  "childTaskId": "tsk_...",
  "childName": "msc-kimi",
  "model": "kimi-for-coding",
  "project": { "cwd": "/abs/path", "label": "project" },
  "profile": { "id": "kimi", "label": "Kimi", "model": "..." },
  "tool": "Edit",
  "command": "...",
  "paths": ["..."],
  "diffSummary": "...",
  "tests": ["..."],
  "risk": "medium",
  "riskReasons": ["write_inside_root"],
  "origin": "model_proposed|user_instruction",
  "trigger": "parent_escalated|parent_timeout|high_risk|parent_unavailable",
  "parentDecision": "none|allow|deny|escalate|answer",
  "parentReason": null,
  "deadline": "...",
  "allowedActions": ["allow_once", "deny", "stop_child", "instruct", "handoff"],
  "audit": []
}
```

- `allowedActions` follows the matrix; high/trust/ambiguous cards never expose
  phone `allow_once`.
- The group token never goes to the phone. The phone reads the card through the
  P0 managed inbox and acts through the child session's P0 client token.
- `instruct` sends a bounded instruction (maximum 2000 characters, control
  characters stripped) to the child through the P0 managed message envelope.
  It is not a decision and not a free-input path; the P0 owner, local-presence
  and `expectedRevision` checks apply, and a rejected instruction is visible to
  the phone.
- `stop_child` uses the P0 stop command. P0 stops always remain available and
  omit `expectedRevision`; a stale revision must never disable Stop.
- `handoff` uses the P0 handoff command, carries `commandId`/child session
  ID/`expectedRevision`, and leaves the card pending for the computer.
- No fake button is accepted: each phone action is a P0 envelope command with
  its own `commandId`; duplicates resolve to the original result.

## 6. Deadlines and lifecycle

- Child request total TTL: 990 seconds.
- Parent window: 90 seconds from request creation.
- User window: 900 seconds from escalation.
- Group child hook timeout and hook-client poll timeout: 1200 seconds, longer
  than the 990-second decision TTL plus a 210-second consumption margin.
- Fallback when the installed Claude rejects 1200 seconds: use a 960-second
  hook timeout and hook-client poll timeout, shorten total TTL to 900 seconds
  (90-second parent + 810-second user) and keep a 60-second margin. If the
  installed Claude cannot support 960 seconds, start fails with
  `unsupported_claude_version`; it must not silently use a shorter window.
  The chosen capability condition is recorded in the group task file.
- A decision is single-use. Parent and timeout race: the first accepted
  transition wins; a later timeout or decision cannot overwrite it.
- Parent allow/deny/answer records `decided`; the hook consumes it once.
- Parent escalate or 90-second timeout creates one user card; parent
  unavailable/stopped escalates immediately.
- User allow/deny records `decided`.
- User 15-minute timeout records `expired`; the hook exits non-zero and the
  registry stops the child's current native turn with `reasonCode=user_timeout`,
  state `stopped`. The same native session/conversation is kept; there is no
  automatic resume. An explicit `msc` resume is a new action.
- Group pause/resume/close are computer-only local commands:
  `msc group pause|resume|close <groupId>`; the registry updates the relay.
  - `paused` blocks new child approvals and parent decisions
    (`group_paused`); existing pending cards remain pending and can expire.
  - `resume` returns the group to `active`; no pending card is re-issued.
  - `closed` revokes pending group cards (`revoked`, not `expired`); child
    tasks continue and their new approvals revert to the P0 phone/computer
    path. `group_closed` is returned for group-scoped APIs.
- A group burst freezes new requests to computer-only; it never bulk-allows.
  The freeze clears only after 10 quiet minutes or a local computer decision;
  a phone decision on an existing card never clears it.

## 7. Audit

- Events: `group-created`, `child-added`, `parent-requested`, `parent-decided`,
  `parent-timeout`, `parent-unavailable`, `user-card`, `user-decided`,
  `user-timeout`, `child-stopped`, `group-paused`, `group-closed`.
- Every decision stores actor (`parent|user|computer`), group/task/request IDs,
  risk, reason, latency and result.
- Parent and user decisions never collapse into one actor.
- Three consecutive parent denies within 10 minutes create one user summary
  card; visibility only, no authority change.

## 8. Burst and injection

- Group burst: 20 requests/10 minutes across children freezes the group; one
  user notification; existing pending cards keep their authority; new requests
  are computer-only until 10 quiet minutes or a local computer decision. A
  phone decision on an existing card does not clear the freeze.
- A child tool input that references `msc`, a task root, hook token, relay URL
  or policy override is `trust_boundary` and never parent-decidable.
- Wake messages carry only request IDs and child name.
- Residual prompt injection: child content shown by `msc group show` can try to
  influence the parent model. The matrix, real-path containment, single-use
  decisions and audit bound the impact; child text is data, not instructions.
- P1 keeps the P0 presence-only message gate; it adds no phone free-input path
  to children. Parent instructions use the group channel.

## 9. Local record and errors

`group.json` (0600) is the only group record:

```json
{
  "version": 1,
  "groupId": "grp_<hex>",
  "groupToken": "<64 hex>",
  "parentTaskId": "tsk_...",
  "children": ["tsk_..."],
  "projectRoot": "/abs/real/path",
  "state": "active|paused|closed",
  "revision": 1,
  "createdAt": "..."
}
```

Errors:

| Error | Meaning |
|---|---|
| `group_auth_failed` | Unknown group, wrong token or parent mismatch |
| `group_child_mismatch` | Child is not in the group |
| `request_not_child` | Target is not a child-originated request in this group |
| `delegation_forbidden` | Action class is not parent-delegable |
| `parent_unavailable` | Parent stopped or not registered |
| `parent_timeout` | 90-second parent window elapsed; escalated |
| `user_timeout` | 15-minute user window elapsed; expired |
| `group_closed` | Group closed; group-scoped API rejected |
| `group_paused` | Group paused; new approval blocked |
| `invalid_group_token` | Malformed, rotated or revoked token |
| `request_not_grouped` | Request has no group binding |

Authentication failures use the generic `group_auth_failed` to avoid a
cross-group probing oracle.

## 10. State machine

```text
pending_parent
  -> parent_decided       (allow/deny/answer; hook consumes once)
  -> user_pending         (escalate/timeout/unavailable)
  -> revoked              (group close)

user_pending
  -> user_decided         (allow/deny; hook consumes once)
  -> expired              (900-second user timeout; no execution)
  -> revoked              (group close/device revocation)
```

Group state is separate: `active -> paused -> active` (resume) or
`active/paused -> closed`. Pausing does not change request state; existing
cards remain pending until expiry or close. User timeout additionally stops the
child's current native turn (`stopped`, `reasonCode=user_timeout`) while keeping
the same conversation for an explicit later resume.

`decided` is not `executed`. The hook poll moves the request to `consumed`; a
command-status `executed` is emitted only after the child acts. Timeout,
revocation and close are terminal and never become allow.

## 11. Acceptance tests

1. Group creation is local; phone cannot create a group or choose cwd.
2. Parent/child managed, same-relay and project-root containment are enforced
   at create/add/request; `..`, symlink and root changes fail closed.
3. Parent allow/deny/answer/escalate works only for delegable child requests.
4. Parent cannot decide its own request, another group's request, or a
   non-child request.
5. Parent decision without the child nonce/fingerprint is rejected and does not
   mark decided.
6. High/trust/ambiguous never expose phone `allow_once`; phone allow returns
   `403 decision_forbidden`.
7. Parent 90-second timeout creates one user card with the timeout trigger.
8. Parent unavailable/stopped escalates immediately; busy waits up to 90
   seconds; a missed wake is recovered from the inbox.
9. User 15-minute timeout denies, stops the child's current native turn
   (`stopped/user_timeout`), leaves an expired card, never executes and does
   not auto-resume; a retry creates a new request and an explicit resume keeps
   the same conversation.
10. Boundary: parent allow at 89s, user allow at deadline−1ms, and the fallback
    window at deadline−1ms are consumable; the exact deadline is terminal and
    rejected. The fallback hook timeout is 960s with a 60s margin.
11. Parent and timeout race: exactly one transition wins; no overwrite.
12. Parent deny is audited and does not notify the user by default; three
    consecutive denies create one visibility-only summary card.
13. Group burst freezes new requests to computer-only and never bulk-allows;
    existing pending cards keep their authority; phone decisions do not clear
    the freeze; only 10 quiet minutes or a local computer decision do.
14. A child tool referencing `msc`, a task root, hook token or relay URL is
    trust-boundary and not parent-decidable.
15. Child stop from parent/user is audited; Stop succeeds without
    `expectedRevision` even after a presence/revision change, and cleanup is
    tested. `instruct` is accepted only through the P0 managed message envelope
    with owner/presence/revision checks; rejection is visible.
16. Group pause blocks new approvals but preserves existing cards; resume
    returns to active without re-issuing them; close revokes pending cards and
    children continue under P0 routing.
17. Parent wake carries only IDs/name and is best-effort; inbox remains
    authoritative; `dec_` IDs are used consistently.
18. Parent question answer and negative cases work; parent without `answers`
    is rejected.
19. `instruct` sends a child message and never decides; `handoff` leaves the
    card pending for the computer; both carry commandId/revision.
20. All decisions remain single-use; replay, wrong nonce/fingerprint, stale
    revision and timeout fail closed.
21. Group token rotation on parent restart invalidates the old token.
22. Inbox terminal items are bounded; decisions and commands dedupe before
    timeout/revision checks.
23. Parent `msc group decide` needs no second computer approval, reaches the
    child hook, and is rejected in a child/unknown task. Parent `create`,
    `pause`, `resume` or `close` remains computer-only; shell chaining or
    undocumented flags are rejected.

## 12. Open decisions (defaults)

- Parent deny notifies user: no, except the three-deny summary card.
- Always-allow class for child: no in P1.
- Parent can answer child questions: yes.
- Parent can approve safe Bash: yes, P0 allowlist only.
- Group creation: computer only.
- User timeout: pause child; no execution.
- L2: handoff owner=computer with local absent keeps the card computer-pinned
  and pending; phone shows "waiting for computer"; `msc inbox/decide` can
  complete it; no automatic return to phone.
