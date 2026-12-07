# Explicit managed-task copy

Status: implemented for the local `msc` CLI. The source task and transcript
stay untouched; real-provider managed-task copy remains `NO_DATA`.

## Command

```sh
node packages/cli/src/managed/cli.mjs copy <taskId|name> \
  [--name <name>] [--prompt <text>]
```

The source must have a known native session ID. The command loads the source
task's profile and routing, checks that its cwd is still trusted, and requires
the installed Claude Code help to advertise `--fork-session`.

It creates a new private task root with its own hook token, hook settings and
temporary directory; the service later gives it its own relay binding. The task
carries:

```json
"copyOf": {
  "taskId": "tsk_...",
  "sessionId": "11111111-2222-4333-8444-555555555555"
}
```

`msc list` and the one-line copy result include the same `copyOf` object. The
source task root, hook token and transcript are not written by this command.

The new task starts with the source session ID plus `--fork-session`; Claude
Code is expected to create a new native session ID. The source can remain
running. `msc stop` and `msc attach` address the new task independently.

## Fail-closed cases

| Code | Meaning |
|---|---|
| `MSC_COPY_USAGE` | No source task reference |
| `MSC_TASK_NOT_FOUND` / `MSC_TASK_NAME_AMBIGUOUS` | Source cannot be selected |
| `MSC_COPY_SESSION_MISSING` | Source has no observed native session ID |
| `MSC_COPY_SESSION_INVALID` | Source session ID is not accepted as a resume value |
| `MSC_CWD_NOT_TRUSTED` | Source cwd is no longer in the profile allowlist |
| `unsupported_claude_version` | Claude Code lacks `--bg`/`--fork-session` support |
| `BACKGROUND_START_FAILED` | Claude did not start the forked background task |
| `START_PERSIST_FAILED` | The task snapshot could not be written after start; the new native task was stopped |
| `START_PERSIST_FAILED_UNSTOPPED` | The task snapshot could not be written after start and the new native task could not be stopped |

A failed start leaves a `failed` task root with `copyOf`; it does not modify the
source task or transcript. If the post-start snapshot write fails, the copy
command stops the just-started native short ID before reporting the failure. If
that stop also fails, the CLI prints `cleanup: claude stop <shortId>` and writes
a mode-0600 record to `<stateHome>/cleanup/<taskId>.json` with `stopped: false`.
The `START_PERSIST_FAILED_UNSTOPPED` code identifies the cleanup gap even if the
task root itself is unreadable.

## Boundaries

- This is an explicit copy, not a takeover and not a terminal mirror.
- The copy shares the source profile, cwd and model but has an independent
  native session and relay binding. Concurrent edits are intentionally
  independent; no merge is performed.
- No provider request is made until the source session is resumed; a prompt that
  is passed to `copy` can consume quota.
- Offline tests use a fake `claude` executable and assert the fork arguments,
  independent task root and unchanged source transcript. A real-provider copy
  has not been exercised and remains `NO_DATA`.
