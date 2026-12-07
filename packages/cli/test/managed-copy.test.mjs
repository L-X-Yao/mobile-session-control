// Explicit managed-task copy: the source task root and transcript stay
// untouched; the new task is independent and is started with --fork-session.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    createTaskRoot,
    listTaskRoots,
    trustCwd,
    writeTask,
} from '../src/managed/task-root.mjs';

const CLI = fileURLToPath(new URL('../src/managed/cli.mjs', import.meta.url));
const SOURCE_SESSION = '11111111-2222-4333-8444-555555555555';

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

function setup(t, {
    trust = true,
    help = '--bg attach agents logs stop --fork-session --resume',
    startExit = 0,
    sabotageTaskFile = false,
    sabotageCleanupFile = false,
    stopExit = 0,
} = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-copy-'));
    fs.chmodSync(tmp, 0o700);
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const stateHome = path.join(tmp, 'msc');
    const home = path.join(tmp, 'home');
    const config = path.join(tmp, 'config');
    const cwd = path.join(tmp, 'work');
    for (const dir of [stateHome, home, config, cwd]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
    }
    const profiles = path.join(tmp, 'profiles.json');
    fs.writeFileSync(profiles, JSON.stringify({
        profiles: [{
            id: 'deepseek',
            label: 'DeepSeek',
            configDir: config,
            defaultModel: 'deepseek-flash',
        }],
    }), { mode: 0o600 });
    if (trust) trustCwd(stateHome, 'deepseek', cwd);
    const sourceId = `tsk_${'a'.repeat(32)}`;
    const source = createTaskRoot({
        stateHome,
        taskId: sourceId,
        name: 'msc-source',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath: profiles,
    });
    const sourceTask = JSON.parse(fs.readFileSync(source.paths.taskFile, 'utf8'));
    sourceTask.native = { shortId: 'abc12345', sessionId: SOURCE_SESSION, pid: null };
    sourceTask.state = 'stopped';
    sourceTask.routing = {
        alias: null,
        subagentModel: 'deepseek-flash',
        contextSuffix: '[1m]',
    };
    writeTask(source.paths.taskFile, sourceTask);

    const managedConfig = path.join(stateHome, 'claude-config', 'deepseek');
    const projectDir = cwd.replace(/[^A-Za-z0-9_-]/g, '-');
    const transcript = path.join(managedConfig, 'projects', projectDir, `${SOURCE_SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true, mode: 0o700 });
    fs.writeFileSync(transcript, '{"type":"user","message":"source"}\n', { mode: 0o600 });

    const argsFile = path.join(tmp, 'args.txt');
    const stopFile = path.join(tmp, 'stop-args.txt');
    const cleanupSentinel = path.join(tmp, 'cleanup-sentinel');
    fs.writeFileSync(cleanupSentinel, 'sentinel\n', { mode: 0o600 });
    const sabotage = sabotageTaskFile ? '1' : '0';
    const sabotageCleanup = sabotageCleanupFile ? '1' : '0';
    const fake = path.join(tmp, 'claude');
    fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = "--version" ]; then printf '2.1.337 (Claude Code)\\n'; exit 0; fi
if [ "$1" = "--help" ]; then printf '%s\\n' '${help}'; exit 0; fi
if [ "$1" = "--bg" ]; then
  printf '%s\\n' "$@" > '${argsFile}'
  if [ '${sabotage}' = '1' ]; then rm -f "$TMPDIR/../task.json"; mkdir "$TMPDIR/../task.json"; fi
  if [ '${sabotageCleanup}' = '1' ]; then
    task_dir=$(dirname "$TMPDIR")
    task_id=$(basename "$task_dir")
    state_home=$(dirname "$(dirname "$task_dir")")
    mkdir -p "$state_home/cleanup"
    ln -sf '${cleanupSentinel}' "$state_home/cleanup/$task_id.json"
  fi
  printf '%s\\n' 'backgrounded · cafe1234 · msc-copy'
  exit ${startExit}
fi
if [ "$1" = "stop" ]; then printf '%s\\n' "$@" > '${stopFile}'; exit ${stopExit}; fi
exit 1
`, { mode: 0o700 });
    fs.chmodSync(fake, 0o700);
    const env = {
        ...process.env,
        HOME: home,
        XDG_STATE_HOME: tmp,
        MSC_CLAUDE_PATH: fake,
    };
    return {
        tmp, stateHome, home, config, cwd, profiles, sourceId, source, sourceTask,
        transcript, argsFile, stopFile, cleanupSentinel, fake, env,
    };
}

