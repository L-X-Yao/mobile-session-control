# Durable loopback service

Status: **offline-validated scaffolding.** The fake-mode lifecycle is covered by
`packages/cli/test/service.test.mjs`. Real-mode startup, a real provider, a real
phone, deployment and 24-hour reliability are not validated here.

`packages/cli/src/service.mjs` keeps one relay and one session manager alive and
stops both on `SIGTERM`/`SIGINT`. It is the durable counterpart of
`demo:web`/`demo:real`; the demos remain the interactive harnesses.

## Configuration

`MSC_SERVICE_CONFIG` (or the first argument) must be an absolute path to a JSON
file with mode 0600 and the same owner as the service process. Relative paths
inside the config are rejected. Required and optional fields:

| Field | Required | Meaning |
|---|---|---|
| `mode` | yes | `fake` (repository fake host) or `real` (Phase 9 profiles) |
| `host` | no | Relay bind address, default `127.0.0.1`; non-loopback is rejected |
| `port` | no | Relay port, default `8787`; `0` picks an ephemeral port |
| `pollMs` | no | Manager poll interval, 1-1000 ms, default 250 |
| `provider` | fake only | Provider metadata: `id`, `label`, `model`, `effort`, `transport` |
| `native` | no | Real mode only. Exposes local Claude Code sessions; fields below |
| `native.sdkPath` | native yes | Absolute Agent SDK `sdk.mjs` path |
| `native.home` | native yes | Absolute real HOME, an owned directory; `/` is rejected |
| `native.claudePath` | no | Absolute `claude` executable for `agents --json`; defaults to `CLAUDE_CODE_PATH` or `claude` |
| `native.limit` | no | Distinct native sessions considered, 1-200, default 20; an ambiguous session may add one provider entry per candidate profile |
| `native.refreshMs` | no | Catalog refresh interval, 1000-300000 ms, default 30000 |
| `native.profiles` | no | Optional provider profiles, 1-8 entries; omit for the legacy inherited environment |
| `native.profiles[].id` | yes | Unique lowercase slug, 2-32 chars |
| `native.profiles[].label` | yes | Short label appended to the native provider label |
| `native.profiles[].configDir` | no | Absolute owned `CLAUDE_CONFIG_DIR` without group/other write; defaults to `<home>/.claude` |
| `native.profiles[].baseUrl` | no | Provider endpoint; https, or http only for loopback |
| `native.profiles[].keyFile` | no | Absolute mode-0600 regular file; the value is read into the child environment only |
| `native.profiles[].keyEnv` | no | Environment variable that receives `keyFile`: `ANTHROPIC_AUTH_TOKEN` (default) or `ANTHROPIC_API_KEY` |
| `native.profiles[].defaultModel` | no | Value exported as `ANTHROPIC_MODEL` for this profile |
| `native.profiles[].match` | shared dirs | Model prefixes used to route a session in a shared config directory; required when profiles share one |
| `native.profiles[].env` | no | Up to 16 allow-listed provider settings: `ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_{TELEMETRY,ERROR_REPORTING,AUTOUPDATER}` |
| `fakeHost` | no | Absolute fake-host script; defaults to the repository fake |
| `phase9Config` | real only | Absolute private Phase 9 profile file |
| `stateFile` | real yes, fake no | Absolute state snapshot; enables restart persistence and defines the writable root for real mode |
| `stateKeyFile` | no | 32-byte key file (64 hex or base64), mode 0600; encrypts the state |
| `pairingFile` | no | Absolute path for a mode-0600 `{ url, paired, pairingCode, at }` file |
| `eventLog` | real only | Absolute JSONL host-event log, created mode 0600 |
| `eventLogMaxBytes` | no | Rotate the event log at this size, 0-1000000000 (`0` disables), default 10 MiB |
| `eventLogKeep` | no | Rotated archives kept as `<file>.1..N`, 0-10 (`0` truncates), default 2 |
| `tokenTtlMs` | no | Device/session/worker token lifetime; `0` disables expiry, default `0`. The manager token does not expire. Worker tokens have no renewal path, so a non-zero TTL ends long-running hosts |
| `rateLimit` | no | Requests per token/address per window; `0` disables, default `0` |
| `rateLimitWindowMs` | no | Rate-limit window, default 1000 |
| `maxClosedSessions` | no | Retained closed sessions, 0-1000, default 100 |
| `maxEventsPerSession` | no | Events kept per session, 0-1000000 (`0` unlimited), default 5000; the newest are kept and `seq` stays monotonic |
| `persistDelayMs` | no | Debounce for event-driven snapshot writes, 0-5000 ms, default 250; `0` writes synchronously and `close()` always flushes |
| `pushPerTaskIntervalMs` | no | Minimum interval between approval pushes for one task, 0-86400000 ms, default 60000; suppressed pushes remain in the inbox |
| `pushQuietHours` | no | Local-time quiet window `{ startHour, endHour }`, both 0-23 and different; pushes are suppressed inside it, cards remain in the inbox |
| `pushEndpointTtlMs` | no | Push endpoint registration lifetime, 0-31536000000 ms, default 30 days. Expired endpoints are pruned at startup, on registration and before a push, so a device that can no longer authenticate cannot keep an endpoint forever |
| `startFromPhone` | no | Real mode only: `{ enabled, projects: [{ id, label, cwd, profileId, model? }] }`. Default `enabled:false`; cwd must be an absolute, canonical directory; profileId must exist. The phone selects a project id and sends goal text only |
| `pricing` | no | Model-to-price table for transcript token estimates: `{ "<model>": { "inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok" } }`, USD per million tokens. Omit for no cost estimate; unknown models are reported as unpriced |

