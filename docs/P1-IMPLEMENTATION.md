# P1 task groups — implementation notes

Status: implemented offline. This note records what shipped for the frozen
`docs/P1-CONTRACT.md`; it does not extend or weaken that contract.

## Local group record

- `msc group create --parent <taskId>` writes `group.json` (0600) in the parent
  task root. It contains the group ID, the only copy of the group token, the
  canonical realpath project root, children, state, revision and the chosen
  hook timing.
- `msc group add-child <parentId> <childId>` checks same-relay bindings,
  realpath containment, one-group-per-child and no self-binding. It raises the
  child hook settings timeout and copies the current hook client so the child
  poll window matches the group TTL.
- The managed registry re-registers the group with the relay on each change.
  The relay stores only the SHA-256 token hash and validates managed status,
  parent root and every child cwd again.
- Group state changes are local computer actions. They reach the relay on the
  next registry scan (2 seconds): `pause`, `resume`, `close`.
- `msc group rotate <groupId>` is the local rotation primitive. The registry
  also rotates automatically when it observes a new native short ID for the
  same parent task root. Either path replaces the token and increments the
  revision; the old token then returns `group_auth_failed`.
- Starting a parent as a brand-new task root does not copy `group.json`
  automatically; recreate the group (or move the private group record) for
  that new root. The old root's group becomes parent-unavailable.
- `add-child` refuses any task that still has a native `shortId` unless the
  registry already observed it as `stopped`. `completed`/`failed` are not
  proof the background agent exited, so a running Claude may keep its old
  960-second hook settings and the 990-second group TTL cannot be guaranteed.
  Stop the child, then add it.
- When the parent session is closed or stopped, group-token APIs return
  `parent_unavailable`; the old token cannot read the inbox, decide or stop a
  child. Manager registration still accepts pause/close/rotate updates from the
  registry, so the computer can close or rotate the group after the parent
  session ends.

## Relay endpoints

| Method | Path | Auth |
|---|---|---|
| `POST` | `/v1/groups` | manager (registry sync) |
| `GET` | `/v1/groups/:groupId` | parent group token |
| `GET` | `/v1/groups/:groupId/inbox` | parent group token |
| `POST` | `/v1/groups/:groupId/requests/:requestId/decision` | parent group token |
| `POST` | `/v1/groups/:groupId/children/:taskId/stop` | parent group token |

Parent decisions carry `commandId`, `decision`, `nonce`, `actionFingerprint`,
`expectedRevision` (group revision), optional `answers` and optional `reason`.
They are deduplicated by `commandId` before revision checks. A decision is
recorded as `accepted` until the child hook consumes it; only then does the
group command become `executed`.

## Timing

| Condition | Hook/poll | Parent | User | Total |
|---|---|---|---|---|
| Default | 1200 s | 90 s | 900 s | 990 s |
| Fallback | 960 s | 90 s | 810 s | 900 s |

The default plan is chosen at `group create`. An operator whose installed
Claude rejects 1200 seconds sets `MSC_CLAUDE_HOOK_TIMEOUT_CAP_MS` to at least
`960000`; the 960-second plan is then recorded in `group.json`. A cap below
960 seconds fails group creation with `unsupported_claude_version` instead of
silently shortening the window. A running Claude session may keep its old
settings until restart.

## Delegation and cards

- Medium writes and allowlisted Bash inside the group root, plus
  AskUserQuestion, go to the parent first.
- High, trust-boundary and ambiguous child actions go directly to the phone or
  computer as a user card; the parent cannot allow them.
- A child tool input containing a command-shaped `msc` reference
  (`msc group`, `msc start`, `msc decide`, ...), a task-root path, `hook.token`,
  a relay hook URL, `groupToken` or `relaySessionId` is trust-boundary. Plain
  prose that merely mentions the word `msc` stays data; writing text is not a
  control path.
- A parent decision uses the child nonce/fingerprint; wrong bindings change
  nothing. A parent timeout or unavailable parent creates exactly one user
  card. User timeout expires the card, never allows, and the registry stops the
  child's current native turn with `reasonCode=user_timeout`.
- The user window starts at escalation. A direct user card (high risk, parent
  unavailable, burst) starts its 900-second window at creation; an early parent
  escalation gets its 900 seconds from the escalation. The total TTL still
  caps both.
- Handoff is available only for phone-visible cards; a phone handoff cannot
  take a parent-pending request. A parent decision requires the request to
  remain parent-pinned.
- An explicit parent escalate records `parentDecision=escalate`, the parent
  reason and the user deadline from the escalation; the card deadline is the
  user deadline, not the earlier 90-second parent deadline.
- Group command status is `accepted` until the child hook consumes it
  (`consumed`), and becomes `executed` only when the child emits its next
  transcript event; a denial follows the same evidence rule.
- A grouped child message is limited to 2000 characters.
- A group burst (20 requests/10 minutes) freezes new requests to computer-only.
  Existing cards keep their authority; only ten quiet minutes or a local
  computer decision clear the freeze.
- Group close revokes pending group cards; children keep running and revert to
  the P0 phone/computer path.
- Parent and child root realpaths are revalidated at registration, at every
  child hook request, before any parent/phone/computer decision and before the
  hook consumes a decision. A change revokes an active or decided request and
  the hook denies; the matching group command is marked failed. Consumed,
  expired and revoked requests keep their terminal answer and are never
  rewritten by a later root change. The relay also rejects nested groups (a
  child that is another group's parent).
- If automatic token rotation fails, the parent task is marked failed
  (`group_rotation_failed`) and the relay reports `parent_unavailable`; the old
  token is not silently kept usable. The registry retries rotation on later
  scans.
- A user-timeout stop signal is persisted with relay state, so a restart before
  the registry collects it does not lose the child stop.

## Local CLI

```text
msc group create --parent <taskId>
msc group add-child <parentId> <childId>
msc group inbox [--json] [--group <groupId>]
msc group show <requestId> [--group <groupId>]
msc group decide <requestId> allow|deny|escalate|answer [--reason <text>]
                 [--answers <json>] [--group <groupId>]
msc group stop-child <taskId> [--group <groupId>]
msc group pause|resume|close|rotate <groupId>
```

From the parent task only, the exact `msc group inbox|show|decide|stop-child`
argv is machine-allowed by the hook classifier. `create`, `add-child`, `pause`,
`resume`, `close` and `rotate` remain trust-boundary and computer-only. In a
child or unknown task every `msc` command is trust-boundary.

## Evidence boundary

- Unit and integration tests cover registration, containment, delegation,
  deadlines, burst, pause/close, dedupe, rotation, audit and persistence.
- `scripts/managed-group-e2e.mjs` runs a real `claude --bg` parent and child
  against a loopback fake provider and completes a parent-approved child tool.
- Real provider turns, real phone UI, 24-hour behavior, public/Tailscale
  exposure, deployment, tag and release remain `NO_DATA` and user-gated.
