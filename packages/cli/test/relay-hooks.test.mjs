import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../../server/src/relay.mjs';

async function json(url, options = {}) {
    const response = await fetch(url, options);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { status: response.status, body };
}

let commandSeq = 0;

function nextCommandId() {
    commandSeq += 1;
    return `cmd_test_${commandSeq}`;
}

function envelope(sessionId, type, payload = {}, extra = {}) {
    return {
        commandId: nextCommandId(),
        type,
        relaySessionId: sessionId,
        payload,
        ...extra,
    };
}

async function setup(t) {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-relay-hook-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const created = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test',
                model: 'test-model',
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    assert.equal(created.status, 201);
    const { sessionId, clientToken } = created.body;
    const hookToken = 'a'.repeat(64);
    relay.registerManagedTask({
        sessionId,
        taskId: 'tsk_abcdef0123456789',
        hookToken,
        cwd,
    });
    return { relay, cwd, sessionId, clientToken, hookToken };
}

function hookBody(sessionId, overrides = {}) {
    return {
        sessionId,
        nativeSessionId: 'native-uuid',
        toolUseId: 'toolu_1',
        tool: 'Write',
        action: { file_path: '/tmp/file.txt' },
        nonce: 'n'.repeat(16),
        ...overrides,
    };
}

test('device revocation clears closed-session tokens across restart', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-relay-revoke-'));
    fs.chmodSync(dir, 0o700);
    const stateFile = path.join(dir, 'relay.json');
    let relay = await createRelay({ port: 0, stateFile });
    t.after(async () => {
        await relay.close().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const cwd = path.join(dir, 'work');
    fs.mkdirSync(cwd, { mode: 0o700 });
    const createManaged = async (suffix) => {
        const created = await json(`${relay.url}/v1/sessions`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${relay.managerToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                provider: {
                    id: 'native-test', model: 'test-model', effort: 'low',
                    transport: 'anthropic-compatible-sse',
                },
            }),
        });
        assert.equal(created.status, 201);
        const taskId = `tsk_${suffix.repeat(32)}`;
        const hookToken = suffix.repeat(64);
        relay.registerManagedTask({
            sessionId: created.body.sessionId, taskId, hookToken, cwd,
        });
        return {
            ...created.body,
            taskId,
            hookToken,
            workerToken: relay.sessions.get(created.body.sessionId).workerToken,
        };
    };
    const active = await createManaged('a');
    const closed = await createManaged('b');
    const close = await json(`${relay.url}/v1/sessions/${closed.sessionId}/close`, {
        method: 'POST',
        headers: { authorization: `Bearer ${closed.clientToken}` },
    });
    assert.equal(close.status, 200);

    const pair = await json(`${relay.url}/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: relay.pairingCode }),
    });
    assert.equal(pair.status, 200);
    const revoked = await json(`${relay.url}/v1/device/revoke`, {
        method: 'POST',
        headers: { authorization: `Bearer ${pair.body.token}` },
    });
    assert.equal(revoked.status, 200);
    for (const token of [active.clientToken, closed.clientToken]) {
        const old = await json(`${relay.url}/v1/sessions/${active.sessionId}/events?after=0`, {
            headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(old.status, 401);
    }

    await relay.close();
    relay = await createRelay({ port: 0, stateFile });
    for (const token of [active.clientToken, closed.clientToken]) {
        const old = await json(`${relay.url}/v1/sessions/${closed.sessionId}/events?after=0`, {
            headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(old.status, 401);
    }
    const closedWorker = await json(`${relay.url}/v1/sessions/${closed.sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${closed.workerToken}` },
    });
    assert.equal(closedWorker.status, 401);
    const hook = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${active.hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            sessionId: active.sessionId,
            nativeSessionId: 'native-uuid',
            toolUseId: 'toolu_after_revoke',
            tool: 'Write',
            action: { file_path: path.join(cwd, 'x') },
            nonce: 'r'.repeat(16),
        }),
    });
    assert.equal(hook.status, 201);
});

test('managed hook request, phone allow and consumed poll', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
        })),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.risk, 'medium');
    assert.equal(created.body.status, 'pending');
    assert.match(created.body.actionFingerprint, /^sha256:[a-f0-9]{64}$/);

    const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(events.status, 200);
    const approval = events.body.events.find((event) => event.type === 'permission-request');
    assert.equal(approval.requestId, created.body.requestId);
    assert.equal(approval.risk, 'medium');
    assert.equal(approval.nonce, 'n'.repeat(16));

    const pending = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'n'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(pending.status, 202);

    const decided = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'permission-decision', {
            requestId: created.body.requestId,
            nonce: 'n'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        })),
    });
    assert.equal(decided.status, 202);

    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'n'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.status, 'consumed');
    assert.equal(consumed.body.decision, 'allow_once');

    const replay = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'n'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(replay.status, 409);

    const lifecycle = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const statuses = lifecycle.body.events
        .filter((event) => event.type === 'request-status'
            && event.requestId === created.body.requestId)
        .map((event) => event.status);
    assert.deepEqual(statuses, ['issued', 'decided', 'consumed']);
});

test('managed AskUserQuestion is answered over the command stream', async (t) => {
    const { relay, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            tool: 'AskUserQuestion',
            toolUseId: 'toolu_question',
            action: {
                questions: [{
                    question: 'Pick one',
                    options: [{ label: 'A' }, { label: 'B' }],
                    multiSelect: false,
                }],
            },
            nonce: 'q'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.kind, 'question');
    assert.deepEqual(created.body.allowedActions, ['answer']);

    const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.ok(events.body.events.some((event) => event.type === 'question-request'
        && event.requestId === created.body.requestId));
    const detail = await json(`${relay.url}/v1/sessions/${sessionId}`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(detail.body.state, 'waiting_input');

    const answered = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'question-answer', {
            requestId: created.body.requestId,
            answers: { 'Pick one': 'A' },
        })),
    });
    assert.equal(answered.status, 202);
    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'q'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'answer');
    assert.deepEqual(consumed.body.answers, { 'Pick one': 'A' });
});

test('an invalid question answer does not consume the request', async (t) => {
    const { relay, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            tool: 'AskUserQuestion',
            toolUseId: 'toolu_question_invalid',
            action: {
                questions: [{
                    question: 'Pick one',
                    options: [{ label: 'A' }, { label: 'B' }],
                    multiSelect: false,
                }],
            },
            nonce: 'z'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    const invalid = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'question-answer', {
            requestId: created.body.requestId,
            answers: { 'Pick one': 'INVALID' },
        })),
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'invalid_command_answers');
    const stillPending = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'z'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(stillPending.status, 202);
    assert.equal(stillPending.body.status, 'pending');
    const valid = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'question-answer', {
            requestId: created.body.requestId,
            answers: { 'Pick one': 'A' },
        })),
    });
    assert.equal(valid.status, 202);
});

test('commands and messages deduplicate by commandId', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'd'.repeat(16),
        })),
    });
    const decision = envelope(sessionId, 'permission-decision', {
        requestId: created.body.requestId,
        nonce: 'd'.repeat(16),
        actionFingerprint: created.body.actionFingerprint,
        decision: 'allow',
    }, { commandId: 'cmd-decision-1' });
    const first = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(decision),
    });
    assert.equal(first.status, 202);
    const duplicate = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(decision),
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    const conflict = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            ...decision,
            payload: { ...decision.payload, decision: 'deny' },
        }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'command_id_conflict');

    const message = envelope(sessionId, 'message', { content: 'hello' }, {
        commandId: 'cmd-message-1',
        expectedRevision: relay.sessions.get(sessionId).controlRevision,
    });
    const messageFirst = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(message),
    });
    assert.equal(messageFirst.status, 202);
    const messageDuplicate = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(message),
    });
    assert.equal(messageDuplicate.status, 200);
    assert.equal(messageDuplicate.body.duplicate, true);
    const messageConflict = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            ...message,
            payload: { ...message.payload, content: 'different' },
        }),
    });
    assert.equal(messageConflict.status, 409);
});

test('managed commands require the envelope and expose command-status', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'e'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    const flat = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            type: 'permission-decision',
            requestId: created.body.requestId,
            nonce: 'e'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        }),
    });
    assert.equal(flat.status, 400);
    assert.match(flat.body.error, /invalid_command_(id|envelope)/);

    const decision = envelope(sessionId, 'permission-decision', {
        requestId: created.body.requestId,
        nonce: 'e'.repeat(16),
        actionFingerprint: created.body.actionFingerprint,
        decision: 'allow',
    });
    const decided = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(decision),
    });
    assert.equal(decided.status, 202);
    assert.ok(Number.isSafeInteger(decided.body.commandSeq));
    const firstEvents = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const accepted = firstEvents.body.events.find(
        (event) => event.type === 'command-status'
            && event.commandId === decision.commandId && event.status === 'accepted',
    );
    assert.ok(accepted);

    const poll = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'e'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(poll.status, 200);
    const secondEvents = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const consumed = secondEvents.body.events.find(
        (event) => event.type === 'command-status'
            && event.commandId === decision.commandId && event.status === 'consumed',
    );
    assert.ok(consumed);

    const detail = await json(`${relay.url}/v1/sessions/${sessionId}`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(detail.body.relaySessionId, sessionId);
    assert.equal(detail.body.project.cwd, cwd);
    assert.equal(detail.body.profile.id, 'native-test');
    assert.equal(detail.body.lastTurn, null);
    assert.equal(detail.body.lastOutput, '');
    assert.deepEqual(detail.body.pending, { approval: false, question: false });
    assert.equal(detail.body.control.canSend, true);
    assert.equal(typeof detail.body.freshness.lastActivityAt, 'string');
    assert.equal(detail.body.guard.approvalBurstFrozen, false);

    const inbox = await json(`${relay.url}/v1/inbox`, {
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    const item = inbox.body.items.find((entry) => entry.requestId === created.body.requestId);
    assert.equal(item.status, 'consumed');
    assert.equal(item.eventId.startsWith('evt-'), true);
    assert.deepEqual(item.allowedActions, []);
    assert.equal(item.dedupeKey, `request:${created.body.requestId}`);
});

test('hook inbox lists pending requests for the local CLI', async (t) => {
    const { relay, cwd, sessionId, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'i'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    const inbox = await json(`${relay.url}/v1/hooks/inbox`, {
        headers: { authorization: `Bearer ${hookToken}` },
    });
    assert.equal(inbox.status, 200);
    const request = inbox.body.requests.find(
        (entry) => entry.requestId === created.body.requestId,
    );
    assert.ok(request);
    assert.equal(request.risk, 'medium');
    assert.equal(request.nonce, 'i'.repeat(16));
    const bad = await json(`${relay.url}/v1/hooks/inbox`, {
        headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    assert.equal(bad.status, 401);
});

test('message command status moves from accepted to consumed', async (t) => {
    const { relay, sessionId, clientToken } = await setup(t);
    const message = envelope(sessionId, 'message', { content: 'hello' }, {
        expectedRevision: relay.sessions.get(sessionId).controlRevision,
    });
    const sent = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(message),
    });
    assert.equal(sent.status, 202);
    relay.ackManagedInput(sessionId, {
        messageSeq: relay.sessions.get(sessionId).nextMessageSeq - 1,
        commandSeq: relay.sessions.get(sessionId).nextCommandSeq - 1,
    });
    const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const statuses = events.body.events
        .filter((event) => event.type === 'command-status'
            && event.commandId === message.commandId)
        .map((event) => event.status);
    assert.deepEqual(statuses, ['accepted', 'consumed']);
});

test('a failed Stop reports command-status failed', async (t) => {
    const { relay, sessionId, clientToken } = await setup(t);
    const command = envelope(sessionId, 'stop');
    const sent = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(command),
    });
    assert.equal(sent.status, 202);
    assert.equal(relay.failManagedCommand(sessionId, sent.body.commandSeq, 'STOP_FAILED'), true);
    const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const failed = events.body.events.find((event) => event.type === 'command-status'
        && event.commandId === command.commandId && event.status === 'failed');
    assert.ok(failed);
    assert.equal(failed.reason, 'STOP_FAILED');
});

test('a phone-pinned request survives a local presence flip', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'p'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.pinnedOwner, 'phone');
    relay.setLocalPresence(sessionId, true);
    const session = relay.sessions.get(sessionId);
    assert.equal(session.controlOwner, 'computer');
    assert.equal(session.controlRevision, 2);
    const decided = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'permission-decision', {
            requestId: created.body.requestId,
            nonce: 'p'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        })),
    });
    assert.equal(decided.status, 202);
    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'p'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'allow_once');
    relay.setLocalPresence(sessionId, false);
    assert.equal(relay.sessions.get(sessionId).controlOwner, 'phone');
    assert.equal(relay.sessions.get(sessionId).controlRevision, 3);
});

test('managed high-risk Bash rejects phone allow but accepts a local decision', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            tool: 'Bash',
            action: { command: 'touch a && rm b' },
            nonce: 'm'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.risk, 'high');
    assert.deepEqual(created.body.allowedActions, ['deny', 'stop', 'handoff']);
    const denied = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'permission-decision', {
            requestId: created.body.requestId,
            nonce: 'm'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        })),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'decision_forbidden');

    const local = await json(`${relay.url}/v1/hooks/requests/${created.body.requestId}/decision`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            nonce: 'm'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow_once',
        }),
    });
    assert.equal(local.status, 200);
    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'m'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.body.decision, 'allow_once');
});

test('pending hook state survives a relay restart', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-state-'));
    const stateFile = path.join(dir, 'state.json');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-state-cwd-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    let relay = await createRelay({ port: 0, stateFile });
    const created = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test',
                model: 'test-model',
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    const { sessionId, clientToken } = created.body;
    const hookToken = 'f'.repeat(64);
    relay.registerManagedTask({
        sessionId,
        taskId: 'tsk_ffffffffffffffff',
        hookToken,
        cwd,
    });
    const request = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'r'.repeat(16),
        })),
    });
    assert.equal(request.status, 201);
    await relay.close();

    relay = await createRelay({ port: 0, stateFile });
    t.after(() => relay.close());
    const pending = await json(
        `${relay.url}/v1/hooks/requests/${request.body.requestId}?nonce=${'r'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(pending.status, 202);
    const decided = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'permission-decision', {
            requestId: request.body.requestId,
            nonce: 'r'.repeat(16),
            actionFingerprint: request.body.actionFingerprint,
            decision: 'allow',
        })),
    });
    assert.equal(decided.status, 202);
    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${request.body.requestId}?nonce=${'r'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'allow_once');
});

