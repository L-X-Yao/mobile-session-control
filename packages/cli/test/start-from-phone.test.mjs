// Phone start helper: canonical project revalidation and audit. No real
// Claude process, provider or phone is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    canonicalStartCwd, createPhoneTaskStarter, validStartGoal,
    writeManagedProfilesFile,
} from '../src/managed/start-from-phone.mjs';
import {
    startManagedTaskAsync, stopManagedTaskAsync,
} from '../src/managed/native-bg.mjs';
import { validateNativeProfiles } from '../src/native/profiles.mjs';

const CLI = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), '../src/managed/cli.mjs',
);

function tempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('start goal rejects option-like and control input', () => {
    assert.equal(validStartGoal('  do work  '), 'do work');
    assert.equal(validStartGoal('line one\nline two'), 'line one\nline two');
    assert.equal(validStartGoal(''), null);
    assert.equal(validStartGoal('   '), null);
    assert.equal(validStartGoal('-rm -rf'), null);
    assert.equal(validStartGoal('bad\u0000goal'), null);
    assert.equal(validStartGoal('x'.repeat(2001)), null);
    assert.equal(validStartGoal(123), null);
});

test('starter creates a task root and audits a successful start', async (t) => {
    const stateHome = tempDir(t, 'msc-start-state-');
    const projectDir = tempDir(t, 'msc-start-cwd-');
    const configDir = path.join(stateHome, 'claude-config');
    fs.mkdirSync(configDir, { mode: 0o700 });
    const profileConfigPath = writeManagedProfilesFile(stateHome, [{
        id: 'deepseek',
        label: 'DeepSeek',
        configDir,
        defaultModel: 'm1-demo',
    }]);
    assert.equal(fs.statSync(profileConfigPath).mode & 0o777, 0o600);
    assert.equal(validateNativeProfiles(
        JSON.parse(fs.readFileSync(profileConfigPath, 'utf8')).profiles,
        { home: stateHome },
    ).length, 1);
    const audits = [];
    let started = null;
    const starter = createPhoneTaskStarter({
        stateHome,
        projects: [{
            id: 'proj_a',
            label: 'Project A',
            cwd: canonicalStartCwd(projectDir),
            profileId: 'deepseek',
            model: 'deepseek-flash[1m]',
        }],
        profileConfigPath,
        claudePath: process.execPath,
        envForTask: (task) => ({
            HOME: stateHome,
            CLAUDE_CONFIG_DIR: path.join(stateHome, 'claude-config', task.profileId),
        }),
        startTask: (input) => {
            started = input;
            return { shortId: 'abcd1234' };
        },
        onAudit: (record) => audits.push(record),
        now: () => new Date('2026-11-30T00:00:00.000Z'),
    });
    const result = await starter({ projectId: 'proj_a', goal: '  build it  ' });
    assert.match(result.taskId, /^tsk_[0-9a-f]{32}$/);
    assert.equal(result.state, 'starting');
    assert.equal(started.cwd, fs.realpathSync(projectDir));
    assert.equal(started.prompt, 'build it');
    assert.equal(started.model, 'deepseek-flash[1m]');
    assert.ok(started.settingsPath.endsWith('settings.json'));
    const task = JSON.parse(fs.readFileSync(
        path.join(stateHome, 'tasks', result.taskId, 'task.json'), 'utf8',
    ));
    assert.equal(task.state, 'starting');
    assert.equal(task.native.shortId, 'abcd1234');
    assert.equal(task.profileId, 'deepseek');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].result, 'started');
    assert.equal(audits[0].goalLength, 8);
    assert.equal(audits[0].taskId, result.taskId);
});

test('starter rejects unknown projects, changed cwd and spawn failure', async (t) => {
    const stateHome = tempDir(t, 'msc-start-state-');
    const projectDir = tempDir(t, 'msc-start-cwd-');
    const otherDir = tempDir(t, 'msc-start-other-');
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    const canonical = canonicalStartCwd(projectDir);
    const audits = [];
    const starter = createPhoneTaskStarter({
        stateHome,
        projects: [{
            id: 'proj_a', label: 'A', cwd: canonical,
            profileId: 'deepseek', model: 'model',
        }],
        profileConfigPath,
        claudePath: process.execPath,
        envForTask: () => ({ HOME: stateHome }),
        startTask: () => {
            const error = new Error('BACKGROUND_START_FAILED');
            error.code = 'BACKGROUND_START_FAILED';
            throw error;
        },
        onAudit: (record) => audits.push(record),
    });
    await assert.rejects(
        () => starter({ projectId: 'proj_missing', goal: 'x' }),
        /START_PROJECT_UNKNOWN/,
    );

    // Replace the whitelisted directory with a symlink to another directory.
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.symlinkSync(otherDir, projectDir);
    await assert.rejects(
        () => starter({ projectId: 'proj_a', goal: 'x' }),
        (error) => error.code === 'START_CWD_CHANGED',
    );
    assert.equal(audits.at(-1).reason, 'START_CWD_CHANGED');

    // Restore the canonical path and exercise the spawn failure path.
    fs.unlinkSync(projectDir);
    fs.mkdirSync(projectDir);
    fs.chmodSync(projectDir, 0o700);
    await assert.rejects(
        () => starter({ projectId: 'proj_a', goal: 'x' }),
        /BACKGROUND_START_FAILED/,
    );
    const failed = audits.at(-1);
    assert.equal(failed.result, 'failed');
    assert.equal(failed.reason, 'BACKGROUND_START_FAILED');
    assert.ok(failed.taskId);
});

