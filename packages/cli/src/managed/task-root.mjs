// Managed task roots: private registration, trust allowlist and fail-closed
// hook settings. No credentials are stored here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TASK_VERSION = 1;
export const TASK_ID_RE = /^tsk_[a-f0-9]{16,64}$/;
export const PROFILE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const GROUP_ID_RE = /^grp_[a-f0-9]{16,64}$/;
const GROUP_TOKEN_RE = /^[a-f0-9]{64}$/;
const HOOK_MATCHER = 'Bash|Write|Edit|NotebookEdit|AskUserQuestion|mcp__.*';
const HOOK_TIMEOUT_SECONDS = 960;
const GROUP_TTL_MS = 990_000;
const GROUP_HOOK_TIMEOUT_MS = 1_200_000;
const FALLBACK_TOTAL_TTL_MS = 900_000;
const FALLBACK_USER_MS = 810_000;
const FALLBACK_HOOK_TIMEOUT_MS = 960_000;
const PARENT_WINDOW_MS = 90_000;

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

// Group child hooks must outlive the 990-second decision TTL. The operator can
// cap the installed Claude hook timeout (MSC_CLAUDE_HOOK_TIMEOUT_CAP_MS); the
// only accepted fallback is the contract's 960-second plan. Anything shorter
// fails closed at group creation instead of silently shortening the window.
export function resolveGroupTiming({
    capMs = Number(process.env.MSC_CLAUDE_HOOK_TIMEOUT_CAP_MS) || GROUP_HOOK_TIMEOUT_MS,
} = {}) {
    if (!Number.isSafeInteger(capMs) || capMs <= 0) fail('GROUP_TIMING_CAP_INVALID');
    if (capMs >= GROUP_HOOK_TIMEOUT_MS) {
        return {
            hookTimeoutMs: GROUP_HOOK_TIMEOUT_MS,
            parentWindowMs: PARENT_WINDOW_MS,
            userWindowMs: GROUP_TTL_MS - PARENT_WINDOW_MS,
            totalTtlMs: GROUP_TTL_MS,
            condition: '1200',
        };
    }
    if (capMs >= FALLBACK_HOOK_TIMEOUT_MS) {
        return {
            hookTimeoutMs: FALLBACK_HOOK_TIMEOUT_MS,
            parentWindowMs: PARENT_WINDOW_MS,
            userWindowMs: FALLBACK_USER_MS,
            totalTtlMs: FALLBACK_TOTAL_TTL_MS,
            condition: '960',
        };
    }
    fail('unsupported_claude_version');
}

export function groupPathForTask(stateHome, taskId) {
    assertTaskId(taskId);
    return path.join(stateHome, 'tasks', taskId, 'group.json');
}

function realPath(target) {
    let current = target;
    const suffix = [];
    while (true) {
        try {
            return path.join(fs.realpathSync(current), ...suffix.reverse());
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return target;
            suffix.push(path.basename(current));
            current = parent;
        }
    }
}