test('a failed native turn is reflected in the managed state', async (t) => {
    const { relay, sessionId, clientToken } = await setup(t);
    relay.appendManagedEvent(sessionId, {
        type: 'turn-end',
        status: 'failed',
        eventId: 'evt-failed-1',
    });
    const detail = await json(`${relay.url}/v1/sessions/${sessionId}`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.state, 'failed');
});

test('managed API: client token, inbox and control', async (t) => {
    const { relay, cwd, sessionId, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 's'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);

    const inbox = await json(`${relay.url}/v1/inbox`, {
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(inbox.status, 200);
    const item = inbox.body.items.find((entry) => entry.requestId === created.body.requestId);
    assert.equal(item.kind, 'approval');
    assert.equal(item.taskId, 'tsk_abcdef0123456789');
    assert.equal(item.task.name, 'tsk_abcdef0123456789');
    assert.equal(item.status, 'pending');
    assert.ok(item.allowedActions.includes('allow_once'));

    const minted = await json(`${relay.url}/v1/sessions/${sessionId}/client-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(minted.status, 200);
    assert.equal(minted.body.relaySessionId, sessionId);
    assert.match(minted.body.clientToken, /^[a-f0-9]{48}$/);

    const detail = await json(`${relay.url}/v1/sessions/${sessionId}`, {
        headers: { authorization: `Bearer ${minted.body.clientToken}` },
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.kind, 'managed');
    assert.equal(detail.body.state, 'waiting_approval');

    const controlCommand = envelope(
        sessionId, 'control', { owner: 'computer' }, { expectedRevision: 1 },
    );
    const control = await json(`${relay.url}/v1/sessions/${sessionId}/control`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${minted.body.clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(controlCommand),
    });
    assert.equal(control.status, 202);
    assert.equal(control.body.owner, 'computer');
    assert.equal(control.body.revision, 2);
    const controlEvents = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${minted.body.clientToken}` },
    });
    assert.ok(controlEvents.body.events.some((event) => event.type === 'command-status'
        && event.commandId === controlCommand.commandId && event.status === 'executed'));

    const blockedSecond = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'blocked.txt') },
            toolUseId: 'toolu_blocked',
            nonce: 'u'.repeat(16),
        })),
    });
    assert.equal(blockedSecond.status, 409);
    assert.equal(blockedSecond.body.error, 'permission_already_pending');

    const firstDecision = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${hookToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                nonce: 's'.repeat(16),
                actionFingerprint: created.body.actionFingerprint,
                decision: 'allow_once',
            }),
        },
    );
    assert.equal(firstDecision.status, 200);
    const firstPoll = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'s'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(firstPoll.status, 200);

    const second = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'b.txt') },
            toolUseId: 'toolu_2',
            nonce: 't'.repeat(16),
        })),
    });
    assert.equal(second.status, 201);
    assert.deepEqual(second.body.allowedActions, ['stop', 'handoff']);
});