The state snapshot contains session tokens and message/event content. When
`stateKeyFile` is set the snapshot is AES-256-GCM ciphertext; the service refuses
to read a plaintext snapshot with a key configured, or an encrypted snapshot
without one. Create the key before the first start:

```sh
umask 077
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /absolute/private/state.key
chmod 600 /absolute/private/state.key
```

## Start a task from the phone

`startFromPhone` is off unless the operator sets `enabled: true`. The phone can
list only the configured labels and start one task by `projectId` plus goal
text; it cannot send a cwd, permission mode or CLI arguments. The service
revalidates the canonical directory immediately before spawning and fails
closed if the path changed. The managed task always uses
`--permission-mode manual`; the profile and model come from the project entry.
Starts and rejections are written to the host event log when `eventLog` is
configured.

```json
"startFromPhone": {
  "enabled": false,
  "projects": [{
    "id": "proj_main",
    "label": "Main project",
    "cwd": "/absolute/canonical/project",
    "profileId": "deepseek",
    "model": "deepseek-flash[1m]"
  }]
}
```

A task started this way is a normal managed task root; the registry binds it to
a relay session on the next scan. The service writes
`$XDG_STATE_HOME/msc/service-profiles.json` (mode 0600) so the computer-side
`msc stop`/`attach` path can load the same profiles. The Claude start is
asynchronous, so the relay keeps serving approvals and Stop while it runs. If
the task snapshot cannot be written after Claude started, the service stops the
new background session and records `START_PERSIST_FAILED` in the audit. Real
Claude, providers and the phone remain `NO_DATA` until separately validated.

## Token estimates and history

Managed sessions emit one `assistant-usage` event per Claude Code transcript
assistant entry and aggregate input, output, cache-read and cache-write tokens
per session and model. The relay never reads provider balances or quotas; those
remain `NO_DATA`. When `pricing`
is configured, `GET /v1/usage` and each session's `usage` include an estimated
cost in USD. Models without a price entry are listed in `unpricedModels` and
leave the estimate `null` rather than guessing.

`GET /v1/history` lists retained sessions (newest first) and supports a bounded
case-insensitive search over user messages, assistant output, approvals,
decisions and turn results. Search scans every retained session;
`limit`/`offset` page the results and `nextOffset` is returned when more remain.
`GET /v1/history/:sessionId` returns the last 200 messages and relevant events
read-only. History is limited to sessions retained
in memory: `maxClosedSessions` controls how many closed sessions survive. The
phone's History screen uses these endpoints; it never exposes worker or client
tokens.

## Task routing

`msc start` accepts optional per-task routing without changing the profile
endpoint or key:

