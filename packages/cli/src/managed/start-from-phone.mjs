// Start one managed background task from a phone request. The phone never
// supplies a cwd or permission mode: it selects an operator-whitelisted
// project, and this module revalidates that project before spawning.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTaskRoot, writeTask } from './task-root.mjs';
import { startManagedTaskAsync, stopManagedTaskAsync } from './native-bg.mjs';

export const START_PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const MAX_START_GOAL_CHARS = 2000;

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

export function canonicalStartCwd(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('START_CWD_NOT_ABSOLUTE');
    let real;
    try {
        real = fs.realpathSync(cwd);
    } catch {
        fail('START_CWD_NOT_FOUND');
    }
    let stat;
    try {
        stat = fs.statSync(real);
    } catch {
        fail('START_CWD_NOT_FOUND');
    }
    if (!stat.isDirectory()) fail('START_CWD_NOT_DIRECTORY');
    if (path.parse(real).root === real) fail('START_CWD_ROOT');
    return real;
}

export function validStartGoal(value) {
    if (typeof value !== 'string') return null;
    const goal = value.trim();
    if (goal.length === 0 || goal.length > MAX_START_GOAL_CHARS) return null;
    // A positional prompt that starts with '-' could be parsed as an option by
    // the Claude CLI. Control characters are rejected except newline/tab.
    if (goal.startsWith('-')) return null;
    for (const ch of goal) {
        if (ch === '\n' || ch === '\t') continue;
        if (ch.codePointAt(0) < 0x20 || ch.codePointAt(0) === 0x7f) return null;
    }
    return goal;
}

export function writeManagedProfilesFile(stateHome, profiles) {
    if (typeof stateHome !== 'string' || !path.isAbsolute(stateHome)) {
        fail('START_STATE_HOME_INVALID');
    }
    if (!Array.isArray(profiles) || profiles.length === 0) {
        fail('START_PROFILES_INVALID');
    }
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateHome, 0o700);
    const file = path.join(stateHome, 'service-profiles.json');
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ profiles }, null, 2)}\n`, {
        mode: 0o600,
        flag: 'w',
    });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
    fs.chmodSync(file, 0o600);
    return file;
}

export function createPhoneTaskStarter({
    stateHome,
    projects,
    profileConfigPath,
    claudePath,
    envForTask,
    startTask = startManagedTaskAsync,
    stopTask = stopManagedTaskAsync,
    onAudit = () => {},
    now = () => new Date(),
}) {
    if (typeof stateHome !== 'string' || !path.isAbsolute(stateHome)) {
        fail('START_STATE_HOME_INVALID');
    }
    if (typeof profileConfigPath !== 'string' || !path.isAbsolute(profileConfigPath)) {
        fail('START_PROFILE_CONFIG_INVALID');
    }
    if (typeof claudePath !== 'string' || claudePath.length === 0) {
        fail('START_CLAUDE_PATH_INVALID');
    }
    if (typeof envForTask !== 'function') fail('START_ENV_RESOLVER_REQUIRED');
    if (!Array.isArray(projects)) fail('START_PROJECTS_INVALID');
    const byId = new Map();
    for (const project of projects) {
        if (!project || !START_PROJECT_ID_RE.test(project.id || '')) {
            fail('START_PROJECT_INVALID');
        }
        if (byId.has(project.id)) fail('START_PROJECT_DUPLICATE');
        byId.set(project.id, project);
    }

    return async function startFromPhone({ projectId, goal }) {
        if (typeof projectId !== 'string' || !byId.has(projectId)) {
            fail('START_PROJECT_UNKNOWN');
        }
        const project = byId.get(projectId);
        const text = validStartGoal(goal);
        if (text === null) fail('START_GOAL_INVALID');
        let cwd;
        try {
            cwd = canonicalStartCwd(project.cwd);
        } catch (error) {
            onAudit({
                action: 'phone-task-start',
                result: 'rejected',
                projectId,
                reason: error.code || 'START_CWD_INVALID',
                at: now().toISOString(),
            });
            throw error;
        }
        if (cwd !== project.cwd) {
            onAudit({
                action: 'phone-task-start',
                result: 'rejected',
                projectId,
                reason: 'START_CWD_CHANGED',
                at: now().toISOString(),
            });
            fail('START_CWD_CHANGED');
        }
        if (typeof project.model !== 'string' || project.model.length === 0) {
            fail('START_MODEL_REQUIRED');
        }
        const taskId = `tsk_${crypto.randomBytes(16).toString('hex')}`;
        const name = `phone-${project.id}-${taskId.slice(-8)}`.slice(0, 120);
        let paths;
        let task;
        try {
            ({ paths, task } = createTaskRoot({
                stateHome,
                taskId,
                name,
                cwd,
                profileId: project.profileId,
                model: project.model,
                profileConfigPath,
            }));
        } catch (error) {
            onAudit({
                action: 'phone-task-start',
                result: 'failed',
                projectId,
                reason: error.code || error.message,
                at: now().toISOString(),
            });
            throw error;
        }
        const env = envForTask(task);
        let started;
        try {
            started = await startTask({
                claudePath,
                env,
                cwd,
                name,
                model: project.model,
                settingsPath: paths.hookSettings,
                prompt: text,
            });
        } catch (error) {
            task.state = 'failed';
            task.reasonCode = error.code || 'BACKGROUND_START_FAILED';
            task.reasonMessage = 'claude --bg failed';
            try {
                writeTask(paths.taskFile, task, now());
            } catch {
                // The audit below still records the failure.
            }
            onAudit({
                action: 'phone-task-start',
                result: 'failed',
                projectId,
                taskId,
                reason: task.reasonCode,
                at: now().toISOString(),
            });
            throw error;
        }
        task.native = {
            shortId: started.shortId,
            sessionId: null,
            pid: null,
        };
        task.state = 'starting';
        try {
            writeTask(paths.taskFile, task, now());
        } catch (error) {
            // The native process is already running; if the task snapshot
            // cannot be written, stop it so it cannot run untracked.
            let stopped = false;
            try {
                await stopTask({
                    claudePath,
                    env,
                    cwd,
                    shortId: started.shortId,
                });
                stopped = true;
            } catch {
                // The audit records the short id for manual cleanup.
            }
            try {
                task.state = 'failed';
                task.reasonCode = 'START_PERSIST_FAILED';
                task.reasonMessage = 'task snapshot write failed after start';
                writeTask(paths.taskFile, task, now());
            } catch {
                // Still unable to persist; the audit is the durable record.
            }
            onAudit({
                action: 'phone-task-start',
                result: 'failed',
                projectId,
                taskId,
                reason: 'START_PERSIST_FAILED',
                shortId: started.shortId,
                stopped,
                at: now().toISOString(),
            });
            const failure = new Error('START_PERSIST_FAILED');
            failure.code = 'START_PERSIST_FAILED';
            failure.stopped = stopped;
            throw failure;
        }
        onAudit({
            action: 'phone-task-start',
            result: 'started',
            projectId,
            taskId,
            profileId: project.profileId,
            goalLength: text.length,
            at: now().toISOString(),
        });
        return {
            taskId,
            name,
            projectId,
            profileId: project.profileId,
            model: project.model,
            state: 'starting',
        };
    };
}
