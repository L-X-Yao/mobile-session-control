import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
    TASK_VERSION,
    createTaskRoot,
    isTrustedCwd,
    listTaskRoots,
    newTaskId,
    readTaskRoot,
    resolveStateHome,
    taskPaths,
    trustCwd,
    writeTask,
} from '../src/managed/task-root.mjs';
import {
    assertClaudeCapabilities,
    attachArgs,
    parseAgents,
    parseBackgroundStart,
    selectAgent,
    startManagedTask,
    stopManagedTask,
} from '../src/managed/native-bg.mjs';

function tempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeRoot(t) {
    const stateHome = tempDir(t, 'msc-state-');
    const cwd = tempDir(t, 'msc-cwd-');
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    const taskId = newTaskId();
    const created = createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-test',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
        now: new Date('2026-11-29T00:00:00.000Z'),
    });
    return { stateHome, cwd, profileConfigPath, taskId, ...created };
}

test('createTaskRoot writes a private task, hook token and fail-closed settings', (t) => {
    const { stateHome, cwd, taskId, paths, task } = makeRoot(t);
    assert.equal(task.version, TASK_VERSION);
    assert.equal(task.taskId, taskId);
    assert.equal(task.cwd, cwd);
    assert.equal(task.profileId, 'deepseek');
    assert.equal(task.state, 'starting');
    assert.equal(task.native.shortId, null);
    assert.equal(task.relay, null);
    assert.equal(fs.statSync(paths.root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.taskFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.hookTokenFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.hookSettings).mode & 0o777, 0o600);
    const token = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
    assert.match(token, /^[a-f0-9]{64}$/);
    const settings = JSON.parse(fs.readFileSync(paths.hookSettings, 'utf8'));
    const hook = settings.hooks.PreToolUse[0];
    assert.match(hook.matcher, /Bash/);
    assert.match(hook.matcher, /Write/);
    assert.match(hook.matcher, /NotebookEdit/);
    assert.match(hook.matcher, /mcp__/);
    assert.equal(hook.hooks[0].type, 'command');
    assert.equal(hook.hooks[0].timeout, 960);
    assert.equal(hook.hooks[0].onFailure, 'block');
    const script = fs.readFileSync(paths.hookScript, 'utf8');
    assert.match(script, /runHookMain/);
    assert.match(script, /process\.exit/);
    assert.match(script, /from '\.\/hook-client\.mjs'/);
    const snapshot = path.join(paths.root, 'hooks', 'hook-client.mjs');
    assert.equal(fs.statSync(snapshot).mode & 0o777, 0o600);
    assert.equal(
        fs.readFileSync(snapshot, 'utf8'),
        fs.readFileSync(new URL('../src/managed/hook-client.mjs', import.meta.url), 'utf8'),
    );
    const result = spawnSync(process.execPath, [paths.hookScript], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /MSC_HOOK_RELAY_NOT_CONFIGURED/);
    const loaded = readTaskRoot(stateHome, taskId);
    assert.equal(loaded.task.taskId, taskId);
    assert.equal(loaded.hookToken, token);
});

test('createTaskRoot rejects invalid inputs and existing roots', (t) => {
    const stateHome = tempDir(t, 'msc-state-');
    const cwd = tempDir(t, 'msc-cwd-');
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n');
    const base = { stateHome, name: 'msc-test', cwd, profileId: 'deepseek', model: 'm', profileConfigPath };
    assert.throws(() => createTaskRoot({ ...base, taskId: 'bad' }), /TASK_ID_INVALID/);
    assert.throws(() => createTaskRoot({ ...base, taskId: newTaskId(), cwd: 'relative' }), /CWD_NOT_ABSOLUTE/);
    assert.throws(() => createTaskRoot({ ...base, taskId: newTaskId(), cwd: path.join(cwd, 'missing') }), /CWD_NOT_FOUND/);
    assert.throws(() => createTaskRoot({ ...base, taskId: newTaskId(), profileId: 'BAD' }), /PROFILE_ID_INVALID/);
    const taskId = newTaskId();
    createTaskRoot({ ...base, taskId });
    assert.throws(() => createTaskRoot({ ...base, taskId }), /TASK_EXISTS/);
});