test('copy starts an independent forked task and leaves the source untouched', async (t) => {
    const fixture = setup(t);
    const sourceBytes = fs.readFileSync(fixture.source.paths.taskFile);
    const transcriptBytes = fs.readFileSync(fixture.transcript);
    const sourceToken = fs.readFileSync(fixture.source.paths.hookTokenFile, 'utf8').trim();

    const result = await runCli([
        'copy', fixture.sourceId,
        '--name', 'msc-copy',
        '--prompt', 'continue from source',
    ], fixture.env, fixture.tmp);
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.notEqual(body.taskId, fixture.sourceId);
    assert.deepEqual(body.copyOf, {
        taskId: fixture.sourceId,
        sessionId: SOURCE_SESSION,
    });
    assert.equal(body.attach, `msc attach ${body.taskId}`);
    assert.equal(body.state, 'starting');

    const listed = await runCli(['list', '--json'], fixture.env, fixture.tmp);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(
        JSON.parse(listed.stdout).tasks.find((task) => task.taskId === body.taskId).copyOf,
        body.copyOf,
    );

    const copied = JSON.parse(fs.readFileSync(
        path.join(fixture.stateHome, 'tasks', body.taskId, 'task.json'), 'utf8',
    ));
    assert.deepEqual(copied.copyOf, body.copyOf);
    assert.equal(copied.name, 'msc-copy');
    assert.equal(copied.cwd, fixture.cwd);
    assert.equal(copied.profileId, 'deepseek');
    assert.equal(copied.model, 'deepseek-flash[1m]');
    assert.deepEqual(copied.routing, fixture.sourceTask.routing);
    assert.deepEqual(copied.native, { shortId: 'cafe1234', sessionId: null, pid: null });
    assert.equal(copied.relay, null);
    assert.notEqual(
        fs.readFileSync(path.join(fixture.stateHome, 'tasks', body.taskId, 'hook.token'), 'utf8').trim(),
        sourceToken,
    );

    const args = fs.readFileSync(fixture.argsFile, 'utf8').trim().split('\n');
    assert.equal(args[0], '--bg');
    assert.ok(args.includes('--fork-session'));
    const resume = args.indexOf('--resume');
    assert.equal(args[resume + 1], SOURCE_SESSION);
    assert.equal(args[resume + 2], '--fork-session');
    assert.equal(args.at(-1), 'continue from source');
    assert.equal(args.includes(fixture.sourceId), false);

    assert.deepEqual(fs.readFileSync(fixture.source.paths.taskFile), sourceBytes);
    assert.deepEqual(fs.readFileSync(fixture.transcript), transcriptBytes);
    assert.equal(fs.readFileSync(fixture.source.paths.hookTokenFile, 'utf8').trim(), sourceToken);
    assert.equal(listTaskRoots(fixture.stateHome).length, 2);
});

