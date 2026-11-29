# P1 task-group contract — proposed rev0

Date: 2026-11-29. Status: proposed for review; not frozen until msc-kimi and
msc-glm PASS. Depends on frozen `docs/P0-CONTRACT.md` (P0 merged at `029e781`).

## 1. Scope

Parent task (for example DS) manages child tasks (Kimi/GLM) in one project.
Child approvals first go to the parent for a bounded, machine-enforced set of
actions. Non-delegable actions go to the user. Parent deadline 90 seconds;
user deadline 15 minutes. Timeout never executes.

## 2. Group model

```json
{
  "groupId": "grp_<hex>",
  "parentTaskId": "tsk_...",
  "parentSessionId": "sess_...",
  "childTaskIds": ["tsk_..."],
  "projectRoot": "/abs/path",
  "state": "active|paused|closed",
  "createdAt": "...",
  "updatedAt": "..."
}
```

- Group creation is local CLI only: `msc group create --parent <taskId>`.
- Child add: `msc start --parent <taskId>` or
  `msc group add-child <parentId> <childId>`.
- Parent cwd is the group root. Child cwd must equal or be under the group root;
  the service resolves real paths and rejects `..`/symlink escape.
- One parent per group; one group per child.
- Phone cannot create/close a group or choose cwd.
- Closing the parent does not kill children; it closes the group and fails
  pending requests closed.

## 3. Delegation matrix

| Action class | Parent | User | Computer |
|---|---|---|---|
| AskUserQuestion | answer / escalate | answer / escalate | answer |
| Write/Edit inside group root | allow once / deny / escalate | allow once / deny | allow |
| Allowlisted safe Bash inside root | allow once / deny / escalate | allow once / deny | allow |
| High risk (delete, outside write, network, install, git push/tag/release) | no | allow once / deny | allow |
| trust_boundary (credentials, permission mode, hooks, nested bg, `msc` control) | no | no | yes |
| Ambiguous/unparseable | no | allow once / deny | allow |

- No "always allow" class in P1.
- The parent's own tool requests are never delegated to itself; only
  child-originated requests enter the matrix.
- Parent deny is audited; default no user notification.
- Parent may never lower a risk computed by the relay.
- Safe Bash reuses the P0 deny-by-default allowlist; no shell metacharacters,
  no options with inline payloads, real-path containment.

## 4. Parent channel

- Parent task root has `group.token` (0600); relay maps it to the parent task
  and group.
- Local CLI:
  - `msc group inbox --json`
  - `msc group show <requestId> --json`
  - `msc group decide <requestId> allow|deny|escalate --reason <text>`
  - `msc group stop-child <taskId>`
- Relay endpoint `POST /v1/groups/:groupId/requests/:requestId/decision`
  authenticates the parent token, checks parent/group/child binding, and
  enforces the delegation matrix.
- A parent's own hook requests never enter the group delegation path. They use
  the P0 flow only and are never parent-decidable. Before accepting a parent
  decision, the relay verifies the target request is child-originated and
  belongs to this group; otherwise `request_not_child`.
- The parent decision body must carry the P0 decision binding:

```json
{
  "commandId": "cmd_<uuid>",
  "decision": "allow|deny|escalate",
  "nonce": "<from the child request>",
  "actionFingerprint": "sha256:...",
  "reason": "optional",
  "expectedRevision": 1
}
```

  The relay checks nonce and fingerprint before recording `decided`; a wrong or
  expired binding is `decision_nonce_invalid`/`action_fingerprint_mismatch`.
- Wake: registry writes a minimal notice to the parent attach PTY when the
  parent is idle: `[MSC] req_<id> pending`. It contains no child text.
- Parent fetches details through the CLI; child content is untrusted input.
- Parent hook classification: exact `msc group inbox/show/decide/stop-child`
  commands are auto only in the parent task; in any child or unknown task they
  are `trust_boundary`.
- Parent busy/dead/90s timeout: escalate to user.
- Parent decisions are audited as `decidedBy=parent` with parent task ID and
  latency.