```sh
node packages/cli/src/managed/cli.mjs start \
  --profiles /absolute/private/profiles.json --profile deepseek \
  --alias deepseek-flash --subagent-model deepseek-flash --context-suffix '[1m]'
```

`--alias` is the task-level model alias/ID; it is mutually exclusive with
`--model`. `--subagent-model` sets `CLAUDE_CODE_SUBAGENT_MODEL` only for this
task. `--context-suffix` appends one bracket suffix such as `[1m]`; an existing
different suffix is rejected rather than rewritten. Model IDs and suffixes are
validated before Claude is started; the routing record is stored with the task
root for audit. Omitted options preserve the profile default.

## Audit export

The computer-side CLI can export managed task, group and host-event audit data
without contacting the relay or reading provider keys:

```sh
node packages/cli/src/managed/cli.mjs audit export --format json
node packages/cli/src/managed/cli.mjs audit export --format md
```

The default destination is
`$XDG_STATE_HOME/msc/exports/audit-<timestamp>.json|md`, mode 0600. `--out`
must stay inside the MSC state directory; a symlink target is rejected.
`--events` may point at the configured host event log, which must be an
owner-only regular file. The export omits hook/group/client tokens, redacts
credential-shaped values and replaces the operator home with `~`. Malformed
event-log lines are skipped and counted in `stats.skippedEventLines`.

## Fake mode

Use fake mode for installation and restart checks. It never calls a provider.

```json
{
  "mode": "fake",
  "host": "127.0.0.1",
  "port": 0,
  "pollMs": 50,
  "provider": {
    "id": "fake",
    "label": "Fake (service)",
    "model": "m1-demo",
    "effort": "low",
    "transport": "anthropic-compatible-sse"
  },
  "stateFile": "/absolute/private/state.json",
  "pairingFile": "/absolute/private/pairing.json"
}
```

Run it in the foreground:

```sh
MSC_SERVICE_CONFIG=/absolute/private/service.json node packages/cli/src/service.mjs
```

Open the `url` in `pairingFile` on the phone and pair once. Keep the pairing
file: it is the operator's recovery channel for device revocation and no longer
contains a usable code after pairing. The pairing code is single-use and stays
consumed across restarts; after consumption a rewritten pairing file has
`paired: true` and `pairingCode: null`. The service logs the URL and the
pairing-file path, never the pairing code or a token. See `docs/REVOCATION.md`.

## Real mode

Real mode loads the same private Phase 9 profile file used by `demo:real`. A
provider request happens only after a phone message; starting the service does
not consume quota by itself. `stateFile` is required in real mode: it defines
the writable root that must contain the Phase 9 `baseDir` and `eventLog`.

```json
{
  "mode": "real",
  "host": "127.0.0.1",
  "port": 8787,
  "pollMs": 250,
  "phase9Config": "/absolute/private/phase9-config.json",
  "stateFile": "/absolute/private/state.json",
  "stateKeyFile": "/absolute/private/state.key",
  "pairingFile": "/absolute/private/pairing.json",
  "eventLog": "/absolute/private/events.jsonl",
  "tokenTtlMs": 86400000,
  "rateLimit": 120,
  "rateLimitWindowMs": 1000
}
```

The Phase 9 profile file owns wrapper and key-file paths; key values stay outside
the repository and the service process. Host runs use a fresh sanitized `HOME`,
`CLAUDE_CONFIG_DIR` and temporary directory, as in `demo:real`.

## Native sessions in real mode

An optional `native` object adds the user's existing Claude Code sessions to
the same provider list and phone client. It does not replace Phase 9 providers;
new sessions still come from them.

```json
{
  "mode": "real",
  "port": 8787,
  "phase9Config": "/absolute/private/phase9-config.json",
  "stateFile": "/absolute/private/state.json",
  "native": {
    "sdkPath": "/absolute/path/@anthropic-ai/claude-agent-sdk/sdk.mjs",
    "claudePath": "/home/<user>/.local/bin/claude",
    "home": "/home/<user>",
    "limit": 20,
    "refreshMs": 30000
  }
}
```

