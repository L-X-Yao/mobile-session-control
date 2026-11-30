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

### E3 transcript token aggregation

- The relay accepts optional `usage` on `assistant-message` and `turn-end`
  events: `inputTokens`, `outputTokens`, `cacheReadInputTokens`,
  `cacheCreationInputTokens`, each a non-negative safe integer. Duplicate
  `eventId` values are not double counted.
- Managed sessions read `message.usage` from each Claude Code transcript
  assistant entry; usage from tool-only entries is merged into the next posted
  event or the turn-end. Per-session and per-model totals survive restart.
- `pricing` in `service.json` is a model-to-USD-per-million-token table.
  `GET /v1/usage` and each session's `usage` expose totals and an estimated
  cost. Unknown models are listed in `unpricedModels` and leave the estimate
  `null`; provider balances and quotas remain `NO_DATA`.

### E5 history and search

- `GET /v1/history` lists retained sessions newest first with bounded,
  case-insensitive search over user messages, assistant output, approvals,
  decisions and turn results. `GET /v1/history/:sessionId` returns at most 200
  recent messages and relevant events read-only.
- Both endpoints require the device pair token or manager token and never
  include worker/client tokens or native session IDs. History covers sessions
  retained in memory; `maxClosedSessions` bounds closed retention.
- The Android app adds a History screen with search and a read-only detail
  view; each item shows token totals and an estimated cost when configured.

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

## Not started

- E1 multi-server switching and per-machine grouping.
- E4 start a task from the phone (whitelist-only projects, fixed manual mode,
  default off).
- E6 PWA inbox/approval fallback.

Real provider, real phone, ADB, Tailscale, deployment, 24-hour behavior and
release remain `NO_DATA` and user-gated.