## 5. Escalation and deadlines

```json
{
  "requestId": "dec_...",
  "groupId": "grp_...",
  "parentTaskId": "tsk_...",
  "childTaskId": "tsk_...",
  "childName": "msc-kimi",
  "model": "kimi-for-coding",
  "tool": "Edit",
  "actionSummary": "...",
  "risk": "medium",
  "riskReasons": ["write_inside_root"],
  "trigger": "parent_timeout|parent_escalated|high_risk|parent_unavailable",
  "parentDecision": "none|allow|deny|escalate",
  "parentReason": null,
  "deadline": "...",
  "remainingMs": 900000,
  "allowedActions": ["allow_once", "deny", "stop_child", "instruct", "handoff"],
  "audit": []
}
```

Action names align with P0: `allow_once`/`deny` are decisions; `stop_child`
stops the child; `instruct` sends a short user instruction to the child input
without deciding; `handoff` moves the card to the computer and leaves it
pending for `msc decide`. No `computer` action name is used.

- Parent 90s starts at child request creation.
- User 15min starts at escalation.
- Parent allow/deny within deadline executes once.
- Parent escalate -> user card immediately with reason.
- Parent timeout/unavailable -> user card, trigger reason.
- High/trust-boundary -> user or computer directly; parent gets read-only notice.
- User timeout -> hook exits 2, child pauses, card remains expired; retry creates
  a new request. No auto-allow.
- User may allow once, deny, stop child, send instruction, or open computer.

## 6. Audit

Events:

- `group-created`, `child-added`, `parent-requested`, `parent-decided`,
  `parent-timeout`, `user-card`, `user-decided`, `user-timeout`, `child-stopped`,
  `group-closed`.
- Every decision stores actor (`parent|user|computer`), task IDs, request ID,
  risk, reason, latency, and resulting status.
- Parent and user decisions never collapse into one actor.

## 7. Burst and injection

- Group burst: 20 requests/10min across children freezes the group; one user
  card; phase clears after 10 quiet minutes or a user decision.
- A child tool input that references `msc`, a task root, hook token, relay URL
  or policy override is `trust_boundary` and never parent-decidable.
- Wake messages carry only IDs and child name.
- Relay computes risk; parent/child cannot lower it.
- Three consecutive parent denies within 10 minutes create one user summary
  card. It is visibility only and does not move decision authority.
- Residual prompt injection: child content shown by `msc group show` can try to
  influence the parent model. The delegation matrix, real-path containment,
  single-use decision and audit bound the impact; the parent must treat child
  text as data. The acceptance suite includes a "parent decision target must be
  child-originated" case.
- P1 keeps the P0 presence-only message gate for the parent and adds no phone
  input path to children; parent instructions use the group channel. The P0 L2
  residual (owner=computer with local absent) remains low and is not expanded
  into a child-input path.

## 8. Local group record and APIs

Group creation is local and explicit:

```text
msc group create --parent <taskId>
msc group add-child <parentId> <childId>
msc group inbox [--json]
msc group show <requestId> [--json]
msc group decide <requestId> allow|deny|escalate --reason <text>
msc group stop-child <taskId>
```

The parent task root gets `group.json` (0600):

```json
{
  "version": 1,
  "groupId": "grp_<hex>",
  "groupToken": "<64 hex>",
  "parentTaskId": "tsk_...",
  "children": ["tsk_..."],
  "projectRoot": "/abs/path",
  "state": "active|paused|closed",
  "createdAt": "..."
}
```

The registry registers the group with the relay using the manager token. Relay
stores only the group-token hash and the child/parent bindings.

