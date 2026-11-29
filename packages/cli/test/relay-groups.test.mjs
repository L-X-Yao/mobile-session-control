import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../../server/src/relay.mjs';
import { classifyRisk } from '../../server/src/relay/hooks.mjs';

const TIMING = {
    hookTimeoutMs: 5000,
    parentWindowMs: 300,
    userWindowMs: 500,
    totalTtlMs: 800,
};

async function json(url, options = {}) {
    const response = await fetch(url, options);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { status: response.status, body };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function createSession(relay) {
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
    return created.body;
}

let taskCounter = 0;
async function makeTask(relay, { cwd, name }) {
    taskCounter += 1;
    const suffix = taskCounter.toString(16).padStart(4, '0').repeat(8);
    const taskId = `tsk_${suffix}`;
    const hookToken = crypto.randomBytes(32).toString('hex');
    const session = await createSession(relay);
    relay.registerManagedTask({
        sessionId: session.sessionId,
        taskId,
        hookToken,
        cwd,
        name,
    });
    return {
        taskId,
        hookToken,
        sessionId: session.sessionId,
        clientToken: session.clientToken,
        cwd,
    };
}

async function registerGroup(relay, {
    groupId, token, parent, children, state = 'active', revision = 1, timing = TIMING,
}) {
    return json(`${relay.url}/v1/groups`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            groupId,
            tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
            parentTaskId: parent.taskId,
            parentSessionId: parent.sessionId,
            projectRoot: parent.cwd,
            children: children.map((child) => ({
                taskId: child.taskId, sessionId: child.sessionId,
            })),
            state,
            revision,
            timing,
        }),
    });
}

function newGroupId() {
    return `grp_${crypto.randomBytes(16).toString('hex')}`;
}

function newToken() {
    return crypto.randomBytes(32).toString('hex');
}

async function setup(t, options = {}) {
    const relay = await createRelay({
        port: 0,
        groupParentWindowMs: TIMING.parentWindowMs,
        groupUserWindowMs: TIMING.userWindowMs,
        groupTotalTtlMs: TIMING.totalTtlMs,
        groupBurstLimit: options.burstLimit ?? 10,
        groupBurstWindowMs: options.burstWindowMs ?? 10_000,
        groupQuietMs: options.quietMs ?? 200,
    });
    t.after(() => relay.close());
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-group-'));
    fs.chmodSync(root, 0o700);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    fs.mkdirSync(project, { mode: 0o700 });
    const parent = await makeTask(relay, { cwd: project, name: 'msc-ds' });
    const groupId = newGroupId();
    const token = newToken();
    const children = [];
    return { relay, root, project, parent, groupId, token, children, options };
}

async function addChild(env, name = 'msc-kimi') {
    const cwd = path.join(env.project, name);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const child = await makeTask(env.relay, { cwd, name });
    env.children.push(child);
    return child;
}

