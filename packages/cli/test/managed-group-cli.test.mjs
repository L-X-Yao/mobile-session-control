import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../../server/src/relay.mjs';
import {
    createTaskRoot, readGroupForTask, resolveGroupTiming, setRelayBinding,
} from '../src/managed/task-root.mjs';
import { ManagedRegistry } from '../src/managed/registry.mjs';

const CLI = fileURLToPath(new URL('../src/managed/cli.mjs', import.meta.url));

async function json(url, options = {}) {
    const response = await fetch(url, options);
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
}

function runCli(args, env, cwd) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { env, cwd });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
}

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

async function setup(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-group-cli-'));
    fs.chmodSync(tmp, 0o700);
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const stateHome = path.join(tmp, 'msc');
    const project = path.join(tmp, 'project');
    const childCwd = path.join(project, 'child');
    fs.mkdirSync(childCwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const profiles = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profiles, '{}\n', { mode: 0o600 });
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const makeTask = async (taskId, name, cwd) => {
        const { paths, task } = createTaskRoot({
            stateHome,
            taskId,
            name,
            cwd,
            profileId: 'deepseek',
            model: 'test-model',
            profileConfigPath: profiles,
        });
        const session = await createSession(relay);
        const hookToken = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
        relay.registerManagedTask({
            sessionId: session.sessionId, taskId, hookToken, cwd, name,
        });
        setRelayBinding(paths.taskFile, {
            url: relay.url, sessionId: session.sessionId,
        });
        return { paths, task, session, hookToken };
    };
    const suffix = crypto.randomBytes(8).toString('hex');
    const parent = await makeTask(`tsk_${suffix}`, 'msc-ds', project);
    const child = await makeTask(`tsk_${crypto.randomBytes(8).toString('hex')}`, 'msc-kimi', childCwd);
    const env = { ...process.env, XDG_STATE_HOME: tmp };
    return { tmp, stateHome, project, childCwd, profiles, relay, parent, child, env };
}

test('group timing uses 1200s, the 960s fallback, or fails closed', () => {
    const full = resolveGroupTiming({ capMs: 1_200_000 });
    assert.deepEqual({ ...full, condition: undefined }, {
        hookTimeoutMs: 1_200_000,
        parentWindowMs: 90_000,
        userWindowMs: 900_000,
        totalTtlMs: 990_000,
        condition: undefined,
    });
    assert.equal(full.hookTimeoutMs - full.totalTtlMs, 210_000);
    const fallback = resolveGroupTiming({ capMs: 960_000 });
    assert.equal(fallback.condition, '960');
    assert.equal(fallback.hookTimeoutMs, 960_000);
    assert.equal(fallback.totalTtlMs, 900_000);
    assert.equal(fallback.userWindowMs, 810_000);
    assert.equal(fallback.hookTimeoutMs - fallback.totalTtlMs, 60_000);
    assert.throws(() => resolveGroupTiming({ capMs: 900_000 }),
        (error) => error.code === 'unsupported_claude_version');
});

test('group create/add-child writes private records and raises the child hook window', async (t) => {
    const env = await setup(t);
    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const createdBody = JSON.parse(created.stdout);
    assert.match(createdBody.groupId, /^grp_[a-f0-9]{32}$/);
    assert.equal(createdBody.state, 'active');
    assert.equal(createdBody.timing.condition, '1200');
    assert.equal(created.stdout.includes('groupToken'), false);

    const group = readGroupForTask(env.stateHome, env.parent.task.taskId);
    assert.match(group.groupToken, /^[a-f0-9]{64}$/);
    const stat = fs.statSync(path.join(
        env.stateHome, 'tasks', env.parent.task.taskId, 'group.json',
    ));
    assert.equal(stat.mode & 0o077, 0);
    const parentTask = JSON.parse(fs.readFileSync(env.parent.paths.taskFile, 'utf8'));
    assert.equal(parentTask.group.groupId, group.groupId);
    assert.equal(parentTask.group.role, 'parent');

    const added = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.equal(added.status, 0, added.stderr);
    const updated = JSON.parse(added.stdout);
    assert.deepEqual(updated.children, [env.child.task.taskId]);
    assert.equal(updated.revision, 2);
    const childTask = JSON.parse(fs.readFileSync(env.child.paths.taskFile, 'utf8'));
    assert.equal(childTask.group.role, 'child');
    assert.equal(childTask.hookTimeoutMs, 1_200_000);
    const settings = JSON.parse(fs.readFileSync(env.child.paths.hookSettings, 'utf8'));
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].timeout, 1200);
    const copied = fs.readFileSync(
        path.join(env.child.paths.root, 'hooks', 'hook-client.mjs'), 'utf8',
    );
    assert.match(copied, /task\.hookTimeoutMs/);
});

