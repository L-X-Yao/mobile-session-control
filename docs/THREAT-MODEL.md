# Threat model (personal-use scaffold)

Status: design/security notes, not a production audit or a guarantee.

## Assets

| Asset | Location |
|---|---|
| Provider credentials | Wrapper key files outside the repo; never in argv, logs or profiles |
| Pair/device token | Browser localStorage |
| Client/worker tokens | Relay memory; client token also in browser localStorage; worker token daemon-only |
| Manager token | Relay/session-manager process memory; never sent to Web |
| Session content and permission detail | Relay memory and browser UI; detail is rendered as text |
| Run directories | Private `baseDir` under `.local/` or a private state directory; removed after cleanup |

## Trust boundaries

1. **Loopback**: relay binds `127.0.0.1`; public bind, Tailscale and deployment are
   separate approvals, not defaults.
2. **Browser**: no external CDN or framework; all session/detail content uses
   `textContent`. Tokens live in localStorage; URL fragments carry only an initial
   one-time pairing code.
3. **Relay roles**: a pair token can create/list sessions but receives no worker
   token; a manager token can list worker tokens and is daemon-only; a worker
   token cannot create sessions or post user messages; a client token cannot read
   the worker inbox or post assistant events.
4. **PWA**: the service worker caches only an explicit static-shell whitelist;
   `/v1/` and non-GET requests bypass the cache.
5. **Real profiles**: wrapper/key-file paths stay in a private config; the Web
   provider catalog exposes only id/label/model/effort/transport/enabled.

## Managed-task trust surface

The managed path adds a local background session, a task-scoped hook, a phone
client token, local presence and a transcript bridge. It does not add a public
listener or a cloud dependency.

| Asset | Location |
|---|---|
| Hook token | Task root `hook.token`, 0600; relay stores only its hash |
| Task root and settings | `$XDG_STATE_HOME/msc/tasks/<taskId>/`, 0700; hook snapshot included |
| Managed client token | Minted per session, bound to the paired device and session TTL |
| Presence heartbeat | Task root `presence.json`, refreshed by the local attach path |
| Transcript-derived events | Relay session events; stable event IDs, bounded reads |

| Threat | Control |
|---|---|
| Hook token theft or replay | Hash-only storage, per-task token, single-use nonce/fingerprint decisions, TTL, expiry/revocation denied |
| Risk under-classification | Deny-by-default Bash allow-list; task-scoped paths; compound, expansion, glob, unknown or unparseable Bash is high/computer-only; model cannot lower risk |
| Fake or stale phone button | `allowedActions` computed at issue time; pinned owner; single-use decisions; decided/consumed lifecycle; burst freeze bounds repeated cards |
| Phone input races the local writer | Presence heartbeat gates phone messages; Stop remains available; handoff increments control revision |
| Device loss | Revocation clears pending decisions and client tokens for active and closed sessions, keeps the local task and hook, and requires re-pairing |
| Managed config leaks into the real CLI | Dedicated per-profile `CLAUDE_CONFIG_DIR`; exact trust allowlist; no real-HOME fallback; task-scoped settings only |
| Native daemon drift or death | Version/capability gate; `agents --json` identity match; missing task becomes `stopped` (`native_missing`) without auto-resume |
| Hook code changes under a running task | The hook client is snapshotted into the task root at creation |
| Input drives the attach TUI | C0/C1/ESC controls are stripped from phone messages and answers |
| Approval burst or prompt injection | 10 requests/10 min burst freeze to computer-only; control-plane references in child tools are trust-boundary; no timeout auto-allow |

## Threats and controls

| Threat | Control |
|---|---|
| Wrong role token used on an endpoint | Per-session client/worker checks; 401/403; pair/manager collision rejected |
| Duplicate or stale permission decision | Each request is single-use; session-wide unique IDs; 409 on stale/reused decisions |
| Oversized/malformed child output | 256 KiB JSONL cap, invalid-event rejection, assistant/detail bounds |
| Unshowable tool approval | Unknown/MCP and missing-detail tools are denied without a card; read-only name-only tools are explicitly listed |
| Secret leakage in approval detail | Allowlisted fields, control-character neutralization, common secret redaction, size/truncation flags |
| Shell/redirect abuse | No shell launcher, redirects refused, loopback-only relay/provider checks in the M1 path |
| Orphan process after Stop/close | Process-group kill, `/proc` scan, cleanup-failed retention and retry, late-start retirement |
| Stale Web state after close | Late poll ignored; failed close restores the session; old approval buttons disabled |
| Event retry duplication | Host-worker `eventId` idempotency; Web consumes ordered sequences |
| Offline cache leaking API/token data | `/v1/` bypass and shell-path whitelist in the service worker |
| XSS / framing | Restrictive static CSP, `nosniff`, no-referrer, no external scripts, `textContent` rendering |

## Residual risks

- No rate limiting, token expiry, persistence or account model; relay restart loses
  state.
- A same-UID local process can read its own process environment and loopback
  traffic within the OS boundary; cgroup/PID namespace isolation is not present.
- PID reuse, detached descendants and unreadable `/proc` entries remain
  fail-closed cleanup risks.
- Managed background sessions run with the user's OS permissions, not a
  per-task systemd sandbox; the hook classifier and manual permission mode are
  the approval gate.
- The Bash allow-list is conservative, not a proof: an allowlisted test command
  can still execute project code with side effects.
- The P1 parent/child delegation channel is not implemented; no parent can
  approve a child yet.
- Real phone, real provider, public/Tailscale exposure and 24-hour reliability
  remain `NO_DATA` unless separately authorized and observed.