Native providers are labelled `接管 · <title> · <project>`, with ` · <profile>`
appended when profiles are configured. IDs are stable hashes of the session ID
(and the profile ID when profiled), not list positions, so a refresh cannot
rebind an open phone session to a different conversation. The catalog refreshes in the
background; a newly created terminal session appears without a service restart.
An active session is always forked; a stopped session is resumed in place. A
mode-0600 `native-registry.json` beside the state file maps IDs to session IDs
so an open relay session still resolves after a service restart, even when the
native session is outside the recent list. It grows as sessions are seen; it is
small, but deleting it resets old ID resolution. Keep the state directory
private. Worker message and command cursors are stored in the same state
snapshot, so a restarted worker resumes after the last acknowledged item
instead of replaying earlier user messages. The forked native session ID is
also stored, write-once, so a restart resumes that fork instead of forking the
active source again. Native Stop retires the SDK host process group after a
cancelled turn; the manager restarts the worker and resumes the same session,
so a Bash tool child cannot outlive Stop.

If `claude agents --json` fails at startup, the service refuses to start: it
cannot prove which sessions are live. A later refresh failure keeps the last
catalog and stops accepting new native hosts after three refresh intervals.
Without `native.profiles`, native workers inherit only `ANTHROPIC_*` and proxy
variables from the service environment, plus the explicit SDK/Claude paths. One
service then has one provider environment; put credentials in a mode-0600
`EnvironmentFile=` referenced by the unit.

With `native.profiles`, each worker gets proxy variables from the service
environment plus that profile's `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL` and the
one key variable selected by `keyEnv` (`ANTHROPIC_AUTH_TOKEN` by default, or
`ANTHROPIC_API_KEY`; read from `keyFile`). The relay's `ANTHROPIC_*` values
are not inherited, so a profile cannot silently reuse the wrong endpoint. A
profile `configDir` that is shared by more than one profile must declare
`match` prefixes. The service reads the last assistant model from the session
transcript and assigns the longest matching prefix; a session with no unique
match is exposed once per candidate profile, and the phone's provider picker is
the choice. Sessions in an exclusive `configDir` use that profile directly.
Key values are never logged and the config only stores the key path.

Native workers load only `settingSources: ['user']` and set
`strictMcpConfig: true`. Project settings, skills, hooks and MCP are not
loaded, and project `CLAUDE.md` is not loaded either. A repository therefore
cannot run a project hook, helper, skill or MCP server outside the phone
approval gate. User-level settings and hooks remain available because they are
the operator's own trusted configuration. `strictMcpConfig: true` uses only
MCP servers passed in code (none here) and ignores project `.mcp.json`, user
settings, plugin-provided MCP servers and claude.ai connectors;
`~/.claude.json` is still read for non-MCP global config. Enabling MCP in
native sessions would therefore need a separate reviewed opt-in.

The worker `HOME` is a fresh temporary directory shared by the workers of one
service. Project trust state is therefore not inherited from the terminal's
`~/.claude.json`; project `permissions.allow`/`additionalDirectories` may not
apply, while hooks from settings files can still run. This differs from a
normal terminal session and is not yet exercised on a real provider turn.
Loading only user settings is a deliberate reduction from a normal terminal
session: project `CLAUDE.md`, project skills, project permissions and project
hooks do not apply. The conversation transcript and cwd are still the real
ones. A future reviewed opt-in could re-enable selected project sources.

The service process reads the real `~/.claude`; the worker writes resumed
transcripts there. Native workers run with a private temporary `HOME` and
`CLAUDE_CONFIG_DIR=%h/.claude`. The observed `.claude.json` is written inside
that config dir, not the HOME root; the temporary HOME isolates other HOME
writes. Under the systemd template, keep `ProtectHome=read-only` and add the state
directory, `%h/.claude`, and the exact cwd of each native session that needs
file edits:

```ini
ReadWritePaths=@STATE_DIR@ %h/.claude @PROJECT_ROOT@
```

Repeat `@PROJECT_ROOT@` for each root. Do not use the whole project tree or a
user home: list only session cwds from the native catalog. A cwd outside the
list still chats; its file edits fail closed. WSL drvfs roots need a real
namespace test first. The exact write set is still to be measured in a real
sandbox before enabling native mode in production.

