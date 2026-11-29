// Managed task roots: private registration, trust allowlist and fail-closed
// hook settings. No credentials are stored here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TASK_VERSION = 1;
export const TASK_ID_RE = /^tsk_[a-f0-9]{16,64}$/;
export const PROFILE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const HOOK_MATCHER = 'Bash|Write|Edit|NotebookEdit|AskUserQuestion|mcp__.*';
const HOOK_TIMEOUT_SECONDS = 960;

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

export function resolveStateHome(env = process.env) {
    const configured = env.XDG_STATE_HOME;
    const base = typeof configured === 'string' && configured.length > 0
        ? configured
        : path.join(os.homedir(), '.local', 'state');
    if (!path.isAbsolute(base)) fail('STATE_HOME_NOT_ABSOLUTE');
    return path.join(base, 'msc');
}

function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) fail('TASK_ROOT_NOT_DIRECTORY');
    if (process.getuid && stat.uid !== process.getuid()) fail('TASK_ROOT_OWNER');
    fs.chmodSync(dir, 0o700);
}

function privateFile(file, content) {
    fs.writeFileSync(file, content, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertTaskId(taskId) {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) fail('TASK_ID_INVALID');
}

function assertCwd(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('CWD_NOT_ABSOLUTE');
    let stat;
    try {
        stat = fs.statSync(cwd);
    } catch {
        fail('CWD_NOT_FOUND');
    }
    if (!stat.isDirectory()) fail('CWD_NOT_DIRECTORY');
    return path.resolve(cwd);
}

export function taskPaths(stateHome, taskId) {
    assertTaskId(taskId);
    const root = path.join(stateHome, 'tasks', taskId);
    return {
        root,
        taskFile: path.join(root, 'task.json'),
        hookTokenFile: path.join(root, 'hook.token'),
        hookScript: path.join(root, 'hooks', 'pre-tool-use.mjs'),
        hookSettings: path.join(root, 'hooks', 'settings.json'),
        presenceFile: path.join(root, 'presence.json'),
        logsDir: path.join(root, 'logs'),
        tmpDir: path.join(root, 'tmp'),
    };
}

function hookScript() {
    // The client is copied next to this script at task creation, so a later
    // repository update cannot change a running task's hook behavior.
    return `#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHookMain } from './hook-client.mjs';
const taskRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
process.exit(await runHookMain({ taskRoot }));
`;
}

function hookClientSource() {
    return fs.readFileSync(new URL('./hook-client.mjs', import.meta.url));
}

export function createTaskRoot({
    stateHome,
    taskId,
    name,
    cwd,
    profileId,
    model,
    profileConfigPath,
    now = new Date(),
}) {
    assertTaskId(taskId);
    const resolvedCwd = assertCwd(cwd);
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
        fail('PROFILE_ID_INVALID');
    }
    if (typeof model !== 'string' || model.length === 0) fail('MODEL_INVALID');
    if (typeof name !== 'string' || name.length === 0 || name.length > 120) fail('NAME_INVALID');
    if (typeof profileConfigPath !== 'string' || !path.isAbsolute(profileConfigPath)) {
        fail('PROFILE_CONFIG_NOT_ABSOLUTE');
    }
    if (!path.isAbsolute(stateHome)) fail('STATE_HOME_NOT_ABSOLUTE');

    const paths = taskPaths(stateHome, taskId);
    ensurePrivateDir(path.join(stateHome, 'tasks'));
    ensurePrivateDir(path.join(stateHome, 'claude-config'));
    if (fs.existsSync(paths.root)) fail('TASK_EXISTS');
    ensurePrivateDir(paths.root);
    ensurePrivateDir(path.join(paths.root, 'hooks'));
    ensurePrivateDir(paths.logsDir);
    ensurePrivateDir(paths.tmpDir);

    const createdAt = now.toISOString();
    const task = {
        version: TASK_VERSION,
        taskId,
        name,
        cwd: resolvedCwd,
        profileId,
        model,
        profileConfigPath,
        native: { shortId: null, sessionId: null, pid: null },
        relay: null,
        state: 'starting',
        createdAt,
        updatedAt: createdAt,
    };
    privateFile(paths.taskFile, `${JSON.stringify(task, null, 2)}\n`);
    privateFile(paths.hookTokenFile, `${crypto.randomBytes(32).toString('hex')}\n`);
    privateFile(path.join(paths.root, 'hooks', 'hook-client.mjs'), hookClientSource());
    privateFile(paths.hookScript, hookScript());
    fs.chmodSync(paths.hookScript, 0o700);
    privateFile(paths.hookSettings, `${JSON.stringify({
        hooks: {
            PreToolUse: [{
                matcher: HOOK_MATCHER,
                hooks: [{
                    type: 'command',
                    command: process.execPath,
                    args: [paths.hookScript],
                    timeout: HOOK_TIMEOUT_SECONDS,
                    onFailure: 'block',
                    statusMessage: 'msc waiting for a decision',
                }],
            }],
        },
    }, null, 2)}\n`);
    return { paths, task };
}