test('copy fails closed without a source session, trust or fork capability', async (t) => {
    const missing = setup(t);
    const missingTask = JSON.parse(fs.readFileSync(missing.source.paths.taskFile, 'utf8'));
    missingTask.native.sessionId = null;
    writeTask(missing.source.paths.taskFile, missingTask);
    const missingResult = await runCli(['copy', missing.sourceId], missing.env, missing.tmp);
    assert.notEqual(missingResult.status, 0);
    assert.equal(missingResult.stderr.trim(), 'MSC_COPY_SESSION_MISSING');
    assert.equal(listTaskRoots(missing.stateHome).length, 1);

    const untrusted = setup(t, { trust: false });
    const untrustedResult = await runCli(['copy', untrusted.sourceId], untrusted.env, untrusted.tmp);
    assert.notEqual(untrustedResult.status, 0);
    assert.equal(untrustedResult.stderr.trim(), 'MSC_CWD_NOT_TRUSTED');
    assert.equal(listTaskRoots(untrusted.stateHome).length, 1);

    const noFork = setup(t, { help: '--bg attach agents logs stop' });
    const noForkResult = await runCli(['copy', noFork.sourceId], noFork.env, noFork.tmp);
    assert.notEqual(noForkResult.status, 0);
    assert.equal(noForkResult.stderr.trim(), 'unsupported_claude_version');
    assert.equal(listTaskRoots(noFork.stateHome).length, 1);
});

test('a failed copy records a failed task without touching the source', async (t) => {
    const fixture = setup(t, { startExit: 1 });
    const sourceBytes = fs.readFileSync(fixture.source.paths.taskFile);
    const result = await runCli(['copy', fixture.sourceId], fixture.env, fixture.tmp);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.trim(), 'BACKGROUND_START_FAILED');
    const tasks = listTaskRoots(fixture.stateHome);
    assert.equal(tasks.length, 2);
    const copied = tasks.find((item) => item.task.taskId !== fixture.sourceId).task;
    assert.equal(copied.state, 'failed');
    assert.equal(copied.reasonCode, 'BACKGROUND_START_FAILED');
    assert.equal(copied.native.shortId, null);
    assert.deepEqual(fs.readFileSync(fixture.source.paths.taskFile), sourceBytes);
});

test('a post-start snapshot failure stops the new native task', async (t) => {
    const fixture = setup(t, { sabotageTaskFile: true });
    const sourceBytes = fs.readFileSync(fixture.source.paths.taskFile);
    const result = await runCli(['copy', fixture.sourceId], fixture.env, fixture.tmp);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.trim(), 'START_PERSIST_FAILED');
    assert.deepEqual(fs.readFileSync(fixture.stopFile, 'utf8').trim().split('\n'), [
        'stop', 'cafe1234',
    ]);
    assert.equal(listTaskRoots(fixture.stateHome).length, 1);
    assert.equal(fs.existsSync(path.join(fixture.stateHome, 'cleanup')), false);
    assert.deepEqual(fs.readFileSync(fixture.source.paths.taskFile), sourceBytes);
});

