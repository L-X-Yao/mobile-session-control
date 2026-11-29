// Managed-task PreToolUse hook client. The hook blocks until the relay returns
// an allow/deny decision; any failure exits 2 so Claude Code fails closed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 900_000;
const POLL_MS = 500;

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

function readTask(taskRoot) {
    const taskFile = path.join(taskRoot, 'task.json');
    const tokenFile = path.join(taskRoot, 'hook.token');
    let task;
    try {
        task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    } catch {
        fail('MSC_HOOK_TASK_INVALID');
    }
    if (!task || typeof task !== 'object' || !task.relay
        || typeof task.relay.url !== 'string' || typeof task.relay.sessionId !== 'string') {
        fail('MSC_HOOK_RELAY_NOT_CONFIGURED');
    }
    let hookToken;
    try {
        hookToken = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
        fail('MSC_HOOK_TOKEN_MISSING');
    }
    if (!/^[a-f0-9]{64}$/.test(hookToken)) fail('MSC_HOOK_TOKEN_INVALID');
    return { task, hookToken };
}

function parseInput(text) {
    let input;
    try {
        input = JSON.parse(text);
    } catch {
        fail('MSC_HOOK_INPUT_INVALID');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        fail('MSC_HOOK_INPUT_INVALID');
    }
    for (const field of ['session_id', 'tool_name', 'tool_use_id']) {
        if (typeof input[field] !== 'string' || input[field].length === 0) {
            fail('MSC_HOOK_INPUT_INVALID');
        }
    }
    if (!input.tool_input || typeof input.tool_input !== 'object'
        || Array.isArray(input.tool_input)) {
        fail('MSC_HOOK_INPUT_INVALID');
    }
    return input;
}

async function requestJson(fetchImpl, url, options) {
    let response;
    try {
        response = await fetchImpl(url, options);
    } catch {
        fail('MSC_HOOK_RELAY_UNAVAILABLE');
    }
    let body = null;
    try {
        body = await response.json();
    } catch {
        body = null;
    }
    return { response, body };
}

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function expectedFingerprint({ sessionId, toolUseId, tool, action, nonce }) {
    const material = canonical({ sessionId, toolUseId, tool, action, nonce });
    return `sha256:${crypto.createHash('sha256').update(material, 'utf8').digest('hex')}`;
}

export function hookActionFingerprint(fields) {
    return expectedFingerprint(fields);
}

function decisionOutput(decision, reason, input, answers = null) {
    const allow = decision === 'allow_once' || decision === 'answer';
    const output = {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: allow ? 'allow' : 'deny',
            permissionDecisionReason: reason || 'msc decision',
        },
    };
    if (decision === 'answer') {
        output.hookSpecificOutput.updatedInput = {
            ...input.tool_input,
            answers: answers || {},
        };
    }
    return output;
}

export async function runHook({
    taskRoot,
    stdinText,
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs = null,
    pollMs = POLL_MS,
    now = () => Date.now(),
    randomBytes = crypto.randomBytes,
}) {
    if (typeof taskRoot !== 'string' || !path.isAbsolute(taskRoot)) {
        fail('MSC_HOOK_TASK_ROOT_INVALID');
    }
    const { task, hookToken } = readTask(taskRoot);
    const effectiveTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : (Number.isSafeInteger(task.hookTimeoutMs) && task.hookTimeoutMs > 0
            ? task.hookTimeoutMs : DEFAULT_TIMEOUT_MS);
    const input = parseInput(stdinText);
    const nonce = randomBytes(16).toString('hex');
    const fingerprint = expectedFingerprint({
        sessionId: task.relay.sessionId,
        toolUseId: input.tool_use_id,
        tool: input.tool_name,
        action: input.tool_input,
        nonce,
    });
    const body = {
        sessionId: task.relay.sessionId,
        nativeSessionId: input.session_id,
        toolUseId: input.tool_use_id,
        tool: input.tool_name,
        action: input.tool_input,
        nonce,
    };
    const created = await requestJson(fetchImpl, `${task.relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(body),
    });
    if (!created.response.ok || !created.body || typeof created.body.requestId !== 'string'
        || typeof created.body.actionFingerprint !== 'string') {
        fail(`MSC_HOOK_CREATE_FAILED_${created.response.status}`);
    }
    if (created.body.actionFingerprint !== fingerprint) {
        fail('MSC_HOOK_FINGERPRINT_MISMATCH');
    }
    const requestId = created.body.requestId;
    const deadline = now() + effectiveTimeout;
    while (now() < deadline) {
        const polled = await requestJson(
            fetchImpl,
            `${task.relay.url}/v1/hooks/requests/${encodeURIComponent(requestId)}?nonce=${encodeURIComponent(nonce)}`,
            {
                method: 'GET',
                headers: { authorization: `Bearer ${hookToken}` },
            },
        );
        if (polled.response.status === 202) {
            await sleep(pollMs);
            continue;
        }
        if (polled.response.status === 200 && polled.body
            && typeof polled.body.status === 'string') {
            if (polled.body.status === 'consumed' || polled.body.status === 'decided') {
                if (polled.body.actionFingerprint !== fingerprint) {
                    fail('MSC_HOOK_FINGERPRINT_MISMATCH');
                }
                return decisionOutput(
                    polled.body.decision,
                    polled.body.reason,
                    input,
                    polled.body.answers,
                );
            }
            if (polled.body.status === 'expired' || polled.body.status === 'revoked') {
                if (polled.body.actionFingerprint !== fingerprint) {
                    fail('MSC_HOOK_FINGERPRINT_MISMATCH');
                }
                return decisionOutput('deny', polled.body.status);
            }
            await sleep(pollMs);
            continue;
        }
        fail(`MSC_HOOK_POLL_FAILED_${polled.response.status}`);
    }
    fail('MSC_HOOK_TIMEOUT');
}

export async function runHookMain({
    taskRoot,
    stdin = fs.readFileSync(0, 'utf8'),
    stdout = process.stdout,
    stderr = process.stderr,
    ...options
} = {}) {
    try {
        const result = await runHook({ taskRoot, stdinText: stdin, ...options });
        stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
    } catch (error) {
        stderr.write(`${error.code || 'MSC_HOOK_FAILED'}\n`);
        return 2;
    }
}
