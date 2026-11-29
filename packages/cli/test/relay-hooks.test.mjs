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
        body: JSON.stringify({
            type: 'permission-decision',
            requestId: created.body.requestId,
            nonce: 'n'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        }),
    });
    assert.equal(decided.status, 201);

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
        body: JSON.stringify({
            type: 'permission-decision',
            requestId: created.body.requestId,
            nonce: 'm'.repeat(16),
            actionFingerprint: created.body.actionFingerprint,
            decision: 'allow',
        }),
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
        body: JSON.stringify({
            type: 'permission-decision',
            requestId: request.body.requestId,
            nonce: 'r'.repeat(16),
            actionFingerprint: request.body.actionFingerprint,
            decision: 'allow',
        }),
    });
    assert.equal(decided.status, 201);
    const consumed = await json(
        `${relay.url}/v1/hooks/requests/${request.body.requestId}?nonce=${'r'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'allow_once');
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
