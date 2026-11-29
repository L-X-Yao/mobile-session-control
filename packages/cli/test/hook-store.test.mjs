import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    HookStore,
    actionFingerprint,
    allowedActionsFor,
    classifyRisk,
} from '../../server/src/relay/hooks.mjs';

const TOKEN = 'a'.repeat(64);
const SESSION = 'sess_abcd1234';
const TASK = 'tsk_abcd1234';

function tempCwd(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeStore(t, options = {}) {
    const cwd = tempCwd(t);
    let now = 1_000_000;
    const store = new HookStore({
        now: () => now,
        ttlMs: options.ttlMs ?? 60_000,
        burstLimit: options.burstLimit ?? 10,
        burstWindowMs: options.burstWindowMs ?? 60_000,
    });
    store.registerTask({ sessionId: SESSION, taskId: TASK, hookToken: TOKEN, cwd });
    return { store, cwd, advance: (ms) => { now += ms; } };
}

function create(store, overrides = {}) {
    const counter = Math.random().toString(16).slice(2).padEnd(16, '0');
    return store.createRequest({
        token: TOKEN,
        sessionId: SESSION,
        nativeSessionId: 'native-uuid',
        toolUseId: `toolu_${counter}`,
        tool: 'Write',
        action: { file_path: overrides.filePath ?? path.join(overrides.cwd, 'file.txt') },
        nonce: `nonce_${counter}`,
        ...overrides,
    });
}

test('unknown, mismatched and duplicate hook tokens fail closed', (t) => {
    const { store } = makeStore(t);
    assert.throws(() => store.authenticate('b'.repeat(64)), /hook_unauthorized/);
    assert.throws(() => store.authenticate('bad'), /hook_unauthorized/);
    assert.throws(() => store.registerTask({
        sessionId: SESSION, taskId: TASK, hookToken: TOKEN, cwd: '/tmp',
    }), /TASK_ALREADY_REGISTERED/);
    assert.throws(() => store.createRequest({
        token: TOKEN,
        sessionId: 'sess_other',
        nativeSessionId: 'native-uuid',
        toolUseId: 'toolu_1',
        tool: 'Write',
        action: { file_path: '/tmp/x' },
        nonce: 'n'.repeat(16),
    }), /hook_session_mismatch/);
});

test('read-only inside the task path is auto-allowed and consumed once', (t) => {
    const { store, cwd } = makeStore(t);
    const file = path.join(cwd, 'readme.txt');
    const request = store.createRequest({
        token: TOKEN,
        sessionId: SESSION,
        nativeSessionId: 'native-uuid',
        toolUseId: 'toolu_read',
        tool: 'Read',
        action: { file_path: file },
        nonce: 'nonce_read_000001',
    });
    assert.equal(request.risk, 'auto');
    assert.equal(request.status, 'decided');
    assert.equal(request.decision, 'allow_once');
    assert.equal(request.actor, 'system');
    assert.deepEqual(request.allowedActions, []);
    const polled = store.poll({
        token: TOKEN, requestId: request.requestId, nonce: 'nonce_read_000001',
    });
    assert.equal(polled.status, 'consumed');
    assert.equal(polled.decision, 'allow_once');
    assert.throws(() => store.poll({
        token: TOKEN, requestId: request.requestId, nonce: 'nonce_read_000001',
    }), /decision_consumed/);
});

test('write inside the task path is a medium phone decision', (t) => {
    const { store, cwd } = makeStore(t);
    const request = create(store, { cwd });
    assert.equal(request.risk, 'medium');
    assert.equal(request.status, 'pending');
    assert.equal(request.pinnedOwner, 'phone');
    assert.deepEqual(request.allowedActions, ['allow_once', 'deny', 'stop', 'handoff']);
    assert.equal(store.poll({
        token: TOKEN, requestId: request.requestId, nonce: request.nonce ?? 'nonce_unknown',
    }).status, 'pending');
});

test('phone allow and deny resolve one pending request', (t) => {
    const { store, cwd } = makeStore(t);
    const allow = create(store, { cwd });
    const decided = store.decidePhone({
        requestId: allow.requestId,
        nonce: allow.nonce,
        actionFingerprint: allow.actionFingerprint,
        decision: 'allow_once',
    });
    assert.equal(decided.status, 'decided');
    assert.equal(decided.actor, 'user');
    assert.equal(store.poll({
        token: TOKEN, requestId: allow.requestId, nonce: allow.nonce,
    }).decision, 'allow_once');

    const deny = create(store, { cwd });
    store.decidePhone({
        requestId: deny.requestId,
        nonce: deny.nonce,
        actionFingerprint: deny.actionFingerprint,
        decision: 'deny',
    });
    const polled = store.poll({ token: TOKEN, requestId: deny.requestId, nonce: deny.nonce });
    assert.equal(polled.decision, 'deny');
});

test('nonce and fingerprint are bound to the request', (t) => {
    const { store, cwd } = makeStore(t);
    const request = create(store, { cwd });
    assert.throws(() => store.decidePhone({
        requestId: request.requestId,
        nonce: 'wrong_nonce_00000',
        actionFingerprint: request.actionFingerprint,
        decision: 'allow_once',
    }), /decision_nonce_invalid/);
    assert.throws(() => store.decidePhone({
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: 'sha256:wrong',
        decision: 'allow_once',
    }), /action_fingerprint_mismatch/);
    assert.throws(() => store.poll({
        token: TOKEN, requestId: request.requestId, nonce: 'wrong_nonce_00000',
    }), /decision_nonce_invalid/);
});

test('high-risk Bash cannot be phone-allowed, but the computer can allow it', (t) => {
    const { store, cwd } = makeStore(t);
    const request = create(store, {
        cwd,
        tool: 'Bash',
        action: { command: 'touch a && rm b' },
    });
    assert.equal(request.risk, 'high');
    assert.deepEqual(request.allowedActions, ['deny', 'stop', 'handoff']);
    assert.throws(() => store.decidePhone({
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'allow_once',
    }), /decision_forbidden/);
    const local = store.decideLocal({
        token: TOKEN,
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'allow_once',
    });
    assert.equal(local.actor, 'computer');
    assert.equal(store.poll({
        token: TOKEN, requestId: request.requestId, nonce: request.nonce,
    }).decision, 'allow_once');
});

test('AskUserQuestion is answered rather than allowed', (t) => {
    const { store, cwd } = makeStore(t);
    const request = store.createRequest({
        token: TOKEN,
        sessionId: SESSION,
        nativeSessionId: 'native-uuid',
        toolUseId: 'toolu_question',
        tool: 'AskUserQuestion',
        action: {
            questions: [{
                question: 'Pick one',
                options: [{ label: 'A' }, { label: 'B' }],
                multiSelect: false,
            }],
        },
        nonce: 'q'.repeat(16),
    });
    assert.equal(request.kind, 'question');
    assert.equal(request.risk, 'question');
    assert.deepEqual(request.allowedActions, ['answer']);
    const answered = store.answerQuestion({
        requestId: request.requestId,
        answers: { 'Pick one': 'A' },
    });
    assert.equal(answered.decision, 'answer');
    const polled = store.poll({ token: TOKEN, requestId: request.requestId, nonce: request.nonce });
    assert.equal(polled.decision, 'answer');
    assert.deepEqual(polled.answers, { 'Pick one': 'A' });
});

test('MCP tools, outside paths and unparseable Bash are never auto', () => {
    const cwd = '/tmp/task';
    assert.equal(classifyRisk({
        tool: 'mcp__memory__store', action: {}, cwd,
    }), 'trust_boundary');
    assert.equal(classifyRisk({
        tool: 'Read', action: { file_path: '/etc/passwd' }, cwd,
    }), 'high');
    assert.equal(classifyRisk({
        tool: 'Bash', action: { command: 'claude --bg' }, cwd,
    }), 'trust_boundary');
    assert.equal(classifyRisk({
        tool: 'Bash', action: { command: 'npm test' }, cwd,
    }), 'medium');
    assert.deepEqual(allowedActionsFor('medium', 'computer'), ['stop', 'handoff']);
});

test('Bash medium is deny-by-default and task-scoped', () => {
    const cwd = '/tmp/task';
    const high = [
        'cp ~/.ssh/id_ed25519 ./x',
        'cp /etc/passwd ./x',
        'mv /tmp/x ./y',
        'tee out',
        'ln -s /etc/passwd ./x',
        'rsync /etc/passwd ./x',
        'nc host 80',
        'bash script.sh',
        'python x.py',
        'cat /etc/passwd',
        'cat ../secret',
        'touch /tmp/x',
        'touch ../x',
        'ls ~',
        'echo hi',
        'git branch',
        'git -C /tmp status',
        'git diff --output=/tmp/x',
        'git diff --ext-diff',
        'npm test -- --watch',
        'rg --pre=/bin/echo a.txt a.txt',
        'grep --file=/tmp/outside-pattern file',
        'wc --files0-from=/tmp/outside-list',
        'ls --color=auto',
        'head -n 10 file',
        'git show HEAD:../../.ssh/id_ed25519',
        'git diff HEAD:../outside.txt',
        'git show v1.0:../../etc/passwd',
        'git log HEAD:../../../etc/passwd',
        'git show ../outside.txt',
        'grep -R outside-secret .',
        'grep -r outside-secret .',
    ];
    for (const command of high) {
        assert.equal(classifyRisk({ tool: 'Bash', action: { command }, cwd }), 'high', command);
    }
    const medium = [
        'ls -la',
        'pwd',
        'cat file',
        'cat "file with space"',
        'grep -n pattern file',
        'touch target',
        "touch '/tmp/task/target'",
        'mkdir -p sub',
        'git status',
        'git diff --stat',
        'git log --oneline -5',
        'git log --format=%H',
        'git show HEAD',
        'npm test',
        'npm run lint',
        'pytest',
        'cargo test',
    ];
    for (const command of medium) {
        assert.equal(classifyRisk({ tool: 'Bash', action: { command }, cwd }), 'medium', command);
    }
});

test('a symlink inside the task path cannot escape the path check', (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-cwd-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-hook-outside-'));
    t.after(() => {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });
    const secret = path.join(outside, 'secret');
    fs.writeFileSync(secret, 'secret\n');
    fs.symlinkSync(outside, path.join(cwd, 'link'));
    assert.equal(classifyRisk({
        tool: 'Read', action: { file_path: path.join(cwd, 'link', 'secret') }, cwd,
    }), 'high');
    assert.equal(classifyRisk({
        tool: 'Write', action: { file_path: path.join(cwd, 'link', 'new') }, cwd,
    }), 'high');
    assert.equal(classifyRisk({
        tool: 'Bash', action: { command: `cat ${path.join(cwd, 'link', 'secret')}` }, cwd,
    }), 'high');
    assert.equal(classifyRisk({
        tool: 'Bash', action: { command: `grep -R secret ${cwd}` }, cwd,
    }), 'high');
    assert.equal(classifyRisk({
        tool: 'Read', action: { file_path: path.join(cwd, 'inside') }, cwd,
    }), 'auto');
});

test('computer-pinned requests reject phone decisions and accept local decisions', (t) => {
    const { store, cwd } = makeStore(t);
    store.setOwner(SESSION, 'computer');
    const request = create(store, { cwd });
    assert.equal(request.pinnedOwner, 'computer');
    assert.deepEqual(request.allowedActions, ['stop', 'handoff']);
    assert.throws(() => store.decidePhone({
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'deny',
    }), /decision_owner_mismatch/);
    store.decideLocal({
        token: TOKEN,
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'deny',
    });
    assert.equal(store.poll({
        token: TOKEN, requestId: request.requestId, nonce: request.nonce,
    }).decision, 'deny');
});

test('expiry is visible and never becomes an allow', (t) => {
    const { store, cwd, advance } = makeStore(t, { ttlMs: 1000 });
    const request = create(store, { cwd });
    advance(1001);
    const polled = store.poll({ token: TOKEN, requestId: request.requestId, nonce: request.nonce });
    assert.equal(polled.status, 'expired');
    assert.equal(polled.decision, 'deny');
    assert.throws(() => store.decidePhone({
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'allow_once',
    }), /decision_not_pending/);
    assert.ok(store.listEvents().some((event) => event.status === 'expired'));
});

test('a burst freezes later requests to computer-only', (t) => {
    const { store, cwd } = makeStore(t, { burstLimit: 2 });
    const first = create(store, { cwd });
    const second = create(store, { cwd });
    const third = create(store, { cwd });
    assert.equal(first.frozen, false);
    assert.equal(second.frozen, false);
    assert.equal(third.frozen, true);
    assert.equal(third.pinnedOwner, 'computer');
    assert.deepEqual(third.allowedActions, ['stop', 'handoff']);
    assert.equal(store.burstState(SESSION).approvalBurstFrozen, true);
    assert.ok(store.burstState(SESSION).until);
    assert.throws(() => store.decidePhone({
        requestId: third.requestId,
        nonce: third.nonce,
        actionFingerprint: third.actionFingerprint,
        decision: 'allow_once',
    }), /decision_owner_mismatch/);
    store.decideLocal({
        token: TOKEN,
        requestId: third.requestId,
        nonce: third.nonce,
        actionFingerprint: third.actionFingerprint,
        decision: 'allow_once',
    });
    assert.equal(store.poll({
        token: TOKEN, requestId: third.requestId, nonce: third.nonce,
    }).decision, 'allow_once');
});

test('revocation invalidates pending requests and the hook token', (t) => {
    const { store, cwd } = makeStore(t);
    const request = create(store, { cwd });
    store.revokeSession(SESSION);
    const pending = store.listForSession(SESSION).find((item) => item.requestId === request.requestId);
    assert.equal(pending.status, 'revoked');
    assert.ok(store.listEvents().some((event) => event.status === 'revoked'));
    assert.throws(() => store.authenticate(TOKEN), /hook_unauthorized/);
});

test('a rotated hook token replaces the old token', () => {
    const cwd = '/tmp/msc-rotate';
    const store = new HookStore();
    store.registerTask({ sessionId: SESSION, taskId: TASK, hookToken: TOKEN, cwd });
    assert.equal(store.authenticate(TOKEN).sessionId, SESSION);
    store.unregisterTask(SESSION);
    assert.throws(() => store.authenticate(TOKEN), /hook_unauthorized/);
    const next = 'b'.repeat(64);
    store.registerTask({ sessionId: SESSION, taskId: TASK, hookToken: next, cwd });
    assert.throws(() => store.authenticate(TOKEN), /hook_unauthorized/);
    assert.equal(store.authenticate(next).sessionId, SESSION);
});

test('hook state serializes without the raw token and restores pending requests', (t) => {
    const { store, cwd } = makeStore(t);
    const request = create(store, { cwd });
    const serialized = store.serialize();
    const text = JSON.stringify(serialized);
    assert.equal(text.includes(TOKEN), false);
    assert.match(text, /[a-f0-9]{64}/);
    const restored = new HookStore({ now: () => 1_000_000 });
    restored.load(serialized);
    assert.equal(restored.authenticate(TOKEN).sessionId, SESSION);
    const pending = restored.poll({
        token: TOKEN, requestId: request.requestId, nonce: request.nonce,
    });
    assert.equal(pending.status, 'pending');
    restored.decidePhone({
        requestId: request.requestId,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        decision: 'allow_once',
    });
    assert.equal(restored.poll({
        token: TOKEN, requestId: request.requestId, nonce: request.nonce,
    }).decision, 'allow_once');
});

test('action fingerprints are canonical across key order', () => {
    const a = actionFingerprint({
        sessionId: SESSION,
        toolUseId: 'toolu_1',
        tool: 'Write',
        action: { file_path: '/tmp/x', content: 'abc' },
        nonce: 'n'.repeat(16),
    });
    const b = actionFingerprint({
        sessionId: SESSION,
        toolUseId: 'toolu_1',
        tool: 'Write',
        action: { content: 'abc', file_path: '/tmp/x' },
        nonce: 'n'.repeat(16),
    });
    assert.equal(a, b);
    assert.match(a, /^sha256:[a-f0-9]{64}$/);
});
