import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskRoot, setRelayBinding } from '../src/managed/task-root.mjs';
import {
    hookActionFingerprint,
    runHook,
    runHookMain,
} from '../src/managed/hook-client.mjs';

const INPUT = JSON.stringify({
    session_id: 'native-uuid',
    tool_name: 'Write',
    tool_use_id: 'toolu_1',
    tool_input: { file_path: '/tmp/x', content: 'abc' },
});

function makeRoot(t) {
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-client-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-cwd-'));
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    t.after(() => {
        fs.rmSync(stateHome, { recursive: true, force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
    });
    const taskId = `tsk_${'a'.repeat(32)}`;
    const { paths } = createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-hook',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
    });
    setRelayBinding(paths.taskFile, {
        url: 'http://127.0.0.1:8787',
        sessionId: 'sess_abcdef12',
    });
    return { root: paths.root, token: fs.readFileSync(paths.hookTokenFile, 'utf8').trim() };
}

function response(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

function fingerprintFrom(options) {
    return hookActionFingerprint(JSON.parse(options.body));
}

test('hook allow posts once and returns the Claude hook JSON', async (t) => {
    const { root, token } = makeRoot(t);
    const calls = [];
    let fingerprint = null;
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        if (options.method === 'POST') {
            fingerprint = fingerprintFrom(options);
            return response(201, {
                requestId: 'dec_abcdef0123456789',
                actionFingerprint: fingerprint,
                expiresAt: '2026-11-29T00:00:00.000Z',
            });
        }
        return response(200, {
            status: 'consumed', decision: 'allow_once', reason: 'ok',
            actionFingerprint: fingerprint,
        });
    };
    const result = await runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl,
        randomBytes: () => Buffer.from('b'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    });
    assert.deepEqual(result, {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: 'ok',
        },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://127.0.0.1:8787/v1/hooks/requests');
    assert.equal(calls[0].options.headers.authorization, `Bearer ${token}`);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.sessionId, 'sess_abcdef12');
    assert.equal(body.nativeSessionId, 'native-uuid');
    assert.equal(body.toolUseId, 'toolu_1');
    assert.equal(body.tool, 'Write');
    assert.equal(body.nonce, Buffer.from('b'.repeat(16)).toString('hex'));
    assert.match(calls[1].url, /\/v1\/hooks\/requests\/dec_abcdef0123456789\?nonce=/);
});

test('hook deny and expiry produce deny', async (t) => {
    const { root } = makeRoot(t);
    let denyFingerprint = null;
    const deny = await runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                denyFingerprint = fingerprintFrom(options);
                return response(201, {
                    requestId: 'dec_abcdef0123456789', actionFingerprint: denyFingerprint,
                });
            }
            return response(200, {
                status: 'consumed', decision: 'deny', reason: 'no',
                actionFingerprint: denyFingerprint,
            });
        },
        randomBytes: () => Buffer.from('c'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    });
    assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(deny.hookSpecificOutput.permissionDecisionReason, 'no');

    let expiredFingerprint = null;
    const expired = await runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                expiredFingerprint = fingerprintFrom(options);
                return response(201, {
                    requestId: 'dec_abcdef0123456789', actionFingerprint: expiredFingerprint,
                });
            }
            return response(200, {
                status: 'expired', decision: 'deny', reason: 'expired',
                actionFingerprint: expiredFingerprint,
            });
        },
        randomBytes: () => Buffer.from('d'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    });
    assert.equal(expired.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(expired.hookSpecificOutput.permissionDecisionReason, 'expired');
});

test('hook fails closed when the relay is missing or rejects the request', async (t) => {
    const { root } = makeRoot(t);
    const missing = await runHookMain({
        taskRoot: root,
        stdin: INPUT,
        fetchImpl: async () => response(401, { error: 'unauthorized' }),
        stdout: { write: () => {} },
        stderr: { write: () => {} },
    });
    assert.equal(missing, 2);

    await assert.rejects(() => runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async () => response(401, { error: 'unauthorized' }),
        now: () => 0,
        timeoutMs: 100,
    }), /MSC_HOOK_CREATE_FAILED_401/);

    const noRelay = makeRoot(t);
    const task = JSON.parse(fs.readFileSync(path.join(noRelay.root, 'task.json'), 'utf8'));
    task.relay = null;
    fs.writeFileSync(path.join(noRelay.root, 'task.json'), JSON.stringify(task));
    await assert.rejects(() => runHook({
        taskRoot: noRelay.root,
        stdinText: INPUT,
        fetchImpl: async () => response(200, {}),
    }), /MSC_HOOK_RELAY_NOT_CONFIGURED/);
});