test('handoff moves a pending request to the computer', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'h'.repeat(16),
        })),
    });
    assert.equal(created.status, 201);
    const handoffCommand = envelope(
        sessionId, 'handoff', { requestId: created.body.requestId },
        { expectedRevision: 1 },
    );
    const handoff = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(handoffCommand),
    });
    assert.equal(handoff.status, 202);
    const handoffRetry = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(handoffCommand),
    });
    assert.equal(handoffRetry.status, 200);
    assert.equal(handoffRetry.body.duplicate, true);
    const phone = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'permission-decision', {
            requestId: created.body.requestId,
            nonce: 'h'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        })),
    });
    assert.equal(phone.status, 403);
    assert.equal(phone.body.error, 'decision_owner_mismatch');
    const local = await json(`${relay.url}/v1/hooks/requests/${created.body.requestId}/decision`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            nonce: 'h'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'deny',
        }),
    });
    assert.equal(local.status, 200);
});

test('a stale message revision is rejected after a control change', async (t) => {
    const { relay, sessionId, clientToken } = await setup(t);
    relay.setLocalPresence(sessionId, true);
    relay.setLocalPresence(sessionId, false);
    const stale = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(
            sessionId, 'message', { content: 'stale' }, { expectedRevision: 1 },
        )),
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'control_revision_stale');
    const current = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(
            sessionId, 'message', { content: 'current' },
            { expectedRevision: relay.sessions.get(sessionId).controlRevision },
        )),
    });
    assert.equal(current.status, 202);
});