test('trust allowlist is exact, idempotent and private', (t) => {
    const stateHome = tempDir(t, 'msc-state-');
    const cwd = tempDir(t, 'msc-cwd-');
    assert.equal(isTrustedCwd(stateHome, 'deepseek', cwd), false);
    trustCwd(stateHome, 'deepseek', cwd);
    trustCwd(stateHome, 'deepseek', cwd);
    assert.equal(isTrustedCwd(stateHome, 'deepseek', cwd), true);
    const file = path.join(stateHome, 'trust', 'deepseek.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cwds, [cwd]);
    assert.equal(isTrustedCwd(stateHome, 'kimi', cwd), false);
});

test('listTaskRoots returns valid roots and ignores malformed directories', (t) => {
    const { stateHome, taskId } = makeRoot(t);
    fs.mkdirSync(path.join(stateHome, 'tasks', 'not-a-task'), { recursive: true });
    const tasks = listTaskRoots(stateHome);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].task.taskId, taskId);
    const paths = taskPaths(stateHome, taskId);
    fs.chmodSync(paths.root, 0o755);
    assert.equal(listTaskRoots(stateHome).length, 0);
});

test('writeTask updates updatedAt without changing the task id', (t) => {
    const { stateHome, taskId, paths, task } = makeRoot(t);
    writeTask(paths.taskFile, task, new Date('2026-11-29T01:02:03.000Z'));
    const loaded = readTaskRoot(stateHome, taskId);
    assert.equal(loaded.task.updatedAt, '2026-11-29T01:02:03.000Z');
    assert.equal(loaded.task.taskId, taskId);
});

test('resolveStateHome uses XDG_STATE_HOME or the private fallback', () => {
    assert.equal(resolveStateHome({ XDG_STATE_HOME: '/tmp/xdg' }), '/tmp/xdg/msc');
    assert.throws(() => resolveStateHome({ XDG_STATE_HOME: 'relative' }), /STATE_HOME_NOT_ABSOLUTE/);
});

test('native background output and agents are parsed strictly', () => {
    assert.deepEqual(parseBackgroundStart('backgrounded · f5e865ff · msc-ds\n'), {
        shortId: 'f5e865ff',
        name: 'msc-ds',
    });
    assert.throws(() => parseBackgroundStart('nope'), /BACKGROUND_START_INVALID/);
    const agents = parseAgents(JSON.stringify([
        { id: 'f5e865ff', name: 'msc-ds', kind: 'background', state: 'running' },
        { id: 'abc', name: 'other', kind: 'interactive' },
    ]));
    assert.equal(agents.length, 2);
    assert.equal(selectAgent(agents, { name: 'msc-ds' }).id, 'f5e865ff');
    assert.equal(selectAgent(agents, { shortId: 'abc' }), null);
    assert.throws(() => parseAgents('{}'), /AGENTS_JSON_INVALID/);
    assert.deepEqual(attachArgs('f5e865ff'), ['attach', 'f5e865ff']);
    assert.throws(() => attachArgs('bad'), /SHORT_ID_INVALID/);
});