test('question answers return updatedInput for AskUserQuestion', async (t) => {
    const { root } = makeRoot(t);
    const questionInput = JSON.stringify({
        session_id: 'native-uuid',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_q',
        tool_input: {
            questions: [{
                question: 'Pick one',
                options: [{ label: 'A' }, { label: 'B' }],
                multiSelect: false,
            }],
        },
    });
    let fingerprint = null;
    const result = await runHook({
        taskRoot: root,
        stdinText: questionInput,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                fingerprint = fingerprintFrom(options);
                return response(201, {
                    requestId: 'dec_abcdef0123456789', actionFingerprint: fingerprint,
                });
            }
            return response(200, {
                status: 'consumed',
                decision: 'answer',
                answers: { 'Pick one': 'A' },
                actionFingerprint: fingerprint,
            });
        },
        randomBytes: () => Buffer.from('f'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(result.hookSpecificOutput.updatedInput.answers, { 'Pick one': 'A' });
    assert.equal(result.hookSpecificOutput.updatedInput.questions[0].question, 'Pick one');
});

test('a network drop during polling fails closed', async (t) => {
    const { root } = makeRoot(t);
    let calls = 0;
    await assert.rejects(() => runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async (url, options) => {
            calls += 1;
            if (options.method === 'POST') {
                return response(201, {
                    requestId: 'dec_abcdef0123456789',
                    actionFingerprint: fingerprintFrom(options),
                });
            }
            throw new Error('network down');
        },
        randomBytes: () => Buffer.from('a'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    }), /MSC_HOOK_RELAY_UNAVAILABLE/);
    assert.equal(calls, 2);
});

test('hook rejects a mismatched action fingerprint before execution', async (t) => {
    const { root } = makeRoot(t);
    await assert.rejects(() => runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async (url, options) => (options.method === 'POST'
            ? response(201, {
                requestId: 'dec_abcdef0123456789',
                actionFingerprint: 'sha256:wrong-created',
            })
            : response(200, { status: 'consumed', decision: 'allow_once' })),
        randomBytes: () => Buffer.from('1'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    }), /MSC_HOOK_FINGERPRINT_MISMATCH/);

    await assert.rejects(() => runHook({
        taskRoot: root,
        stdinText: INPUT,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                return response(201, {
                    requestId: 'dec_abcdef0123456789',
                    actionFingerprint: fingerprintFrom(options),
                });
            }
            return response(200, {
                status: 'consumed', decision: 'allow_once',
                actionFingerprint: 'sha256:wrong-polled',
            });
        },
        randomBytes: () => Buffer.from('2'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
    }), /MSC_HOOK_FINGERPRINT_MISMATCH/);
});

test('hook poll timeout exits non-zero and never allows', async (t) => {
    const { root } = makeRoot(t);
    let clock = 0;
    let err = '';
    const code = await runHookMain({
        taskRoot: root,
        stdin: INPUT,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                return response(201, {
                    requestId: 'dec_abcdef0123456789',
                    actionFingerprint: fingerprintFrom(options),
                });
            }
            clock += 100;
            return response(202, { status: 'pending' });
        },
        randomBytes: () => Buffer.from('d'.repeat(16)),
        now: () => clock,
        timeoutMs: 250,
        pollMs: 0,
        stdout: { write: () => {} },
        stderr: { write: (chunk) => { err += chunk; } },
    });
    assert.equal(code, 2);
    assert.equal(err, 'MSC_HOOK_TIMEOUT\n');
});

test('runHookMain writes one hook JSON object and returns zero', async (t) => {
    const { root } = makeRoot(t);
    let out = '';
    let err = '';
    let fingerprint = null;
    const code = await runHookMain({
        taskRoot: root,
        stdin: INPUT,
        fetchImpl: async (url, options) => {
            if (options.method === 'POST') {
                fingerprint = fingerprintFrom(options);
                return response(201, {
                    requestId: 'dec_abcdef0123456789', actionFingerprint: fingerprint,
                });
            }
            return response(200, {
                status: 'decided', decision: 'allow_once', actionFingerprint: fingerprint,
            });
        },
        randomBytes: () => Buffer.from('e'.repeat(16)),
        now: () => 0,
        timeoutMs: 1000,
        pollMs: 0,
        stdout: { write: (value) => { out += value; } },
        stderr: { write: (value) => { err += value; } },
    });
    assert.equal(code, 0);
    assert.equal(err, '');
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'allow');
});
