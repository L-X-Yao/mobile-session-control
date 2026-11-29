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
- `msc group rotate <groupId>` is the local restart rotation primitive. It
  replaces the token and increments the revision; the old token then returns
  `group_auth_failed`.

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
- A parent decision uses the child nonce/fingerprint; wrong bindings change
  nothing. A parent timeout or unavailable parent creates exactly one user
  card. User timeout expires the card, never allows, and the registry stops the
  child's current native turn with `reasonCode=user_timeout`.
- A group burst (20 requests/10 minutes) freezes new requests to computer-only.
  Existing cards keep their authority; only ten quiet minutes or a local
  computer decision clear the freeze.
- Group close revokes pending group cards; children keep running and revert to
  the P0 phone/computer path.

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