test('starter stops a spawned task when the post-spawn snapshot cannot be written', async (t) => {
    const stateHome = tempDir(t, 'msc-start-persist-state-');
    const projectDir = tempDir(t, 'msc-start-persist-cwd-');
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    let stoppedShortId = null;
    const audits = [];
    const starter = createPhoneTaskStarter({
        stateHome,
        projects: [{
            id: 'proj_a', label: 'A',
            cwd: canonicalStartCwd(projectDir),
            profileId: 'deepseek', model: 'model',
        }],
        profileConfigPath,
        claudePath: process.execPath,
        envForTask: () => ({ HOME: stateHome }),
        startTask: ({ settingsPath }) => {
            const taskFile = path.join(path.dirname(settingsPath), '..', 'task.json');
            fs.chmodSync(taskFile, 0o400);
            return { shortId: 'abcd1234' };
        },
        stopTask: async ({ shortId }) => { stoppedShortId = shortId; },
        onAudit: (record) => audits.push(record),
    });
    await assert.rejects(
        () => starter({ projectId: 'proj_a', goal: 'x' }),
        (error) => error.code === 'START_PERSIST_FAILED' && error.stopped === true,
    );
    assert.equal(stoppedShortId, 'abcd1234');
    const audit = audits.at(-1);
    assert.equal(audit.reason, 'START_PERSIST_FAILED');
    assert.equal(audit.shortId, 'abcd1234');
    assert.equal(audit.stopped, true);
});

test('async native start yields the event loop and stop uses the async path', async (t) => {
    const dir = tempDir(t, 'msc-start-async-');
    const script = path.join(dir, 'claude');
    fs.writeFileSync(script, '#!/bin/sh\nsleep 0.3\nprintf "backgrounded \\302\\267 abc12345 \\302\\267 demo\\n"\n', {
        mode: 0o755,
    });
    fs.chmodSync(script, 0o755);
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 25);
    try {
        const result = await startManagedTaskAsync({
            claudePath: script,
            env: {},
            cwd: dir,
            name: 'demo',
            model: 'm1-demo',
            settingsPath: path.join(dir, 'settings.json'),
            prompt: 'hello',
        });
        assert.equal(result.shortId, 'abc12345');
    } finally {
        clearInterval(timer);
    }
    assert.ok(ticks >= 3, `event loop blocked, ticks=${ticks}`);

    const stopScript = path.join(dir, 'claude-stop');
    fs.writeFileSync(stopScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(stopScript, 0o755);
    await stopManagedTaskAsync({
        claudePath: stopScript, env: {}, cwd: dir, shortId: 'abc12345',
    });

    // A zero-exit child without a background line must reject, never leave the
    // start promise pending.
    const invalidScript = path.join(dir, 'claude-invalid');
    fs.writeFileSync(invalidScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(invalidScript, 0o755);
    const outcome = await Promise.race([
        startManagedTaskAsync({
            claudePath: invalidScript,
            env: {},
            cwd: dir,
            name: 'demo',
            model: 'm1-demo',
            settingsPath: path.join(dir, 'settings.json'),
            prompt: 'hello',
        }).then(() => 'resolved', (error) => error.code),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 500)),
    ]);
    assert.equal(outcome, 'BACKGROUND_START_INVALID');
});

test('a phone-started task root is usable by the computer CLI stop path', async (t) => {
    const base = tempDir(t, 'msc-start-cli-');
    const stateHome = path.join(base, 'msc');
    fs.mkdirSync(stateHome, { mode: 0o700 });
    const projectDir = tempDir(t, 'msc-start-cli-cwd-');
    const configDir = path.join(stateHome, 'claude-config');
    fs.mkdirSync(configDir, { mode: 0o700 });
    const profilesPath = writeManagedProfilesFile(stateHome, [{
        id: 'deepseek',
        label: 'DeepSeek',
        configDir,
        defaultModel: 'm1-demo',
    }]);
    const starter = createPhoneTaskStarter({
        stateHome,
        projects: [{
            id: 'proj_a',
            label: 'A',
            cwd: canonicalStartCwd(projectDir),
            profileId: 'deepseek',
            model: 'm1-demo',
        }],
        profileConfigPath: profilesPath,
        claudePath: process.execPath,
        envForTask: () => ({ HOME: stateHome }),
        startTask: () => ({ shortId: 'abcd1234' }),
    });
    const started = await starter({ projectId: 'proj_a', goal: 'run tests' });
    const fakeClaude = path.join(base, 'claude');
    fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(fakeClaude, 0o755);
    const stopped = spawnSync(process.execPath, [CLI, 'stop', started.taskId], {
        env: {
            ...process.env,
            HOME: stateHome,
            XDG_STATE_HOME: base,
            MSC_CLAUDE_PATH: fakeClaude,
        },
        encoding: 'utf8',
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.stdout, /"state":"stopped"/);
    const task = JSON.parse(fs.readFileSync(
        path.join(stateHome, 'tasks', started.taskId, 'task.json'), 'utf8',
    ));
    assert.equal(task.state, 'stopped');
});