test('device revocation keeps the managed task and its hook alive', async (t) => {
    const { relay, cwd, sessionId, clientToken, hookToken } = await setup(t);
    const before = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'v'.repeat(16),
        })),
    });
    assert.equal(before.status, 201);
    const revoke = await json(`${relay.url}/v1/device/revoke`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(revoke.status, 200);
    assert.equal(relay.sessions.get(sessionId).kind, 'managed');
    assert.equal(relay.sessions.get(sessionId).pendingPermission, null);

    const oldClient = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(oldClient.status, 401);

    const minted = await json(`${relay.url}/v1/sessions/${sessionId}/client-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(minted.status, 200);

    const after = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'b.txt') },
            toolUseId: 'toolu_2',
            nonce: 'w'.repeat(16),
        })),
    });
    assert.equal(after.status, 201);
});

test('local presence blocks phone input but keeps Stop available', async (t) => {
    const { relay, sessionId, clientToken } = await setup(t);
    relay.setLocalPresence(sessionId, true);
    const blocked = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'message', { content: 'should not send' }, {
            expectedRevision: relay.sessions.get(sessionId).controlRevision,
        })),
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error, 'control_denied');

    const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
        headers: { authorization: `Bearer ${clientToken}` },
    });
    const control = events.body.events.find((event) => event.type === 'control-changed');
    assert.equal(control.owner, 'computer');
    assert.equal(control.localPresent, true);

    const stop = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(sessionId, 'stop')),
    });
    assert.equal(stop.status, 202);

    relay.setLocalPresence(sessionId, false);
    const sent = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(envelope(
            sessionId, 'message', { content: 'after local exit' },
            { expectedRevision: relay.sessions.get(sessionId).controlRevision },
        )),
    });
    assert.equal(sent.status, 202);
});

test('an expired decision is visible in the inbox', async (t) => {
    const relay = await createRelay({ port: 0, hookTtlMs: 100 });
    t.after(() => relay.close());
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-expiry-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const created = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test',
                model: 'test-model',
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    const { sessionId } = created.body;
    const hookToken = '9'.repeat(64);
    relay.registerManagedTask({
        sessionId,
        taskId: 'tsk_9999999999999999',
        hookToken,
        cwd,
    });
    const request = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a.txt') },
            nonce: 'x'.repeat(16),
        })),
    });
    assert.equal(request.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const expired = await json(
        `${relay.url}/v1/hooks/requests/${request.body.requestId}?nonce=${'x'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(expired.status, 200);
    assert.equal(expired.body.status, 'expired');
    const inbox = await json(`${relay.url}/v1/inbox`, {
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    const item = inbox.body.items.find((entry) => entry.requestId === request.body.requestId);
    assert.equal(item.status, 'expired');
});

test('minted client tokens expire with the pair token window', async (t) => {
    const relay = await createRelay({ port: 0, tokenTtlMs: 500 });
    t.after(() => relay.close());
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-token-ttl-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const created = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test',
                model: 'test-model',
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    relay.registerManagedTask({
        sessionId: created.body.sessionId,
        taskId: 'tsk_8888888888888888',
        hookToken: '8'.repeat(64),
        cwd,
    });
    const minted = await json(`${relay.url}/v1/sessions/${created.body.sessionId}/client-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(minted.status, 200);
    assert.ok(minted.body.expiresAt);
    const detail = await json(`${relay.url}/v1/sessions/${created.body.sessionId}`, {
        headers: { authorization: `Bearer ${minted.body.clientToken}` },
    });
    assert.equal(detail.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const expired = await json(`${relay.url}/v1/sessions/${created.body.sessionId}`, {
        headers: { authorization: `Bearer ${minted.body.clientToken}` },
    });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error, 'token_expired');
});

test('client-token mint refuses a standard session', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const created = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test',
                model: 'test-model',
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    const minted = await json(`${relay.url}/v1/sessions/${created.body.sessionId}/client-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.pairToken}` },
    });
    assert.equal(minted.status, 403);
    assert.equal(minted.body.error, 'task_not_managed');
});

test('hook routes reject a bad token and do not expose nonce to a wrong session', async (t) => {
    const { relay, cwd, sessionId, hookToken } = await setup(t);
    const bad = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${'b'.repeat(64)}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, { action: { file_path: path.join(cwd, 'a') } })),
    });
    assert.equal(bad.status, 401);

    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(sessionId, {
            action: { file_path: path.join(cwd, 'a') },
            nonce: 'q'.repeat(16),
        })),
    });
    const wrong = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'z'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error, 'decision_nonce_invalid');
});