test('add-child refuses a live child that would keep the old hook window', async (t) => {
    const env = await setup(t);
    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const task = JSON.parse(fs.readFileSync(env.child.paths.taskFile, 'utf8'));
    task.state = 'running';
    task.native = { ...task.native, shortId: 'deadbeef' };
    fs.writeFileSync(env.child.paths.taskFile, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    const added = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.notEqual(added.status, 0);
    assert.equal(added.stderr.trim(), 'MSC_GROUP_CHILD_RUNNING_RESTART');

    task.state = 'completed';
    fs.writeFileSync(env.child.paths.taskFile, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    const completed = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.notEqual(completed.status, 0);
    assert.equal(completed.stderr.trim(), 'MSC_GROUP_CHILD_RUNNING_RESTART');

    task.state = 'stopped';
    fs.writeFileSync(env.child.paths.taskFile, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    const stopped = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.equal(stopped.status, 0, stopped.stderr);
});

test('registry rotates the group token when the parent native session changes', async (t) => {
    const env = await setup(t);
    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const added = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.equal(added.status, 0, added.stderr);
    const before = readGroupForTask(env.stateHome, env.parent.task.taskId);
    const task = JSON.parse(fs.readFileSync(env.parent.paths.taskFile, 'utf8'));
    task.state = 'running';
    task.native = { ...task.native, shortId: 'deadbeef' };
    fs.writeFileSync(env.parent.paths.taskFile, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    const registry = new ManagedRegistry({
        stateHome: env.stateHome,
        relayUrl: env.relay.url,
        managerToken: env.relay.managerToken,
        claudePath: '/bin/true',
        envForTask: () => ({}),
        registerManagedTask: () => { throw new Error('already registered'); },
        listAgents: () => [
            {
                kind: 'background', id: 'cafebabe', name: 'msc-ds',
                status: 'busy', sessionId: 'native-parent-new',
            },
            {
                kind: 'background', id: 'feedface', name: 'msc-kimi',
                status: 'busy', sessionId: 'native-child',
            },
        ],
        registerGroup: (payload) => env.relay.registerGroup(payload),
        scanMs: 60_000,
        onLog: () => {},
    });
    await registry.scan();
    const after = readGroupForTask(env.stateHome, env.parent.task.taskId);
    assert.notEqual(after.groupToken, before.groupToken);
    assert.equal(after.revision, before.revision + 1);
    const registered = env.relay.groupStore.get(after.groupId);
    assert.equal(
        registered.tokenHash,
        crypto.createHash('sha256').update(after.groupToken).digest('hex'),
    );
});

test('a failed rotation fails the parent closed until the token can rotate', async (t) => {
    const env = await setup(t);
    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const added = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.equal(added.status, 0, added.stderr);
    const before = readGroupForTask(env.stateHome, env.parent.task.taskId);
    const task = JSON.parse(fs.readFileSync(env.parent.paths.taskFile, 'utf8'));
    task.state = 'running';
    task.native = { ...task.native, shortId: 'deadbeef' };
    fs.writeFileSync(env.parent.paths.taskFile, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    const groupFile = path.join(env.stateHome, 'tasks', env.parent.task.taskId, 'group.json');
    fs.chmodSync(groupFile, 0o400);
    const registry = new ManagedRegistry({
        stateHome: env.stateHome,
        relayUrl: env.relay.url,
        managerToken: env.relay.managerToken,
        claudePath: '/bin/true',
        envForTask: () => ({}),
        registerManagedTask: () => { throw new Error('already registered'); },
        listAgents: () => [
            {
                kind: 'background', id: 'cafebabe', name: 'msc-ds',
                status: 'busy', sessionId: 'native-parent-new',
            },
            {
                kind: 'background', id: 'feedface', name: 'msc-kimi',
                status: 'busy', sessionId: 'native-child',
            },
        ],
        registerGroup: (payload) => env.relay.registerGroup(payload),
        updateState: (state) => env.relay.setManagedState(state.sessionId, state),
        scanMs: 60_000,
        onLog: () => {},
    });
    await registry.scan();
    const failedTask = JSON.parse(fs.readFileSync(env.parent.paths.taskFile, 'utf8'));
    assert.equal(failedTask.state, 'failed');
    assert.equal(failedTask.reasonCode, 'group_rotation_failed');
    assert.equal(env.relay.sessions.get(env.parent.session.sessionId).managedState, 'failed');
    const unchanged = readGroupForTask(env.stateHome, env.parent.task.taskId);
    assert.equal(unchanged.groupToken, before.groupToken);
    const stale = await json(`${env.relay.url}/v1/groups/${before.groupId}`, {
        headers: { authorization: `Bearer ${before.groupToken}` },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'parent_unavailable');

    fs.chmodSync(groupFile, 0o600);
    await registry.scan();
    const recovered = readGroupForTask(env.stateHome, env.parent.task.taskId);
    assert.notEqual(recovered.groupToken, before.groupToken);
    const fresh = await json(`${env.relay.url}/v1/groups/${before.groupId}`, {
        headers: { authorization: `Bearer ${recovered.groupToken}` },
    });
    assert.equal(fresh.status, 200);
    const old = await json(`${env.relay.url}/v1/groups/${before.groupId}`, {
        headers: { authorization: `Bearer ${before.groupToken}` },
    });
    assert.equal(old.status, 401);
});

test('group rejects outside-root children, duplicate parents and invalid transitions', async (t) => {
    const env = await setup(t);
    const outside = path.join(env.tmp, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    const profiles = env.profiles;
    const { paths, task } = createTaskRoot({
        stateHome: env.stateHome,
        taskId: `tsk_${crypto.randomBytes(8).toString('hex')}`,
        name: 'outside',
        cwd: outside,
        profileId: 'deepseek',
        model: 'test-model',
        profileConfigPath: profiles,
    });
    const session = await createSession(env.relay);
    env.relay.registerManagedTask({
        sessionId: session.sessionId,
        taskId: task.taskId,
        hookToken: fs.readFileSync(paths.hookTokenFile, 'utf8').trim(),
        cwd: outside,
        name: 'outside',
    });
    setRelayBinding(paths.taskFile, { url: env.relay.url, sessionId: session.sessionId });

    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const groupId = JSON.parse(created.stdout).groupId;
    const outsideAdd = await runCli(
        ['group', 'add-child', env.parent.task.taskId, task.taskId], env.env, env.tmp,
    );
    assert.notEqual(outsideAdd.status, 0);
    assert.equal(outsideAdd.stderr.trim(), 'MSC_GROUP_CHILD_OUTSIDE_ROOT');

    const duplicate = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.notEqual(duplicate.status, 0);
    assert.equal(duplicate.stderr.trim(), 'MSC_GROUP_EXISTS');

    const pause = await runCli(['group', 'pause', groupId], env.env, env.tmp);
    assert.equal(pause.status, 0, pause.stderr);
    assert.equal(JSON.parse(pause.stdout).state, 'paused');
    const resume = await runCli(['group', 'resume', groupId], env.env, env.tmp);
    assert.equal(JSON.parse(resume.stdout).state, 'active');
    const before = readGroupForTask(env.stateHome, env.parent.task.taskId);
    const rotated = await runCli(['group', 'rotate', groupId], env.env, env.tmp);
    assert.equal(rotated.status, 0, rotated.stderr);
    const after = readGroupForTask(env.stateHome, env.parent.task.taskId);
    assert.notEqual(after.groupToken, before.groupToken);
    assert.equal(JSON.parse(rotated.stdout).rotated, true);
    const close = await runCli(['group', 'close', groupId], env.env, env.tmp);
    assert.equal(JSON.parse(close.stdout).state, 'closed');
    const reopen = await runCli(['group', 'resume', groupId], env.env, env.tmp);
    assert.notEqual(reopen.status, 0);
    assert.equal(reopen.stderr.trim(), 'MSC_GROUP_STATE_INVALID');
});

test('registry syncs the local group and the parent CLI decides a child request', async (t) => {
    const env = await setup(t);
    const created = await runCli(
        ['group', 'create', '--parent', env.parent.task.taskId], env.env, env.tmp,
    );
    assert.equal(created.status, 0, created.stderr);
    const added = await runCli(
        ['group', 'add-child', env.parent.task.taskId, env.child.task.taskId],
        env.env, env.tmp,
    );
    assert.equal(added.status, 0, added.stderr);
    const registry = new ManagedRegistry({
        stateHome: env.stateHome,
        relayUrl: env.relay.url,
        managerToken: env.relay.managerToken,
        claudePath: '/bin/true',
        envForTask: () => ({}),
        registerManagedTask: () => {
            throw new Error('already registered');
        },
        listAgents: () => [],
        registerGroup: (payload) => env.relay.registerGroup(payload),
        scanMs: 60_000,
        onLog: () => {},
    });
    await registry.scan();

    const hookToken = fs.readFileSync(env.child.paths.hookTokenFile, 'utf8').trim();
    const request = await json(`${env.relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            sessionId: env.child.session.sessionId,
            nativeSessionId: 'native-cli-group',
            toolUseId: 'toolu_cli_group',
            tool: 'Write',
            action: { file_path: path.join(env.childCwd, 'x.txt') },
            nonce: 'g'.repeat(16),
        }),
    });
    assert.equal(request.status, 201);
    assert.equal(request.body.status, 'pending_parent');

    const inbox = await runCli(['group', 'inbox', '--json'], env.env, env.project);
    assert.equal(inbox.status, 0, inbox.stderr);
    const inboxBody = JSON.parse(inbox.stdout);
    assert.equal(inboxBody.revision, 2);
    const item = inboxBody.requests.find(
        (entry) => entry.requestId === request.body.requestId,
    );
    assert.ok(item);
    assert.equal(item.childName, 'msc-kimi');

    const decided = await runCli(
        ['group', 'decide', request.body.requestId, 'allow'], env.env, env.project,
    );
    assert.equal(decided.status, 0, decided.stderr);
    assert.equal(JSON.parse(decided.stdout).status, 'decided');
    const consumed = await json(
        `${env.relay.url}/v1/hooks/requests/${request.body.requestId}?nonce=${'g'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(consumed.status, 200);
    assert.equal(consumed.body.decision, 'allow_once');
});