`ProtectSystem=strict` makes paths outside `ReadWritePaths` read-only. Native
tools that edit project files fail unless their roots are listed; a separate
native unit with a less strict policy is the alternative. Offline code does
not resolve or prove the unit policy.

Every `native.profiles[].configDir` is a session store and must also be
writable. Add any directory outside `%h/.claude` to `ReadWritePaths`; otherwise
the worker loads the transcript but cannot persist a turn. Key files need read
access only and do not belong in `ReadWritePaths`.

Rollback: stop the service, remove the `native` block from `service.json`, and
remove the native-only `ReadWritePaths` entries (`%h/.claude` and the project
roots) from the unit. Restart and confirm the Phase 9 providers still load.
Native transcripts and the `native-registry.json` file are untouched; remove the
registry only if you also intend to discard native provider ID resolution.

## systemd user unit

`deploy/msc-relay.service.example` is a template, not an installed unit. It binds
the loopback relay only; a private-network proxy such as `tailscale serve`
remains the external entry point. Replace `@NODE@`, `@REPO@`, `@CONFIG@` and
`@STATE_DIR@`, then install and start it under your own review:

```sh
systemctl --user daemon-reload
systemctl --user enable --now msc-relay.service
journalctl --user -u msc-relay.service -f
```

The unit uses `UMask=0077`, `NoNewPrivileges`, `PrivateTmp`,
`ProtectSystem=strict`, `ProtectHome=read-only` and a single writable
`ReadWritePaths` state directory (`@STATE_DIR@`). Every mutable path must live
inside that directory: `stateFile`, `stateKeyFile` (read-only key, but keep it
there), `pairingFile`, `eventLog`, and the Phase 9 profile `baseDir`. For real
mode set the Phase 9 `baseDir` to a subdirectory such as `@STATE_DIR@/runs`;
when `stateFile` is configured the service rejects a `baseDir`, `eventLog` or
`pairingFile` outside the state directory with `SERVICE_BASE_DIR_OUTSIDE_STATE` /
`SERVICE_EVENT_LOG_OUTSIDE_STATE` / `SERVICE_PAIRING_FILE_OUTSIDE_STATE`.

Phase 9 also rejects a real-host `baseDir` under `$HOME/.local`, `$HOME/.config`,
`$HOME/.cache`, `$HOME/.ssh` or `$HOME/.claude` (`BASE_DIR_SENSITIVE`). That rule
does not apply to the repository's own `.local` directory, which is not
`$HOME/.local`. A real-mode root still cannot be the repository `.local` when
`stateFile` points elsewhere: `SERVICE_BASE_DIR_OUTSIDE_STATE` requires `baseDir`
under `dirname(stateFile)`, and the systemd `ReadWritePaths` root is what the
service can actually write. Use a separate writable root such as
`$HOME/msc-service` and list every writable root in `ReadWritePaths`
(space-separated) if the unit also keeps fake state under `.local/service`.
Fake-mode host homes live under the unit's private `/tmp` and do not need a
writable repository path. The repository and config stay read-only to the
service.

## Metrics and failure alert

`GET /v1/metrics` returns Prometheus text on loopback without a token:
uptime, open/closed session counts, retained events, active tokens and state
write failures. It exposes counts only, never tokens or message content. Scrape
it from the host or a private-network monitor; do not expose it publicly.

The unit template sets `OnFailure=msc-relay-alert.service` and a start-limit
window. Install `deploy/msc-relay-alert.service.example` beside the relay unit;
it writes a journald alert when the relay reaches the failed state after its
restart attempts. Route that journal entry to your own alert channel:

```sh
cp deploy/msc-relay-alert.service.example ~/.config/systemd/user/msc-relay-alert.service
systemctl --user daemon-reload
```

## Revocation

The web client can revoke its own device after all sessions are closed. For a
lost phone, stop the service and run:

```sh
npm run revoke:device -- \
  --state-file /home/<user>/msc-service/state.json \
  --state-key-file /home/<user>/msc-service/state.key
```

Then restart and pair the replacement phone with the new code in the pairing
file. Revocation clears retained sessions. See `docs/REVOCATION.md`.

## Startup errors

