# P1 fleet and input — implementation notes

Status: partial, offline only. This file tracks the E1–E7 batch in the
execution plan; it does not change the frozen P1 task-group contract.

## Implemented

### E2 voice input (Android)

- The chat composer uses `SpeechRecognizer.createOnDeviceSpeechRecognizer()`
  (API 31+) with a `RecognitionListener`; there is no implicit recognition
  activity and no cloud recognizer path. The recognizer is destroyed when the
  chat screen leaves composition.
- The button is enabled only when the factory succeeds. Otherwise it shows
  `无离线语音` and is disabled.
- `ERROR_LANGUAGE_NOT_SUPPORTED`/`ERROR_LANGUAGE_UNAVAILABLE` disable the
  button and show `无离线语音（模型不可用）`; other errors show a visible
  failure line. No model download is triggered automatically.
- `RECORD_AUDIO` is requested at first use. Recognition text is appended to the
  current draft; the user still presses Send.
- Offline build verified; a real device/recognizer remains `NO_DATA`.

### E1 multi-server

- The Android app stores a list of servers in encrypted preferences: random
  server id, machine label, base URL and that server's device token. The legacy
  single-server keys migrate into one labeled server; session tokens are
  rewritten as `<serverId>:<sessionId>`.
- The sessions screen switches servers from the top bar and adds another server
  through the same pairing screen. A session keeps the server it was opened
  from: poll, send, decide, answer, stop and close use that origin's URL and
  token, not the currently selected list server. Token renewal writes only the
  matching server slot.
- One push endpoint registers with every configured server using each server's
  device token; removing a server clears its token slots.
- `npm run multi:server:e2e` starts two loopback fake relays and verifies
  session lists, pairing and client tokens do not cross origins. A real phone
  driving two real servers remains `NO_DATA`.

### E3 transcript token aggregation

- The relay accepts a dedicated `assistant-usage` event and optional `usage` on
  `assistant-message`/`turn-end`: `inputTokens`, `outputTokens`,
  `cacheReadInputTokens`, `cacheCreationInputTokens`, each a non-negative
  integer up to 1e12. Duplicate `eventId` values are not double counted.
- Managed sessions read `message.usage` from every Claude Code transcript
  assistant entry and emit one `assistant-usage` event per API call, carrying
  that entry's model. Tool-only entries and subagent models are therefore not
  merged or misattributed. Per-session and per-model totals survive restart;
  aggregates clamp at `Number.MAX_SAFE_INTEGER` so a long-lived snapshot still
  hydrates.
- `pricing` in `service.json` is a model-to-USD-per-million-token table.
  `GET /v1/usage` and each session's `usage` expose totals and an estimated
  cost. Unknown models are listed in `unpricedModels` and leave the estimate
  `null`; provider balances and quotas remain `NO_DATA`.

### E4 start a task from the phone

- `startFromPhone` in `service.json` is default-off. Each project entry carries
  an operator id, label, canonical cwd, profile and model; the phone receives
  labels only.
- `GET /v1/start/projects` and `POST /v1/start` require the pair token. The start
  body accepts only `projectId` and goal text; cwd, permission mode and CLI
  arguments are rejected. Goal text is bounded to 2000 characters, rejects
  option-like `-` prefixes and control characters.
- The service revalidates the canonical directory at start time, creates a
  normal managed task root, and starts Claude asynchronously with the fixed
  `--permission-mode manual` path, so the relay event loop keeps serving
  approvals and Stop. Starts and rejections are audited to the host event log.
- A post-spawn snapshot write failure stops the new native session and audits
  `START_PERSIST_FAILED`; the service also writes a mode-0600
  `service-profiles.json` so the computer CLI stop/attach path can load the same
  profiles for phone-started tasks.
- Android adds a “发起” screen with the whitelisted project picker, goal field
  and disabled state when the server has not enabled the feature. A real phone
  start against real Claude remains `NO_DATA`.

### E5 history and search

- `GET /v1/history` lists retained sessions by the newest of state-change and
  event time, with bounded case-insensitive search over user messages,
  assistant output, approvals, decisions and turn results. Search scans every
  retained session; `offset`/`nextOffset` page a capped result window.
  `GET /v1/history/:sessionId` returns at most 200 recent messages and relevant
  events read-only.
- Both endpoints require the device pair token or manager token and never
  include worker/client tokens or native session IDs. History covers sessions
  retained in memory; `maxClosedSessions` bounds closed retention.
- The Android app adds a History screen with search and a read-only detail
  view; each item shows token totals and an estimated cost when configured.

### E6 PWA fallback

- The web client shows an inbox section above the session list, fed by
  `GET /v1/inbox`: pending approvals/questions, completion/failure events and
  group summaries, with risk, child name and trigger labels.
- Opening an inbox card for a managed session mints a client token with the
  device token when the browser has none. Managed commands and messages use
  the versioned envelope (`commandId`, `type`, `relaySessionId`, `payload`,
  `expectedRevision`); standard sessions keep their flat body.
- Approval and question cards remain actionable in the chat; after a decision
  the inbox refreshes. The DOM harness covers inbox rendering, group labels,
  managed token minting and envelope commands; a real phone PWA remains
  `NO_DATA`.

### E7 notification budget (relay/service)

| Config | Behavior |
|---|---|
| `pushPerTaskIntervalMs` | Minimum interval between approval pushes for one task, default 60000; other tasks are unaffected |
| `pushQuietHours` | Local-time `{startHour,endHour}` window; pushes are suppressed inside it |

Suppressed pushes do not lose cards: the inbox card is still created and visible
on the next refresh. Quiet hours use the service process local timezone.
Deduplication is the existing one-push-per-request path; a group escalation is
one new card/push.

Backup automation stays with the existing operator timer/`backup:state` script;
no new timer template is added in this batch.

## Remaining

E1–E7 are implemented offline. Real provider, real phone, ADB, Tailscale,
deployment, 24-hour behavior and release remain `NO_DATA` and user-gated.