async function syncGroup(env, extra = {}) {
    const registered = await registerGroup(env.relay, {
        groupId: env.groupId,
        token: env.token,
        parent: env.parent,
        children: env.children,
        ...extra,
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    return registered.body;
}

function hookBody(env, child, overrides = {}) {
    return {
        sessionId: child.sessionId,
        nativeSessionId: `native-${child.taskId}`,
        toolUseId: `toolu_${crypto.randomBytes(4).toString('hex')}`,
        tool: 'Write',
        action: { file_path: path.join(child.cwd, 'a.txt') },
        nonce: crypto.randomBytes(16).toString('hex'),
        ...overrides,
    };
}

async function createHook(env, child, overrides = {}) {
    return json(`${env.relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${child.hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(hookBody(env, child, overrides)),
    });
}

async function poll(env, child, request, nonce) {
    return json(
        `${env.relay.url}/v1/hooks/requests/${request.requestId}?nonce=${encodeURIComponent(nonce)}`,
        { headers: { authorization: `Bearer ${child.hookToken}` } },
    );
}

async function groupInbox(env, token = env.token) {
    return json(`${env.relay.url}/v1/groups/${env.groupId}/inbox`, {
        headers: { authorization: `Bearer ${token}` },
    });
}

async function decideParent(env, request, overrides = {}) {
    return json(`${env.relay.url}/v1/groups/${env.groupId}/requests/${request.requestId}/decision`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${env.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
            decision: 'allow',
            nonce: request.nonce,
            actionFingerprint: request.actionFingerprint,
            expectedRevision: 1,
            ...overrides,
        }),
    });
}

async function phoneInbox(env) {
    return json(`${env.relay.url}/v1/inbox`, {
        headers: { authorization: `Bearer ${env.relay.pairToken}` },
    });
}

async function phoneDecision(env, child, request, decision = 'allow') {
    return json(`${env.relay.url}/v1/sessions/${child.sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${child.clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
            type: 'permission-decision',
            relaySessionId: child.sessionId,
            payload: {
                requestId: request.requestId,
                nonce: request.nonce,
                actionFingerprint: request.actionFingerprint,
                decision,
            },
        }),
    });
}

test('group registration validates root containment, managed tasks and auth', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    const summary = await syncGroup(env);
    assert.equal(summary.groupId, env.groupId);
    assert.equal(summary.state, 'active');
    assert.equal(summary.parentTaskId, env.parent.taskId);
    assert.deepEqual(summary.childTaskIds, [child.taskId]);
    assert.equal(JSON.stringify(summary).includes(env.token), false);

    const response = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${env.token}` },
    });
    assert.equal(response.status, 200);
    const wrong = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${newToken()}` },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, 'group_auth_failed');

    const outside = path.join(env.root, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    const stranger = await makeTask(env.relay, { cwd: outside, name: 'outside' });
    const rejected = await registerGroup(env.relay, {
        groupId: newGroupId(),
        token: newToken(),
        parent: env.parent,
        children: [stranger],
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, 'group_child_outside_root');

    const link = path.join(env.project, 'link');
    fs.symlinkSync(outside, link);
    const symlinkChild = await makeTask(env.relay, { cwd: link, name: 'link' });
    const escaped = await registerGroup(env.relay, {
        groupId: newGroupId(),
        token: newToken(),
        parent: env.parent,
        children: [symlinkChild],
    });
    assert.equal(escaped.status, 400);
    assert.equal(escaped.body.error, 'group_child_outside_root');
});

test('a realpath change after registration fails the child hook closed', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const outside = path.join(env.root, 'moved');
    fs.mkdirSync(outside, { mode: 0o700 });
    fs.renameSync(child.cwd, path.join(outside, 'real'));
    fs.symlinkSync(path.join(outside, 'real'), child.cwd);
    const blocked = await createHook(env, child);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'group_child_mismatch');
});