export function readTaskRoot(stateHome, taskId) {
    const paths = taskPaths(stateHome, taskId);
    let stat;
    try {
        stat = fs.statSync(paths.root);
    } catch {
        fail('TASK_NOT_FOUND');
    }
    if (!stat.isDirectory()) fail('TASK_ROOT_NOT_DIRECTORY');
    if (process.getuid && stat.uid !== process.getuid()) fail('TASK_ROOT_OWNER');
    if ((stat.mode & 0o077) !== 0) fail('TASK_ROOT_PERMISSIONS');
    const task = readJson(paths.taskFile);
    if (task.version !== TASK_VERSION || task.taskId !== taskId) fail('TASK_FILE_INVALID');
    const hookToken = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(hookToken)) fail('HOOK_TOKEN_INVALID');
    return { paths, task, hookToken };
}

export function writeTask(taskFile, task, now = new Date()) {
    task.updatedAt = now.toISOString();
    privateFile(taskFile, `${JSON.stringify(task, null, 2)}\n`);
}

export function setRelayBinding(taskFile, { url, sessionId }) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        fail('RELAY_URL_INVALID');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('RELAY_URL_INVALID');
    if (parsed.username || parsed.password) fail('RELAY_URL_INVALID');
    if (typeof sessionId !== 'string' || !/^sess_[a-f0-9]{8,64}$/.test(sessionId)) {
        fail('RELAY_SESSION_INVALID');
    }
    const task = readJson(taskFile);
    task.relay = { url: parsed.origin + parsed.pathname.replace(/\/$/, ''), sessionId };
    writeTask(taskFile, task);
    return task.relay;
}

export function listTaskRoots(stateHome) {
    const dir = path.join(stateHome, 'tasks');
    if (!fs.existsSync(dir)) return [];
    const tasks = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !TASK_ID_RE.test(entry.name)) continue;
        try {
            tasks.push(readTaskRoot(stateHome, entry.name));
        } catch {
            // A malformed or foreign root is ignored by the service.
        }
    }
    return tasks;
}

function trustFile(stateHome, profileId) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
        fail('PROFILE_ID_INVALID');
    }
    return path.join(stateHome, 'trust', `${profileId}.json`);
}

export function isTrustedCwd(stateHome, profileId, cwd) {
    const resolved = assertCwd(cwd);
    const file = trustFile(stateHome, profileId);
    if (!fs.existsSync(file)) return false;
    const parsed = readJson(file);
    return parsed.version === TASK_VERSION && Array.isArray(parsed.cwds)
        && parsed.cwds.includes(resolved);
}

export function trustCwd(stateHome, profileId, cwd) {
    const resolved = assertCwd(cwd);
    const file = trustFile(stateHome, profileId);
    ensurePrivateDir(path.dirname(file));
    let cwds = [];
    if (fs.existsSync(file)) {
        const parsed = readJson(file);
        if (parsed.version !== TASK_VERSION || !Array.isArray(parsed.cwds)) {
            fail('TRUST_FILE_INVALID');
        }
        cwds = parsed.cwds.filter((item) => typeof item === 'string');
    }
    if (!cwds.includes(resolved)) cwds.push(resolved);
    privateFile(file, `${JSON.stringify({ version: TASK_VERSION, cwds }, null, 2)}\n`);
    return resolved;
}

export function newTaskId() {
    return `tsk_${crypto.randomBytes(16).toString('hex')}`;
}

export function newTaskName(prefix = 'msc') {
    return `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
}