Configuration failures exit non-zero before the relay listens. The message is
one of:

| Error | Meaning |
|---|---|
| `SERVICE_CONFIG_PATH_REQUIRED` | Neither `MSC_SERVICE_CONFIG` nor an argument was supplied |
| `SERVICE_CONFIG_MISSING` / `_NOT_FILE` | Config path absent or not a regular file |
| `SERVICE_CONFIG_NOT_PRIVATE` / `_NOT_OWNED` | Config mode is not 0600 or the owner differs |
| `SERVICE_CONFIG_INVALID` | Config is not a JSON object |
| `SERVICE_MODE_INVALID` | `mode` is not `fake` or `real` |
| `SERVICE_<FIELD>_INVALID` | Port, host, poll, TTL, rate-limit, closed-session cap or a path field is invalid or relative |
| `SERVICE_PROVIDER_INVALID` | Fake-mode provider metadata is missing or malformed |
| `SERVICE_PRICING_INVALID` | `pricing` is not a model-to-price object with non-negative finite numbers |
| `SERVICE_START_REQUIRES_REAL` / `_NATIVE` | `startFromPhone` was supplied in fake mode or without native `claudePath` |
| `SERVICE_START_INVALID` / `_ENABLED_INVALID` / `_PROJECTS_INVALID` | `startFromPhone` shape is malformed |
| `SERVICE_START_PROJECTS_EMPTY` | `enabled:true` with no whitelisted projects |
| `SERVICE_START_PROJECT_INVALID` | Project id/label is malformed or duplicated |
| `SERVICE_START_CWD_INVALID` | Project cwd is relative, missing, not a directory or is the filesystem root |
| `SERVICE_START_PROFILE_INVALID` / `_MODEL_INVALID` | Project profile does not exist or has no usable model |
| `SERVICE_FAKE_HOST_MISSING` | Fake host script does not exist |
| `SERVICE_PHASE9_CONFIG_INVALID` | Real mode has no absolute `phase9Config` path |
| `SERVICE_REAL_STATE_REQUIRED` | Real mode has no `stateFile`; there is no writable root to validate |
| `SERVICE_NATIVE_REQUIRES_REAL` | A `native` object was supplied in fake mode |
| `SERVICE_NATIVE_SDK_PATH_INVALID` / `_CLAUDE_PATH_INVALID` | Native path is missing, relative or not a string |
| `SERVICE_NATIVE_SDK_MISSING` | Native `sdkPath` is absent or not a file |
| `SERVICE_NATIVE_SDK_INVALID` / `_LOAD_FAILED` | Loaded SDK has no `listSessions()` or failed to import |
| `SERVICE_NATIVE_CONFIG_DIR_INVALID` | `~/.claude` cannot be created as a directory |
| `SERVICE_NATIVE_HOME_INVALID` / `_OWNER` / `_MISMATCH` | Native home is not an owned directory, is `/`, or differs from the process HOME |
| `SERVICE_NATIVE_CLAUDE_MISSING` | Native `claudePath` is absent or not executable |
| `SERVICE_NATIVE_ACTIVE_LIST_FAILED` | `claude agents --json` failed at startup |
| `SERVICE_NATIVE_SESSIONS_INVALID` | `listSessions()` returned a non-array |
| `SERVICE_NATIVE_LIST_FAILED` | The per-profile listing child failed or returned invalid JSON |
| `SERVICE_NATIVE_PROFILES_INVALID` | `native.profiles` is not a 1-8 entry array, or `home` is invalid |
| `SERVICE_NATIVE_PROFILE_INVALID` | A profile has an unknown field, bad id/label/baseUrl/model, or duplicate id |
| `SERVICE_NATIVE_PROFILE_CONFIG_DIR_INVALID` | A profile `configDir` is not an absolute owned directory without group/other write |
| `SERVICE_NATIVE_PROFILE_KEY_INVALID` | A profile `keyFile` is not an absolute owned mode-0600 regular file of 1-4096 bytes |
| `SERVICE_NATIVE_PROFILE_MATCH_REQUIRED` | Two profiles share a `configDir` and one has no `match` prefix |
| `SERVICE_NATIVE_PROFILE_ENV_INVALID` | A profile `env` has an unknown/credential name, too many entries, or an empty/oversized/whitespace value |
| `SERVICE_PROVIDER_COLLISION` | A native provider ID collided with a Phase 9 provider |
| `SERVICE_NATIVE_LIMIT_INVALID` / `_REFRESH_MS_INVALID` | Native numeric option out of range |
| `SERVICE_EVENT_LOG_NOT_PRIVATE` | Existing event log is not an owner-only regular file |
| `SERVICE_BASE_DIR_OUTSIDE_STATE` | Phase 9 `baseDir` is outside the state directory |
| `SERVICE_EVENT_LOG_OUTSIDE_STATE` | `eventLog` is outside the state directory |
| `SERVICE_PAIRING_FILE_OUTSIDE_STATE` | `pairingFile` is outside the state directory |
| `STATE_KEY_WITHOUT_STATE` | `stateKeyFile` is set without `stateFile` |
| `MANAGER_<status>` | Manager did not stop cleanly during shutdown |