test('parent allows a medium child request once; the hook consumes it', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const created = await createHook(env, child);
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'pending_parent');
    assert.equal(created.body.risk, 'medium');
    assert.deepEqual(created.body.parentAllowedActions, ['allow_once', 'deny', 'escalate']);

    const inbox = await groupInbox(env);
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.requests.length, 1);
    assert.equal(inbox.body.requests[0].requestId, created.body.requestId);
    assert.equal(inbox.body.requests[0].nonce, created.body.nonce);
    assert.deepEqual(inbox.body.requests[0].allowedActions, ['allow_once', 'deny', 'escalate']);

    const phoneBefore = await phoneInbox(env);
    assert.equal(
        phoneBefore.body.items.some((item) => item.requestId === created.body.requestId),
        false,
    );

    const stale = await decideParent(env, created.body, { expectedRevision: 2 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'group_revision_stale');

    const decided = await decideParent(env, created.body);
    assert.equal(decided.status, 202);
    assert.equal(decided.body.status, 'decided');
    assert.equal(decided.body.commandStatus, 'accepted');
    const consumed = await poll(env, child, created.body, created.body.nonce);
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'allow_once');

    const summary = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${env.token}` },
    });
    assert.equal(summary.body.lastCommand.status, 'executed');
    assert.equal(summary.body.pendingParent, 0);

    const replay = await poll(env, child, created.body, created.body.nonce);
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error, 'decision_consumed');
});

test('high risk is never parent-decidable and never offers phone allow', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const created = await createHook(env, child, {
        tool: 'Bash',
        action: { command: 'touch a && rm -rf b' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'user_pending');
    assert.equal(created.body.trigger, 'high_risk');
    assert.equal(created.body.pinnedOwner, 'phone');
    assert.equal(created.body.allowedActions.includes('allow_once'), false);

    const inbox = await groupInbox(env);
    assert.equal(inbox.status, 200);
    assert.deepEqual(inbox.body.requests, []);

    const refused = await decideParent(env, created.body);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'request_not_pending');

    const phone = await phoneInbox(env);
    const item = phone.body.items.find((entry) => entry.requestId === created.body.requestId);
    assert.ok(item);
    assert.equal(item.status, 'pending');
    assert.equal(item.groupId, env.groupId);
    assert.equal(item.trigger, 'high_risk');
    assert.equal(item.allowedActions.includes('allow_once'), false);

    const allow = await phoneDecision(env, child, created.body, 'allow');
    assert.equal(allow.status, 403);
    assert.equal(allow.body.error, 'decision_forbidden');
    const deny = await phoneDecision(env, child, created.body, 'deny');
    assert.equal(deny.status, 202);
    const consumed = await poll(env, child, created.body, created.body.nonce);
    assert.equal(consumed.body.decision, 'deny');
});

test('parent answers a question and rejects a missing answer set', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const created = await createHook(env, child, {
        tool: 'AskUserQuestion',
        action: {
            questions: [{
                question: 'Pick one',
                options: [{ label: 'A' }, { label: 'B' }],
                multiSelect: false,
            }],
        },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'pending_parent');
    assert.deepEqual(created.body.parentAllowedActions, ['answer', 'escalate']);

    const phone = await json(`${env.relay.url}/v1/sessions/${child.sessionId}/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${child.clientToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
            type: 'question-answer',
            relaySessionId: child.sessionId,
            payload: {
                requestId: created.body.requestId,
                answers: { 'Pick one': 'A' },
            },
        }),
    });
    assert.equal(phone.status, 409);
    assert.equal(phone.body.error, 'decision_not_pending');

    const missing = await decideParent(env, created.body, { decision: 'answer' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'invalid_answers');

    const answered = await decideParent(env, created.body, {
        decision: 'answer',
        answers: { 'Pick one': 'A' },
    });
    assert.equal(answered.status, 202);
    const consumed = await poll(env, child, created.body, created.body.nonce);
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'answer');
    assert.deepEqual(consumed.body.answers, { 'Pick one': 'A' });
});

test('the parent window escalates to the user and never allows by timeout', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const created = await createHook(env, child);
    assert.equal(created.body.status, 'pending_parent');
    await sleep(TIMING.parentWindowMs + 120);
    const pending = await poll(env, child, created.body, created.body.nonce);
    assert.equal(pending.status, 202);
    const late = await decideParent(env, created.body);
    assert.equal(late.status, 409);
    assert.equal(late.body.error, 'parent_timeout');

    const phone = await phoneInbox(env);
    const item = phone.body.items.find((entry) => entry.requestId === created.body.requestId);
    assert.ok(item);
    assert.equal(item.trigger, 'parent_timeout');
    assert.equal(item.parentDecision, 'none');

    const summary = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${env.token}` },
    });
    assert.ok(summary.body.audit.some((entry) => entry.type === 'parent-timeout'));
});

test('the user timeout expires, stops the child turn and never executes', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const created = await createHook(env, child);
    await sleep(TIMING.parentWindowMs + TIMING.userWindowMs + 150);
    const expired = await poll(env, child, created.body, created.body.nonce);
    assert.equal(expired.status, 200);
    assert.equal(expired.body.status, 'expired');
    assert.equal(expired.body.decision, 'deny');
    const timeouts = env.relay.takeGroupUserTimeouts();
    assert.ok(timeouts.some((entry) => entry.requestId === created.body.requestId
        && entry.sessionId === child.sessionId));
    assert.deepEqual(env.relay.takeGroupUserTimeouts(), []);
    const phone = await phoneInbox(env);
    const item = phone.body.items.find((entry) => entry.requestId === created.body.requestId);
    assert.equal(item.status, 'expired');
    const summary = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${env.token}` },
    });
    assert.ok(summary.body.audit.some((entry) => entry.type === 'user-timeout'));
});

