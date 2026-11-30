// Phone start helper: canonical project revalidation and audit. No real
// Claude process, provider or phone is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    canonicalStartCwd, createPhoneTaskStarter, validStartGoal,
} from '../src/managed/start-from-phone.mjs';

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
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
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