test('an unstopped post-start snapshot failure is explicit', async (t) => {
    const fixture = setup(t, { sabotageTaskFile: true, stopExit: 1 });
    const result = await runCli(['copy', fixture.sourceId], fixture.env, fixture.tmp);
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readFileSync(fixture.stopFile, 'utf8').trim().split('\n'), [
        'stop', 'cafe1234',
    ]);
    assert.equal(listTaskRoots(fixture.stateHome).length, 1);
    const cleanupDir = path.join(fixture.stateHome, 'cleanup');
    const cleanupFiles = fs.readdirSync(cleanupDir);
    assert.equal(cleanupFiles.length, 1);
    const cleanupFile = path.join(cleanupDir, cleanupFiles[0]);
    assert.equal(fs.statSync(cleanupFile).mode & 0o777, 0o600);
    const cleanup = JSON.parse(fs.readFileSync(cleanupFile, 'utf8'));
    assert.equal(cleanup.action, 'copy-start-cleanup');
    assert.equal(cleanup.shortId, 'cafe1234');
    assert.equal(cleanup.stopped, false);
    assert.equal(cleanup.code, 'START_PERSIST_FAILED_UNSTOPPED');
    assert.match(cleanup.taskId, /^tsk_[a-f0-9]{32}$/);
    assert.equal(cleanup.profileId, 'deepseek');
    assert.equal(cleanup.configDir, path.join(fixture.stateHome, 'claude-config', 'deepseek'));
    assert.equal(cleanup.cwd, fixture.cwd);
    assert.equal(cleanup.home, fixture.home);
    assert.deepEqual(result.stderr.trim().split('\n'), [
        'START_PERSIST_FAILED_UNSTOPPED',
        `cleanup: msc cleanup ${cleanup.taskId}`,
    ]);

    const cleanupArgs = path.join(fixture.tmp, 'cleanup-args.txt');
    const cleanupConfig = path.join(fixture.tmp, 'cleanup-config.txt');
    const cleanupFake = path.join(fixture.tmp, 'claude-cleanup');
    fs.writeFileSync(cleanupFake, `#!/bin/sh
printf '%s\\n' "$CLAUDE_CONFIG_DIR" > '${cleanupConfig}'
printf '%s\\n' "$@" > '${cleanupArgs}'
exit 0
`, { mode: 0o700 });
    fs.chmodSync(cleanupFake, 0o700);
    const cleanupEnv = { ...fixture.env, MSC_CLAUDE_PATH: cleanupFake };
    const cleaned = await runCli(['cleanup', cleanup.taskId], cleanupEnv, fixture.tmp);
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.deepEqual(JSON.parse(cleaned.stdout), {
        taskId: cleanup.taskId,
        shortId: 'cafe1234',
        stopped: true,
    });
    assert.deepEqual(fs.readFileSync(cleanupArgs, 'utf8').trim().split('\n'), [
        'stop', 'cafe1234',
    ]);
    assert.equal(fs.readFileSync(cleanupConfig, 'utf8').trim(), cleanup.configDir);
    const updated = JSON.parse(fs.readFileSync(cleanupFile, 'utf8'));
    assert.equal(updated.stopped, true);
    assert.match(updated.stoppedAt, /^\d{4}-\d{2}-\d{2}T/);
    const again = await runCli(['cleanup', cleanup.taskId], cleanupEnv, fixture.tmp);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).already, true);
});

test('cleanup record creation refuses a symlinked cleanup directory', async (t) => {
    const fixture = setup(t, { sabotageTaskFile: true, stopExit: 1 });
    const outside = path.join(fixture.tmp, 'outside-cleanup');
    fs.mkdirSync(outside, { recursive: true, mode: 0o755 });
    const cleanupLink = path.join(fixture.stateHome, 'cleanup');
    fs.symlinkSync(outside, cleanupLink);
    const result = await runCli(['copy', fixture.sourceId], fixture.env, fixture.tmp);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.stderr.trim().split('\n'), [
        'START_PERSIST_FAILED_UNSTOPPED',
        `cleanup: task ${fs.readdirSync(path.join(fixture.stateHome, 'tasks'))
            .find((name) => name !== fixture.sourceId)} short cafe1234 config `
        + path.join(fixture.stateHome, 'claude-config', 'deepseek'),
    ]);
    assert.equal(fs.lstatSync(cleanupLink).isSymbolicLink(), true);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(listTaskRoots(fixture.stateHome).length, 1);
});

test('cleanup record creation refuses a symlinked record', async (t) => {
    const fixture = setup(t, {
        sabotageTaskFile: true,
        sabotageCleanupFile: true,
        stopExit: 1,
    });
    const sentinelBytes = fs.readFileSync(fixture.cleanupSentinel);
    const result = await runCli(['copy', fixture.sourceId], fixture.env, fixture.tmp);
    assert.notEqual(result.status, 0);
    const cleanupDir = path.join(fixture.stateHome, 'cleanup');
    const entries = fs.readdirSync(cleanupDir);
    assert.equal(entries.length, 1);
    const recordLink = path.join(cleanupDir, entries[0]);
    assert.equal(fs.lstatSync(recordLink).isSymbolicLink(), true);
    const taskId = path.basename(entries[0], '.json');
    assert.deepEqual(result.stderr.trim().split('\n'), [
        'START_PERSIST_FAILED_UNSTOPPED',
        `cleanup: task ${taskId} short cafe1234 config `
        + path.join(fixture.stateHome, 'claude-config', 'deepseek'),
    ]);
    assert.deepEqual(fs.readFileSync(fixture.cleanupSentinel), sentinelBytes);
    assert.equal(listTaskRoots(fixture.stateHome).length, 1);
});