export function pathInsideRoot(root, candidate) {
    let realRoot;
    let realCandidate;
    try {
        realRoot = fs.realpathSync(root);
        realCandidate = fs.realpathSync(candidate);
    } catch {
        return false;
    }
    const relative = path.relative(realRoot, realCandidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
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

function validateGroupTiming(timing) {
    if (!timing || typeof timing !== 'object' || Array.isArray(timing)) return null;
    const keys = ['hookTimeoutMs', 'parentWindowMs', 'userWindowMs', 'totalTtlMs'];
    if (!keys.every((key) => Number.isSafeInteger(timing[key]) && timing[key] > 0)) return null;
    if (timing.parentWindowMs + timing.userWindowMs !== timing.totalTtlMs) return null;
    if (timing.hookTimeoutMs < timing.totalTtlMs + 60_000) return null;
    return {
        hookTimeoutMs: timing.hookTimeoutMs,
        parentWindowMs: timing.parentWindowMs,
        userWindowMs: timing.userWindowMs,
        totalTtlMs: timing.totalTtlMs,
        condition: timing.condition === '960' ? '960' : '1200',
    };
}

function readGroupFile(file) {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch {
        return null;
    }
    if (!stat.isFile()) fail('GROUP_FILE_INVALID');
    if ((stat.mode & 0o077) !== 0) fail('GROUP_FILE_PERMISSIONS');
    let group;
    try {
        group = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        fail('GROUP_FILE_INVALID');
    }
    if (!group || typeof group !== 'object' || Array.isArray(group)
        || group.version !== TASK_VERSION
        || typeof group.groupId !== 'string' || !GROUP_ID_RE.test(group.groupId)
        || typeof group.groupToken !== 'string' || !GROUP_TOKEN_RE.test(group.groupToken)
        || typeof group.parentTaskId !== 'string' || !TASK_ID_RE.test(group.parentTaskId)
        || !Array.isArray(group.children) || group.children.length > 64
        || new Set(group.children).size !== group.children.length
        || group.children.some((child) => typeof child !== 'string' || !TASK_ID_RE.test(child))
        || typeof group.projectRoot !== 'string' || !path.isAbsolute(group.projectRoot)
        || !['active', 'paused', 'closed'].includes(group.state)
        || !Number.isSafeInteger(group.revision) || group.revision < 1
        || typeof group.createdAt !== 'string') {
        fail('GROUP_FILE_INVALID');
    }
    const timing = validateGroupTiming(group.timing);
    if (!timing) fail('GROUP_TIMING_INVALID');
    return { ...group, timing };
}

export function readGroupForTask(stateHome, taskId) {
    return readGroupFile(groupPathForTask(stateHome, taskId));
}

export function listGroups(stateHome) {
    const groups = [];
    for (const item of listTaskRoots(stateHome)) {
        const group = readGroupForTask(stateHome, item.task.taskId);
        if (group && group.parentTaskId === item.task.taskId) groups.push({ group, item });
    }
    return groups;
}

export function findGroup(stateHome, ref) {
    const matches = listGroups(stateHome).filter(({ group, item }) => (
        group.groupId === ref || item.task.taskId === ref || item.task.name === ref
    ));
    if (matches.length === 0) fail('MSC_GROUP_NOT_FOUND');
    if (matches.length > 1) fail('MSC_GROUP_AMBIGUOUS');
    return matches[0];
}

function findTaskRef(stateHome, needle) {
    const matches = listTaskRoots(stateHome)
        .filter((item) => item.task.taskId === needle || item.task.name === needle);
    if (matches.length === 0) fail('MSC_TASK_NOT_FOUND');
    if (matches.length > 1) fail('MSC_TASK_NAME_AMBIGUOUS');
    return matches[0];
}

function writeGroupFile(stateHome, group) {
    const file = groupPathForTask(stateHome, group.parentTaskId);
    privateFile(file, `${JSON.stringify(group, null, 2)}\n`);
    return file;
}

export function createGroup(stateHome, { parent, now = new Date(), timing = null }) {
    const parentItem = findTaskRef(stateHome, parent);
    const task = parentItem.task;
    if (task.group || listGroups(stateHome).some(
        (entry) => entry.group.parentTaskId === task.taskId,
    )) {
        fail('MSC_GROUP_EXISTS');
    }
    if (!task.relay || typeof task.relay.sessionId !== 'string') {
        fail('MSC_GROUP_PARENT_NOT_BOUND');
    }
    const chosen = validateGroupTiming(timing || resolveGroupTiming());
    if (!chosen) fail('GROUP_TIMING_INVALID');
    const group = {
        version: TASK_VERSION,
        groupId: `grp_${crypto.randomBytes(16).toString('hex')}`,
        groupToken: crypto.randomBytes(32).toString('hex'),
        parentTaskId: task.taskId,
        children: [],
        projectRoot: realPath(task.cwd),
        state: 'active',
        revision: 1,
        timing: chosen,
        createdAt: now.toISOString(),
    };
    task.group = { groupId: group.groupId, role: 'parent' };
    task.groupTiming = chosen;
    writeGroupFile(stateHome, group);
    writeTask(parentItem.paths.taskFile, task, now);
    return { group, parent: parentItem };
}

function updateGroupChildTask(stateHome, childItem, group, timing, now) {
    const { task, paths } = childItem;
    task.group = {
        groupId: group.groupId,
        role: 'child',
        hookTimeoutMs: timing.hookTimeoutMs,
        ttlMs: timing.totalTtlMs,
    };
    task.hookTimeoutMs = timing.hookTimeoutMs;
    writeTask(paths.taskFile, task, now);
    // A running Claude session may keep the old settings in memory; the task
    // record still carries the contracted timing for the next start.
    let settings;
    try {
        settings = JSON.parse(fs.readFileSync(paths.hookSettings, 'utf8'));
    } catch {
        fail('HOOK_SETTINGS_INVALID');
    }
    const hook = settings?.hooks?.PreToolUse?.[0]?.hooks?.[0];
    if (!hook) fail('HOOK_SETTINGS_INVALID');
    hook.timeout = Math.ceil(timing.hookTimeoutMs / 1000);
    privateFile(paths.hookSettings, `${JSON.stringify(settings, null, 2)}\n`);
    privateFile(path.join(paths.root, 'hooks', 'hook-client.mjs'), hookClientSource());
}

export function addGroupChild(stateHome, { parent, child, now = new Date() }) {
    const { group, item: parentItem } = findGroup(stateHome, parent);
    if (group.state !== 'active') fail('MSC_GROUP_NOT_ACTIVE');
    const childItem = findTaskRef(stateHome, child);
    const childTask = childItem.task;
    if (childTask.taskId === group.parentTaskId) fail('MSC_GROUP_SELF_CHILD');
    if (childTask.native?.shortId && childTask.state !== 'stopped') {
        // Only a task the registry has already observed as stopped is safe:
        // `completed`/`failed` can still have a live background agent that
        // keeps its old 960-second hook settings in memory. Refuse rather than
        // run a 990-second TTL against a 960-second hook.
        fail('MSC_GROUP_CHILD_RUNNING_RESTART');
    }
    if (group.children.includes(childTask.taskId)) fail('MSC_GROUP_CHILD_EXISTS');
    if (childTask.group) fail('MSC_GROUP_CHILD_BOUND');
    const other = listGroups(stateHome).find(
        (entry) => entry.group.groupId !== group.groupId
            && entry.group.children.includes(childTask.taskId),
    );
    if (other) fail('MSC_GROUP_CHILD_BOUND');
    if (!childTask.relay || typeof childTask.relay.sessionId !== 'string'
        || !parentItem.task.relay) {
        fail('MSC_GROUP_CHILD_NOT_BOUND');
    }
    if (childTask.relay.url !== parentItem.task.relay.url) {
        fail('MSC_GROUP_RELAY_MISMATCH');
    }
    if (!pathInsideRoot(group.projectRoot, childTask.cwd)) {
        fail('MSC_GROUP_CHILD_OUTSIDE_ROOT');
    }
    group.children.push(childTask.taskId);
    group.revision += 1;
    writeGroupFile(stateHome, group);
    updateGroupChildTask(stateHome, childItem, group, group.timing, now);
    return { group, child: childItem };
}

export function setGroupState(stateHome, groupId, state, { now = new Date() } = {}) {
    const { group } = findGroup(stateHome, groupId);
    if (state === 'paused' && group.state !== 'active') fail('MSC_GROUP_STATE_INVALID');
    if (state === 'active' && group.state !== 'paused') fail('MSC_GROUP_STATE_INVALID');
    if (state === 'closed' && group.state === 'closed') fail('MSC_GROUP_STATE_INVALID');
    if (!['active', 'paused', 'closed'].includes(state)) fail('MSC_GROUP_STATE_INVALID');
    group.state = state;
    group.revision += 1;
    group.updatedAt = now.toISOString();
    writeGroupFile(stateHome, group);
    return group;
}

export function rotateGroupToken(stateHome, groupId, { now = new Date() } = {}) {
    const { group } = findGroup(stateHome, groupId);
    if (group.state === 'closed') fail('MSC_GROUP_STATE_INVALID');
    group.groupToken = crypto.randomBytes(32).toString('hex');
    group.revision += 1;
    group.updatedAt = now.toISOString();
    writeGroupFile(stateHome, group);
    return group;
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
