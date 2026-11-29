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
- E3 transcript token aggregation and configurable price table; provider
  balance/quota remains `NO_DATA`.
- E4 start a task from the phone (whitelist-only projects, fixed manual mode,
  default off).
- E5 history/archive/search UI.
- E6 PWA inbox/approval fallback.
- E7 backup timer template (operator timer remains external).

Real provider, real phone, ADB, Tailscale, deployment, 24-hour behavior and
release remain `NO_DATA` and user-gated.