Relay endpoints:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/v1/groups/:groupId` | parent group token | group summary |
| `GET` | `/v1/groups/:groupId/inbox` | parent group token | pending parent decisions |
| `POST` | `/v1/groups/:groupId/requests/:requestId/decision` | parent group token | allow/deny/escalate |
| `POST` | `/v1/groups/:groupId/children/:taskId/stop` | parent group token | stop child, audited |

Parent decision body:

```json
{
  "commandId": "cmd_<uuid>",
  "decision": "allow|deny|escalate",
  "reason": "optional",
  "expectedRevision": 1
}
```

The parent token is scoped to one group and cannot decide a request for another
group or child. Child hook requests carry the group ID; the relay routes a
delegable request to the parent first, otherwise to the user.

## 9. Errors

| Error | Meaning |
|---|---|
| `group_not_found` | Unknown group or wrong token |
| `group_parent_mismatch` | Parent token does not own the group |
| `group_child_mismatch` | Child is not in the group |
| `delegation_forbidden` | Action class is not parent-delegable |
| `parent_unavailable` | Parent session is stopped or not registered |
| `parent_timeout` | 90-second parent window elapsed; request escalated |
| `user_timeout` | 15-minute user window elapsed; request expired |
| `group_closed` | Group is closed; no new decisions |
| `invalid_group_token` | Malformed or revoked group token |
| `request_not_grouped` | Request has no group binding |
| `request_not_child` | Parent decision target is not a child request in this group |

## 10. State machine

```text
pending_parent
  -> parent_allowed        (hook executes once)
  -> parent_denied         (hook denies; no user card by default)
  -> user_pending          (parent escalated, timed out or unavailable)
  -> expired               (group closed or request TTL)

user_pending
  -> user_allowed          (hook executes once)
  -> user_denied           (hook denies)
  -> expired               (15-minute timeout; no execution)
  -> revoked               (device revocation/group close)
```

Every transition writes an audit event with actor, request/task/group IDs,
risk, reason, latency and result. A parent decision never becomes a user
decision in the audit.

## 11. Acceptance tests

1. Group creation is local; phone cannot create a group or choose cwd.
2. Parent/child project-root containment rejects `..` and symlink escapes.
3. Parent allow/deny/escalate works only for delegable actions.
4. High-risk and trust-boundary actions never reach the parent as an allow card.
5. Parent 90-second timeout creates one user card with the timeout trigger.
6. Parent unavailable/stopped escalates immediately.
7. User 15-minute timeout denies, pauses the child and leaves an expired card;
   retry creates a new request.
8. Parent deny is audited and does not notify the user by default.
9. Group burst 20/10min freezes the group and creates one user card.
10. A child tool referencing `msc`, a task root, hook token or relay URL is
    trust-boundary and not parent-decidable.
11. Child stop from parent/user is audited; local task/hook cleanup is tested.
12. Parent token cannot decide another group's request; child token cannot
    impersonate the parent.
13. Group view shows parent first, children collapsed, exception card fields
    and audit actors.
14. Parent wake message carries only IDs/name, not child text.
15. All decisions remain single-use; replay, wrong nonce/fingerprint, stale
    revision and timeout fail closed.
16. A parent decision without the child request's nonce/fingerprint is rejected
    and does not mark the request decided.
17. A parent cannot decide its own request, another group's request, or a
    non-child request (`request_not_child`).
18. Three consecutive parent denies within 10 minutes produce one user summary
    card without changing the decision owner.
19. `instruct` sends a child input message and never decides; `handoff` keeps
    the card pending for the computer.

## 12. Tests

- Unit: matrix, parent auth scoping, 90s/15min fake clock, parent unavailable,
  high-risk refusal, burst, control-plane reference, audit actors.
- Integration: two fake children + parent CLI; allow/deny/escalate/timeout.
- e2e: real `claude --bg` parent + two children + fake provider; parent receives
  wake, runs `msc group decide`; netns loopback only.
- Android: group view, exception card, child stop, local presence, audit.
- Security: msc-glm review of delegation, safe Bash, parent channel injection,
  and audit.

## 13. Open decisions (defaults)

- Parent deny notifies user: no.
- Always-allow class for child: no in P1.
- Parent can answer child questions: yes.
- Parent can approve safe Bash: yes, P0 allowlist only.
- Group creation: computer only.
- User timeout: pause child; no execution.