test('a group burst freezes new requests to computer-only and a local decision clears it', async (t) => {
    const env = await setup(t, { burstLimit: 2, quietMs: 5000 });
    const first = await addChild(env, 'child-a');
    const second = await addChild(env, 'child-b');
    const third = await addChild(env, 'child-c');
    await syncGroup(env);
    // An existing phone-owned card created before the freeze.
    const a = await createHook(env, first, {
        tool: 'Bash',
        action: { command: 'touch a && rm -rf b' },
    });
    assert.equal(a.body.status, 'user_pending');
    assert.equal(a.body.pinnedOwner, 'phone');
    const b = await createHook(env, second);
    const c = await createHook(env, third);
    assert.equal(b.body.status, 'pending_parent');
    assert.equal(c.body.status, 'user_pending');
    assert.equal(c.body.trigger, 'group_burst');
    assert.equal(c.body.pinnedOwner, 'computer');
    assert.equal(c.body.allowedActions.includes('allow_once'), false);
    assert.equal(c.body.allowedActions.includes('deny'), false);

    // A phone decision on an existing card does not clear the freeze.
    const phone = await phoneDecision(env, first, a.body, 'deny');
    assert.equal(phone.status, 202);
    await poll(env, first, a.body, a.body.nonce);
    const next = await createHook(env, first);
    assert.equal(next.body.status, 'user_pending');
    assert.equal(next.body.trigger, 'group_burst');

    // A local computer decision on an existing card clears the freeze.
    const local = await json(
        `${env.relay.url}/v1/hooks/requests/${b.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${second.hookToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                nonce: b.body.nonce,
                actionFingerprint: b.body.actionFingerprint,
                decision: 'allow_once',
            }),
        },
    );
    assert.equal(local.status, 200);
    await poll(env, second, b.body, b.body.nonce);
    const afterClear = await createHook(env, second, { toolUseId: 'toolu_after_clear' });
    assert.equal(afterClear.body.status, 'pending_parent');
});

test('pause blocks new approvals and parent decisions; close revokes and reverts children to P0', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const pending = await createHook(env, child);
    assert.equal(pending.body.status, 'pending_parent');

    const paused = await syncGroup(env, { state: 'paused', revision: 2 });
    assert.equal(paused.state, 'paused');
    const blocked = await createHook(env, child, { toolUseId: 'toolu_paused' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'group_paused');
    const parentBlocked = await decideParent(env, pending.body);
    assert.equal(parentBlocked.status, 409);
    assert.equal(parentBlocked.body.error, 'group_paused');

    const resumed = await syncGroup(env, { state: 'active', revision: 3 });
    assert.equal(resumed.state, 'active');
    const allowed = await decideParent(env, pending.body, { expectedRevision: 3 });
    assert.equal(allowed.status, 202);
    await poll(env, child, pending.body, pending.body.nonce);
    const afterResume = await createHook(env, child, { toolUseId: 'toolu_resumed' });
    assert.equal(afterResume.status, 201);
    assert.equal(afterResume.body.status, 'pending_parent');

    const closed = await syncGroup(env, { state: 'closed', revision: 4 });
    assert.equal(closed.state, 'closed');
    const groupRead = await groupInbox(env);
    assert.equal(groupRead.status, 409);
    assert.equal(groupRead.body.error, 'group_closed');
    const revokedPoll = await poll(env, child, afterResume.body, afterResume.body.nonce);
    assert.equal(revokedPoll.status, 200);
    assert.equal(revokedPoll.body.status, 'revoked');

    const p0 = await createHook(env, child, { toolUseId: 'toolu_closed_p0' });
    assert.equal(p0.status, 201);
    assert.equal(p0.body.status, 'pending');
    assert.equal(p0.body.allowedActions.includes('allow_once'), true);
});

test('parent decisions deduplicate before revision checks and reject wrong nonce', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const request = await createHook(env, child);
    const commandId = `cmd_${crypto.randomBytes(8).toString('hex')}`;
    const body = {
        commandId,
        decision: 'allow',
        nonce: request.body.nonce,
        actionFingerprint: request.body.actionFingerprint,
        expectedRevision: 1,
    };
    const first = await json(
        `${env.relay.url}/v1/groups/${env.groupId}/requests/${request.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${env.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
        },
    );
    assert.equal(first.status, 202);
    await syncGroup(env, { revision: 2 });
    const duplicate = await json(
        `${env.relay.url}/v1/groups/${env.groupId}/requests/${request.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${env.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
        },
    );
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    const conflict = await json(
        `${env.relay.url}/v1/groups/${env.groupId}/requests/${request.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${env.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ ...body, decision: 'deny' }),
        },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'command_id_conflict');
    await poll(env, child, request.body, request.body.nonce);

    const second = await createHook(env, child, { toolUseId: 'toolu_second' });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const wrongNonce = await decideParent(env, second.body, {
        nonce: 'n'.repeat(32), expectedRevision: 2,
    });
    assert.equal(wrongNonce.status, 409, JSON.stringify(wrongNonce.body));
    assert.equal(wrongNonce.body.error, 'decision_nonce_invalid');
    const still = await poll(env, child, second.body, second.body.nonce);
    assert.equal(still.status, 202);
});