Relay state errors (`STATE_FILE_*`, `STATE_KEY_*`) and Phase 9 profile errors
pass through unchanged.

## Verification

```sh
node --test packages/cli/test/service.test.mjs
node --test packages/cli/test/native-service.test.mjs
```

The first test starts the service in fake mode on an ephemeral loopback port,
pairs, runs one fake turn, closes the session, sends `SIGTERM`, restarts against
the same state and replays the closed history. It also checks configuration
rejections.

The native test starts a real-mode service with a fake Agent SDK and a fake
`claude agents` command, exposes one native session, creates a relay session,
forks it through the native child and completes a fake turn. It also checks
stable IDs, active markers, missing cwd handling and native configuration
rejections. No real provider, phone, ADB, Tailscale or deployment is used.

## Network proxy coexistence

The relay itself binds loopback only. Tailscale adds a TUN adapter; a proxy or
VPN client that also owns a TUN may refuse to start while Tailscale is active.
Keep one TUN owner at a time, or switch the proxy client to its system-proxy
mode so it no longer claims the system route. This conflict affects the external
entry path only; `127.0.0.1:8787` keeps running either way.

### WSL2 with Windows Tailscale

Windows Tailscale `serve` proxies to Windows loopback. A relay in WSL that binds
`127.0.0.1` is not reachable from Windows loopback on some setups. Bridge it:

- Run a TCP forwarder in WSL on a fixed port (for example `8791`) to
  `127.0.0.1:8787`.
- Add a Windows `netsh interface portproxy` from `127.0.0.1:8787` to
  `<WSL-IP>:8791`.
- Refresh the portproxy after a WSL restart; the WSL address changes. A logon
  scheduled task can re-read `wsl.exe hostname -I` and update the rule.
- Enable systemd user lingering (`loginctl enable-linger <user>`) so the relay
  and bridge start at WSL boot, and add a `/etc/wsl.conf` `[boot] command=`
  hook that triggers the Windows task after each WSL start.

Keep both listeners private. Do not expose `8791` beyond the Windows host.

## Boundaries and residuals

- Loopback only. The relay rejects non-loopback binds; remote access is a
  separate private-network proxy decision.
- One process and one state file. This is not a multi-writer database, and the
  state file is rewritten in full on each change.
- `eventLog` rotates by size (`eventLogMaxBytes`, default 10 MiB;
  `eventLogKeep`, default 2). It can contain assistant text and permission
  summaries; keep the directory private. See `docs/BACKUP.md` for backup and
  restore.
- A consumed pairing code has no recovery path; remove the state file to
  re-pair, which discards sessions.
- Token rotation is single-use. Tabs sharing one stored token serialize renewal
  with the Web Locks API where available, adopt a sibling's rotated token from
  shared storage, compare token age by a monotonic epoch, and retry one `401`
  after a short grace for that replacement; a failed rotation does not advance
  the shared renewal timestamp. Web Locks serializes rotation only, so ordinary
  requests rely on the same grace. Browsers without Web Locks can still race,
  as documented in `docs/M1-PROTOCOL.md`.
- No real-provider HTTP counts, provider-side attestation, phone GO or 24-hour
  reliability claim is supported by this service test.