test('managed start rejects an old Claude or a missing capability', () => {
    const capabilityRun = (version, help) => (claudePath, args) => {
        if (args[0] === '--version') return { status: 0, stdout: `${version}\n`, stderr: '' };
        if (args[0] === '--help') return { status: 0, stdout: `${help}\n`, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
    };
    const base = {
        claudePath: process.execPath,
        env: {},
        cwd: '/tmp/work',
    };
    const version = assertClaudeCapabilities({
        ...base,
        run: capabilityRun('2.1.332 (Claude Code)', '--bg attach agents logs stop'),
    });
    assert.equal(version.text, '2.1.332 (Claude Code)');
    assert.throws(() => assertClaudeCapabilities({
        ...base,
        run: capabilityRun('2.1.331 (Claude Code)', '--bg attach agents logs stop'),
    }), /unsupported_claude_version/);
    assert.throws(() => assertClaudeCapabilities({
        ...base,
        run: capabilityRun('2.1.332 (Claude Code)', 'attach agents logs stop'),
    }), /unsupported_claude_version/);
});

test('startManagedTask builds the expected command and parses the id', () => {
    const calls = [];
    const run = (claudePath, args, options) => {
        calls.push({ claudePath, args, options });
        return { status: 0, stdout: 'backgrounded · deadbeef · msc-test\n', stderr: '' };
    };
    const result = startManagedTask({
        claudePath: process.execPath,
        env: { HOME: '/tmp/home' },
        cwd: '/tmp/work',
        name: 'msc-test',
        model: 'deepseek-flash[1m]',
        settingsPath: '/tmp/settings.json',
        prompt: 'hello',
        run,
    });
    assert.deepEqual(result, {
        shortId: 'deadbeef',
        name: 'msc-test',
        stdout: 'backgrounded · deadbeef · msc-test\n',
        stderr: '',
    });
    assert.deepEqual(calls[0].args, [
        '--bg', '--name', 'msc-test', '--model', 'deepseek-flash[1m]',
        '--permission-mode', 'manual', '--settings', '/tmp/settings.json', 'hello',
    ]);
    assert.equal(calls[0].options.cwd, '/tmp/work');
});

test('startManagedTask passes an explicit resume session', () => {
    const calls = [];
    const run = (claudePath, args, options) => {
        calls.push({ args, options });
        return { status: 0, stdout: 'backgrounded · deadbeef · msc-test\n', stderr: '' };
    };
    startManagedTask({
        claudePath: process.execPath,
        env: {},
        cwd: '/tmp/work',
        name: 'msc-test',
        model: 'm',
        settingsPath: '/tmp/settings.json',
        resumeSessionId: '11111111-2222-4333-8444-555555555555',
        run,
    });
    assert.deepEqual(calls[0].args.slice(0, 8), [
        '--bg', '--name', 'msc-test', '--model', 'm',
        '--permission-mode', 'manual', '--settings',
    ]);
    assert.equal(calls[0].args[9], '--resume');
    assert.equal(calls[0].args[10], '11111111-2222-4333-8444-555555555555');
});

test('startManagedTask requires resume for an explicit fork', () => {
    const calls = [];
    const run = (claudePath, args, options) => {
        calls.push({ args, options });
        return { status: 0, stdout: 'backgrounded · deadbeef · msc-copy\n', stderr: '' };
    };
    startManagedTask({
        claudePath: process.execPath,
        env: {},
        cwd: '/tmp/work',
        name: 'msc-copy',
        model: 'm',
        settingsPath: '/tmp/settings.json',
        resumeSessionId: '11111111-2222-4333-8444-555555555555',
        forkSession: true,
        prompt: 'continue',
        run,
    });
    assert.deepEqual(calls[0].args.slice(-4), [
        '--resume', '11111111-2222-4333-8444-555555555555',
        '--fork-session', 'continue',
    ]);
    assert.throws(() => startManagedTask({
        claudePath: process.execPath,
        env: {},
        cwd: '/tmp/work',
        name: 'msc-copy',
        model: 'm',
        settingsPath: '/tmp/settings.json',
        forkSession: true,
        run,
    }), /FORK_REQUIRES_RESUME/);
});

test('fork capability is checked only when requested', () => {
    const capabilityRun = (help) => (claudePath, args) => {
        if (args[0] === '--version') return { status: 0, stdout: '2.1.332\n', stderr: '' };
        if (args[0] === '--help') return { status: 0, stdout: help, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
    };
    const base = { claudePath: process.execPath, env: {}, cwd: '/tmp/work' };
    const help = '--bg attach agents logs stop';
    assert.doesNotThrow(() => assertClaudeCapabilities({ ...base, run: capabilityRun(help) }));
    assert.throws(() => assertClaudeCapabilities({
        ...base, run: capabilityRun(help), extraCapabilities: ['--fork-session'],
    }), /unsupported_claude_version/);
    assert.doesNotThrow(() => assertClaudeCapabilities({
        ...base, run: capabilityRun(`${help} --fork-session`),
        extraCapabilities: ['--fork-session'],
    }));
});

test('stopManagedTask rejects a bad short id and reports a failed stop', () => {
    assert.throws(() => stopManagedTask({
        claudePath: '/usr/bin/claude',
        env: {},
        cwd: '/tmp',
        shortId: 'bad',
    }), /SHORT_ID_INVALID/);
    assert.throws(() => stopManagedTask({
        claudePath: '/usr/bin/claude',
        env: {},
        cwd: '/tmp',
        shortId: 'deadbeef',
        run: () => ({ status: 1, stdout: '', stderr: 'nope' }),
    }), /STOP_FAILED/);
});