test('rotating the group token invalidates the old token', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const newGroupToken = newToken();
    await syncGroup(env, { revision: 2 });
    const rotated = await registerGroup(env.relay, {
        groupId: env.groupId,
        token: newGroupToken,
        parent: env.parent,
        children: env.children,
        revision: 3,
    });
    assert.equal(rotated.status, 201);
    const old = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${env.token}` },
    });
    assert.equal(old.status, 401);
    const fresh = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${newGroupToken}` },
    });
    assert.equal(fresh.status, 200);
    const summary = await json(`${env.relay.url}/v1/groups/${env.groupId}`, {
        headers: { authorization: `Bearer ${newGroupToken}` },
    });
    assert.ok(summary.body.audit.some((entry) => entry.type === 'group-token-rotated'));
});

test('the parent own request is P0 and cannot be a group decision target', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const parentRequest = await createHook(env, env.parent);
    assert.equal(parentRequest.status, 201);
    assert.equal(parentRequest.body.status, 'pending');
    assert.equal(parentRequest.body.groupId, null);
    const refused = await decideParent(env, parentRequest.body);
    assert.equal(refused.status, 404);
    assert.equal(refused.body.error, 'request_not_child');
    const target = await createHook(env, child);
    const wrongGroup = await json(
        `${env.relay.url}/v1/groups/${env.groupId}/requests/${parentRequest.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${env.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
                decision: 'allow',
                nonce: parentRequest.body.nonce,
                actionFingerprint: parentRequest.body.actionFingerprint,
                expectedRevision: 1,
            }),
        },
    );
    assert.equal(wrongGroup.status, 404);
    assert.equal(wrongGroup.body.error, 'request_not_child');
    assert.equal(target.body.status, 'pending_parent');
});

test('parent control commands are machine-allowed only in the parent task', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    const cwd = env.project;
    const classify = (command, role) => classifyRisk({
        tool: 'Bash', action: { command }, cwd, role,
    });
    assert.equal(classify('msc group inbox --json', 'parent'), 'auto');
    assert.equal(classify('msc group show dec_abc --json', 'parent'), 'auto');
    assert.equal(classify('msc group decide dec_abc allow --reason "ok"', 'parent'), 'auto');
    assert.equal(classify('msc group stop-child tsk_abc', 'parent'), 'auto');
    assert.equal(
        classify(`msc group inbox --group grp_${'a'.repeat(32)}`, 'parent'), 'auto',
    );
    assert.equal(classify('msc group inbox --group grp_bad', 'parent'), 'trust_boundary');
    assert.equal(classify('msc group create --parent tsk_1', 'parent'), 'trust_boundary');
    assert.equal(classify('msc group pause grp_1', 'parent'), 'trust_boundary');
    assert.equal(classify('msc group inbox; rm -rf /tmp/x', 'parent'), 'trust_boundary');
    assert.equal(classify('msc group inbox && rm x', 'parent'), 'trust_boundary');
    assert.equal(classify('msc group inbox', 'child'), 'trust_boundary');
    assert.equal(classify('msc group inbox', null), 'trust_boundary');

    const inboxCommand = await createHook(env, env.parent, {
        tool: 'Bash',
        action: { command: 'msc group inbox --json' },
        toolUseId: 'toolu_parent_inbox',
    });
    assert.equal(inboxCommand.status, 201);
    assert.equal(inboxCommand.body.risk, 'auto');
    assert.equal(inboxCommand.body.status, 'decided');
    const consumed = await poll(env, env.parent, inboxCommand.body, inboxCommand.body.nonce);
    assert.equal(consumed.status, 200);

    const childCommand = await createHook(env, child, {
        tool: 'Bash',
        action: { command: 'msc group inbox' },
        toolUseId: 'toolu_child_inbox',
    });
    assert.equal(childCommand.body.risk, 'trust_boundary');
    assert.equal(childCommand.body.status, 'user_pending');
    assert.equal(childCommand.body.allowedActions.includes('allow_once'), false);
});

test('three parent denies create one visibility-only summary card', async (t) => {
    const env = await setup(t);
    const child = await addChild(env);
    await syncGroup(env);
    for (let index = 0; index < 3; index += 1) {
        const request = await createHook(env, child, {
            toolUseId: `toolu_deny_${index}`,
        });
        const denied = await decideParent(env, request.body, { decision: 'deny' });
        assert.equal(denied.status, 202, JSON.stringify(denied.body));
        await poll(env, child, request.body, request.body.nonce);
    }
    const phone = await phoneInbox(env);
    const summaries = phone.body.items.filter((item) => item.kind === 'summary');
    assert.equal(summaries.length, 1);
    assert.deepEqual(summaries[0].allowedActions, []);
    const fourth = await createHook(env, child, { toolUseId: 'toolu_deny_after' });
    assert.equal(fourth.body.status, 'pending_parent');
});

test('group state and pending parent decisions survive a relay restart', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-group-state-'));
    fs.chmodSync(dir, 0o700);
    const stateFile = path.join(dir, 'state.json');
    const root = path.join(dir, 'project');
    fs.mkdirSync(root, { mode: 0o700 });
    const timing = { ...TIMING, hookTimeoutMs: 20_000, parentWindowMs: 5000,
        userWindowMs: 5000, totalTtlMs: 10_000 };
    let relay = await createRelay({
        port: 0, stateFile,
        groupParentWindowMs: timing.parentWindowMs,
        groupUserWindowMs: timing.userWindowMs,
        groupTotalTtlMs: timing.totalTtlMs,
    });
    t.after(async () => {
        await relay.close().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    });
    let parent;
    let child;
    {
        parent = await makeTask(relay, { cwd: root, name: 'parent' });
        child = await makeTask(relay, { cwd: path.join(root, 'child'), name: 'child' });
    }
    const groupId = newGroupId();
    const token = newToken();
    const registered = await registerGroup(relay, {
        groupId, token, parent, children: [child], timing,
    });
    assert.equal(registered.status, 201);
    const request = await createHook({ relay }, child);
    assert.equal(request.body.status, 'pending_parent');
    await relay.close();
    relay = await createRelay({
        port: 0, stateFile,
        groupParentWindowMs: timing.parentWindowMs,
        groupUserWindowMs: timing.userWindowMs,
        groupTotalTtlMs: timing.totalTtlMs,
    });
    const inbox = await json(`${relay.url}/v1/groups/${groupId}/inbox`, {
        headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.requests.length, 1);
    const decided = await json(
        `${relay.url}/v1/groups/${groupId}/requests/${request.body.requestId}/decision`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                commandId: `cmd_${crypto.randomBytes(8).toString('hex')}`,
                decision: 'allow',
                nonce: request.body.nonce,
                actionFingerprint: request.body.actionFingerprint,
                expectedRevision: 1,
            }),
        },
    );
    assert.equal(decided.status, 202);
});
