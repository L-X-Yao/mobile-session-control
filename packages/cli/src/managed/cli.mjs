#!/usr/bin/env node
// Local msc CLI: start, list, stop and attach managed tasks. It does not call a
// provider by itself; starting with a prompt delegates to Claude Code.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { validateNativeProfiles, readProfileKey, profileProviderEnv } from '../native/profiles.mjs';
import {
    PROFILE_ID_RE,
    TASK_ID_RE,
    addGroupChild,
    createGroup,
    createTaskRoot,
    findGroup,
    isTrustedCwd,
    listGroups,
    listTaskRoots,
    newTaskId,
    newTaskName,
    readTaskRoot,
    resolveStateHome,
    rotateGroupToken,
    setGroupState,
    trustCwd,
    writeTask,
} from './task-root.mjs';
import {
    assertClaudeCapabilities,
    listBackgroundAgents,
    startManagedTask,
    stopManagedTask,
    attachArgs,
} from './native-bg.mjs';
import { writeAuditExport } from './audit-export.mjs';
import { normalizeTaskRouting, routingEnv } from './routing.mjs';

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

const CLEANUP_ACTION = 'copy-start-cleanup';
const SHORT_ID_RE = /^[0-9a-f]{8}$/;
const EXCLUSIVE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT
    | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

function cleanupDir(stateHome, { create = false } = {}) {
    const dir = path.join(stateHome, 'cleanup');
    let stat;
    try {
        stat = fs.lstatSync(dir);
    } catch (error) {
        if (error.code !== 'ENOENT') fail('MSC_CLEANUP_DIR_INVALID');
        if (!create) fail('MSC_CLEANUP_NOT_FOUND');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        stat = fs.lstatSync(dir);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('MSC_CLEANUP_DIR_INVALID');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        fail('MSC_CLEANUP_DIR_OWNER');
    }
    if ((stat.mode & 0o077) !== 0) {
        if (!create) fail('MSC_CLEANUP_DIR_PERMISSIONS');
        fs.chmodSync(dir, 0o700);
    }
    return dir;
}

function writeExclusiveFile(file, text) {
    const fd = fs.openSync(file, EXCLUSIVE_FLAGS, 0o600);
    try {
        const buffer = Buffer.from(text, 'utf8');
        let offset = 0;
        while (offset < buffer.length) {
            offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
        }
        fs.fchmodSync(fd, 0o600);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function writeCleanupRecord(stateHome, record, { exclusive = false } = {}) {
    const dir = cleanupDir(stateHome, { create: true });
    const file = path.join(dir, `${record.taskId}.json`);
    const text = `${JSON.stringify(record, null, 2)}\n`;
    if (exclusive) {
        writeExclusiveFile(file, text);
        return;
    }
    const temp = path.join(
        dir,
        `.${record.taskId}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
    try {
        writeExclusiveFile(temp, text);
        fs.renameSync(temp, file);
    } catch (error) {
        try { fs.unlinkSync(temp); } catch { /* already gone */ }
        throw error;
    }
}

function writeCopyCleanup(stateHome, fields) {
    try {
        writeCleanupRecord(stateHome, {
            version: 1,
            action: CLEANUP_ACTION,
            ...fields,
            stopped: false,
            at: new Date().toISOString(),
        }, { exclusive: true });
        return true;
    } catch {
        // stderr still names the task when the cleanup record cannot persist.
        return false;
    }
}

function readCleanupRecord(stateHome, taskId) {
    if (!TASK_ID_RE.test(taskId)) fail('MSC_CLEANUP_USAGE');
    const dir = cleanupDir(stateHome);
    const file = path.join(dir, `${taskId}.json`);
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch {
        fail('MSC_CLEANUP_NOT_FOUND');
    }
    if (!stat.isFile() || stat.isSymbolicLink()) fail('MSC_CLEANUP_RECORD_INVALID');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        fail('MSC_CLEANUP_RECORD_OWNER');
    }
    if ((stat.mode & 0o077) !== 0) fail('MSC_CLEANUP_RECORD_PERMISSIONS');
    let record;
    try {
        record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        fail('MSC_CLEANUP_RECORD_INVALID');
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)
        || record.version !== 1 || record.action !== CLEANUP_ACTION
        || record.taskId !== taskId
        || typeof record.shortId !== 'string' || !SHORT_ID_RE.test(record.shortId)
        || typeof record.profileId !== 'string' || !PROFILE_ID_RE.test(record.profileId)
        || typeof record.configDir !== 'string' || !path.isAbsolute(record.configDir)
        || typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd)
        || typeof record.home !== 'string' || !path.isAbsolute(record.home)
        || typeof record.stopped !== 'boolean'
        || typeof record.code !== 'string') {
        fail('MSC_CLEANUP_RECORD_INVALID');
    }
    return record;
}

function parseArgs(argv) {
    const options = {};
    const positional = [];
    for (let i = 0; i < argv.length; i += 1) {
        const value = argv[i];
        if (value.startsWith('--')) {
            const key = value.slice(2);
            if (key === 'json' || key === 'help') {
                options[key] = true;
                continue;
            }
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) fail(`MSC_ARG_${key.toUpperCase()}_REQUIRED`);
            options[key] = next;
            i += 1;
        } else {
            positional.push(value);
        }
    }
    return { options, positional };
}

function loadProfiles(file, home) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail('MSC_PROFILES_PATH_INVALID');
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        fail('MSC_PROFILES_INVALID');
    }
    const raw = parsed?.native?.profiles ?? parsed?.profiles;
    const profiles = validateNativeProfiles(raw, { home });
    if (!profiles) fail('MSC_PROFILES_EMPTY');
    return profiles;
}

function resolveClaudePath() {
    const configured = process.env.MSC_CLAUDE_PATH;
    if (configured) {
        if (!path.isAbsolute(configured)) fail('MSC_CLAUDE_PATH_NOT_ABSOLUTE');
        return configured;
    }
    try {
        const found = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
        if (!path.isAbsolute(found)) fail('MSC_CLAUDE_NOT_FOUND');
        return found;
    } catch {
        fail('MSC_CLAUDE_NOT_FOUND');
    }
}

function managedConfigDir(stateHome, profileId) {
    const dir = path.join(stateHome, 'claude-config', profileId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
}

function managedEnv({ stateHome, profile, taskRoot }) {
    const configDir = managedConfigDir(stateHome, profile.id);
    const key = readProfileKey(profile);
    const home = process.env.HOME;
    if (typeof home !== 'string' || !path.isAbsolute(home)) fail('MSC_HOME_INVALID');
    return {
        HOME: home,
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        TMPDIR: taskRoot.tmpDir,
        XDG_STATE_HOME: path.dirname(stateHome),
        CLAUDE_CONFIG_DIR: configDir,
        ...profileProviderEnv(profile, key),
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    };
}

function trustMarker(stateHome, profileId, cwd) {
    const dir = managedConfigDir(stateHome, profileId);
    const file = path.join(dir, '.claude.json');
    let parsed = {};
    if (fs.existsSync(file)) {
        try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { parsed = {}; }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
    parsed.hasCompletedOnboarding = true;
    parsed.projects = parsed.projects && typeof parsed.projects === 'object'
        && !Array.isArray(parsed.projects) ? parsed.projects : {};
    const previous = parsed.projects[cwd] && typeof parsed.projects[cwd] === 'object'
        ? parsed.projects[cwd] : {};
    parsed.projects[cwd] = {
        ...previous,
        hasTrustDialogAccepted: true,
        allowedTools: Array.isArray(previous.allowedTools) ? previous.allowedTools : [],
    };
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
}

function findTask(stateHome, needle) {
    const tasks = listTaskRoots(stateHome);
    const matches = tasks.filter((item) => item.task.taskId === needle || item.task.name === needle);
    if (matches.length === 0) fail('MSC_TASK_NOT_FOUND');
    if (matches.length > 1) fail('MSC_TASK_NAME_AMBIGUOUS');
    return matches[0];
}

function printTask(task, extra = {}) {
    const row = {
        taskId: task.taskId,
        name: task.name,
        state: task.state,
        profile: task.profileId,
        model: task.model,
        cwd: task.cwd,
        shortId: task.native?.shortId ?? null,
        relaySessionId: task.relay?.sessionId ?? null,
        ...(task.routing ? { routing: task.routing } : {}),
        ...(task.copyOf ? { copyOf: task.copyOf } : {}),
        ...extra,
    };
    process.stdout.write(`${JSON.stringify(row)}\n`);
}

function commandStart(stateHome, options) {
    const home = process.env.HOME;
    const profiles = loadProfiles(options.profiles, home);
    const profile = profiles.find((item) => item.id === options.profile);
    if (!profile) fail('MSC_PROFILE_NOT_FOUND');
    const cwd = path.resolve(options.cwd || process.cwd());
    if (!isTrustedCwd(stateHome, profile.id, cwd)) {
        fail('MSC_CWD_NOT_TRUSTED');
    }
    const routing = normalizeTaskRouting({
        model: options.model ?? (options.alias === undefined ? profile.defaultModel : undefined),
        alias: options.alias,
        subagentModel: options['subagent-model'],
        contextSuffix: options['context-suffix'],
    });
    const model = routing.model;
    const claudePath = resolveClaudePath();
    try {
        assertClaudeCapabilities({ claudePath, env: process.env, cwd });
    } catch (error) {
        if (['unsupported_claude_version', 'CLAUDE_VERSION_FAILED', 'CLAUDE_VERSION_INVALID']
            .includes(error.code)) {
            fail('unsupported_claude_version');
        }
        throw error;
    }
    if (options.resume) {
        const resumeEnv = {
            HOME: process.env.HOME,
            PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
            TMPDIR: process.env.TMPDIR || os.tmpdir(),
            CLAUDE_CONFIG_DIR: managedConfigDir(stateHome, profile.id),
        };
        let agents;
        try {
            agents = listBackgroundAgents({ claudePath, env: resumeEnv, cwd });
        } catch {
            fail('MSC_RESUME_CHECK_FAILED');
        }
        if (agents.some((agent) => agent.kind === 'background'
            && agent.sessionId === options.resume)) {
            fail('MSC_RESUME_SESSION_RUNNING');
        }
    }
    const name = options.name || newTaskName();
    const taskId = newTaskId();
    const { paths, task } = createTaskRoot({
        stateHome,
        taskId,
        name,
        cwd,
        profileId: profile.id,
        model,
        profileConfigPath: options.profiles,
    });
    if (routing.alias || routing.subagentModel || routing.contextSuffix) {
        task.routing = {
            alias: routing.alias,
            subagentModel: routing.subagentModel,
            contextSuffix: routing.contextSuffix,
        };
        writeTask(paths.taskFile, task);
    }
    const env = routingEnv(routing, managedEnv({ stateHome, profile, taskRoot: paths }));
    try {
        const started = startManagedTask({
            claudePath,
            env,
            cwd,
            name,
            model,
            settingsPath: paths.hookSettings,
            prompt: options.prompt,
            resumeSessionId: options.resume || null,
        });
        task.native = {
            shortId: started.shortId,
            sessionId: options.resume || null,
            pid: null,
        };
        task.state = 'starting';
        writeTask(paths.taskFile, task);
        printTask(task, { attach: `msc attach ${task.taskId}` });
    } catch (error) {
        task.state = 'failed';
        task.reasonCode = error.code || 'BACKGROUND_START_FAILED';
        task.reasonMessage = 'claude --bg failed';
        writeTask(paths.taskFile, task);
        throw error;
    }
}

function commandCopy(stateHome, options, positional) {
    const sourceRef = positional[0];
    if (!sourceRef) fail('MSC_COPY_USAGE');
    const source = findTask(stateHome, sourceRef);
    const sourceSessionId = source.task.native?.sessionId;
    if (typeof sourceSessionId !== 'string' || sourceSessionId.length === 0) {
        fail('MSC_COPY_SESSION_MISSING');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sourceSessionId)) {
        fail('MSC_COPY_SESSION_INVALID');
    }
    const profiles = loadProfiles(source.task.profileConfigPath, process.env.HOME);
    const profile = profiles.find((item) => item.id === source.task.profileId);
    if (!profile) fail('MSC_PROFILE_NOT_FOUND');
    if (!isTrustedCwd(stateHome, profile.id, source.task.cwd)) {
        fail('MSC_CWD_NOT_TRUSTED');
    }
    const claudePath = resolveClaudePath();
    try {
        assertClaudeCapabilities({
            claudePath,
            env: process.env,
            cwd: source.task.cwd,
            extraCapabilities: ['--fork-session'],
        });
    } catch (error) {
        if (['unsupported_claude_version', 'CLAUDE_VERSION_FAILED', 'CLAUDE_VERSION_INVALID']
            .includes(error.code)) {
            fail('unsupported_claude_version');
        }
        throw error;
    }
    const name = options.name || newTaskName('copy');
    const taskId = newTaskId();
    const { paths, task } = createTaskRoot({
        stateHome,
        taskId,
        name,
        cwd: source.task.cwd,
        profileId: source.task.profileId,
        model: source.task.model,
        profileConfigPath: source.task.profileConfigPath,
    });
    task.copyOf = {
        taskId: source.task.taskId,
        sessionId: sourceSessionId,
    };
    if (source.task.routing) {
        task.routing = { ...source.task.routing };
    }
    writeTask(paths.taskFile, task);
    const env = routingEnv(
        source.task.routing ?? {},
        managedEnv({ stateHome, profile, taskRoot: paths }),
    );
    let started;
    try {
        started = startManagedTask({
            claudePath,
            env,
            cwd: source.task.cwd,
            name,
            model: source.task.model,
            settingsPath: paths.hookSettings,
            prompt: options.prompt,
            resumeSessionId: sourceSessionId,
            forkSession: true,
        });
    } catch (error) {
        task.state = 'failed';
        task.reasonCode = error.code || 'BACKGROUND_START_FAILED';
        task.reasonMessage = 'claude --bg --fork-session failed';
        try {
            writeTask(paths.taskFile, task);
        } catch {
            // The start failed, so there is no native process to stop.
        }
        throw error;
    }
    task.native = {
        shortId: started.shortId,
        sessionId: null,
        pid: null,
    };
    task.state = 'starting';
    try {
        writeTask(paths.taskFile, task);
    } catch (error) {
        // The native process is already running; if the task snapshot cannot
        // be written, stop it so it cannot run untracked.
        let stopped = false;
        try {
            stopManagedTask({
                claudePath,
                env,
                cwd: source.task.cwd,
                shortId: started.shortId,
            });
            stopped = true;
        } catch {
            // The explicit error code below reports that cleanup failed.
        }
        task.state = 'failed';
        task.reasonCode = stopped
            ? 'START_PERSIST_FAILED'
            : 'START_PERSIST_FAILED_UNSTOPPED';
        task.reasonMessage = stopped
            ? 'task snapshot write failed after start; native task stopped'
            : `task snapshot write failed after start; native task ${started.shortId} not stopped`;
        try {
            writeTask(paths.taskFile, task);
        } catch {
            // The task root is unreadable; the error and cleanup record remain.
        }
        let cleanupRecorded = false;
        const configDir = path.join(stateHome, 'claude-config', profile.id);
        if (!stopped) {
            cleanupRecorded = writeCopyCleanup(stateHome, {
                taskId: task.taskId,
                shortId: started.shortId,
                code: task.reasonCode,
                profileId: profile.id,
                configDir,
                cwd: source.task.cwd,
                home: process.env.HOME,
            });
        }
        const failure = new Error(task.reasonCode);
        failure.code = task.reasonCode;
        failure.stopped = stopped;
        failure.cleanup = !stopped;
        failure.cleanupRecorded = cleanupRecorded;
        failure.taskId = task.taskId;
        failure.configDir = configDir;
        failure.shortId = started.shortId;
        throw failure;
    }
    printTask(task, { attach: `msc attach ${task.taskId}` });
}

function commandCleanup(stateHome, positional) {
    const taskId = positional[0];
    if (!taskId) fail('MSC_CLEANUP_USAGE');
    const record = readCleanupRecord(stateHome, taskId);
    if (record.stopped) {
        process.stdout.write(`${JSON.stringify({
            taskId,
            shortId: record.shortId,
            stopped: true,
            already: true,
        })}\n`);
        return;
    }
    const claudePath = resolveClaudePath();
    const env = {
        HOME: record.home,
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        TMPDIR: process.env.TMPDIR || os.tmpdir(),
        XDG_STATE_HOME: path.dirname(stateHome),
        CLAUDE_CONFIG_DIR: record.configDir,
    };
    try {
        stopManagedTask({
            claudePath,
            env,
            cwd: record.cwd,
            shortId: record.shortId,
        });
    } catch {
        fail('MSC_CLEANUP_STOP_FAILED');
    }
    const updated = {
        ...record,
        stopped: true,
        stoppedAt: new Date().toISOString(),
    };
    try {
        writeCleanupRecord(stateHome, updated);
    } catch {
        fail('MSC_CLEANUP_RECORD_UPDATE_FAILED');
    }
    process.stdout.write(`${JSON.stringify({
        taskId,
        shortId: record.shortId,
        stopped: true,
    })}\n`);
}

function commandTrust(stateHome, options) {
    const profiles = loadProfiles(options.profiles, process.env.HOME);
    const profile = profiles.find((item) => item.id === options.profile);
    if (!profile) fail('MSC_PROFILE_NOT_FOUND');
    const cwd = path.resolve(options.cwd || process.cwd());
    trustCwd(stateHome, profile.id, cwd);
    trustMarker(stateHome, profile.id, cwd);
    process.stdout.write(`${JSON.stringify({ trusted: cwd, profile: profile.id })}\n`);
}

function commandList(stateHome, options) {
    const tasks = listTaskRoots(stateHome).map((item) => item.task);
    if (options.json) {
        process.stdout.write(`${JSON.stringify({ tasks })}\n`);
        return;
    }
    for (const task of tasks) printTask(task);
}

async function hookInbox(item) {
    const url = item.task?.relay?.url;
    if (typeof url !== 'string') return [];
    const response = await fetch(`${url}/v1/hooks/inbox`, {
        headers: { authorization: `Bearer ${item.hookToken}` },
    });
    if (!response.ok) return [];
    const body = await response.json().catch(() => null);
    return Array.isArray(body?.requests) ? body.requests : [];
}

async function commandInbox(stateHome, options) {
    const rows = [];
    for (const item of listTaskRoots(stateHome)) {
        for (const request of await hookInbox(item)) {
            rows.push({
                taskId: item.task.taskId,
                name: item.task.name,
                requestId: request.requestId,
                risk: request.risk,
                tool: request.tool,
                detail: request.action?.command || request.tool,
                expiresAt: request.expiresAt,
                allowedActions: request.allowedActions,
            });
        }
    }
    if (options.json) {
        process.stdout.write(`${JSON.stringify({ requests: rows })}\n`);
        return;
    }
    for (const row of rows) {
        process.stdout.write(
            `${row.requestId} ${row.risk} ${row.tool} ${row.name} ${row.expiresAt}\n`,
        );
    }
}

async function commandDecide(stateHome, positional) {
    const requestId = positional[0];
    const decision = positional[1];
    if (!requestId || (decision !== 'allow' && decision !== 'deny')) {
        fail('MSC_DECIDE_USAGE');
    }
    for (const item of listTaskRoots(stateHome)) {
        const request = (await hookInbox(item)).find((entry) => entry.requestId === requestId);
        if (!request) continue;
        const url = item.task.relay.url;
        const response = await fetch(
            `${url}/v1/hooks/requests/${encodeURIComponent(requestId)}/decision`,
            {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${item.hookToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    nonce: request.nonce,
                    actionFingerprint: request.actionFingerprint,
                    decision: decision === 'allow' ? 'allow_once' : 'deny',
                }),
            },
        );
        const body = await response.json().catch(() => null);
        if (!response.ok) fail(`MSC_DECISION_FAILED_${response.status}`);
        process.stdout.write(`${JSON.stringify(body)}\n`);
        return;
    }
    fail('MSC_REQUEST_NOT_FOUND');
}

function commandCwd() {
    try {
        return fs.realpathSync(process.cwd());
    } catch {
        return path.resolve(process.cwd());
    }
}

function groupForCommand(stateHome, options) {
    if (typeof options.group === 'string') return findGroup(stateHome, options.group);
    const cwd = commandCwd();
    const matches = listGroups(stateHome).filter(({ item }) => {
        try {
            return fs.realpathSync(item.task.cwd) === cwd;
        } catch {
            return false;
        }
    });
    if (matches.length === 0) fail('MSC_GROUP_NOT_FOUND');
    if (matches.length > 1) fail('MSC_GROUP_AMBIGUOUS');
    return matches[0];
}

async function groupRequest(item, group, suffix, options = {}) {
    const relay = item.task.relay;
    if (!relay || typeof relay.url !== 'string') fail('MSC_GROUP_RELAY_UNBOUND');
    const response = await fetch(
        `${relay.url}/v1/groups/${group.groupId}${suffix}`,
        {
            ...options,
            headers: {
                authorization: `Bearer ${group.groupToken}`,
                ...(options.body ? { 'content-type': 'application/json' } : {}),
            },
        },
    );
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok) {
        const code = body?.error || `HTTP_${response.status}`;
        fail(`MSC_${String(code).toUpperCase()}`);
    }
    return { status: response.status, body };
}

function printGroup(group) {
    process.stdout.write(`${JSON.stringify({
        groupId: group.groupId,
        parentTaskId: group.parentTaskId,
        projectRoot: group.projectRoot,
        state: group.state,
        revision: group.revision,
        children: group.children,
        timing: group.timing,
    })}\n`);
}

function commandGroupCreate(stateHome, options) {
    if (typeof options.parent !== 'string') fail('MSC_GROUP_PARENT_REQUIRED');
    const created = createGroup(stateHome, { parent: options.parent });
    printGroup(created.group);
}

function commandGroupAddChild(stateHome, positional) {
    const [parent, child] = positional;
    if (!parent || !child) fail('MSC_GROUP_USAGE');
    const added = addGroupChild(stateHome, { parent, child });
    printGroup(added.group);
}

function commandGroupControl(stateHome, sub, positional) {
    const groupId = positional[0];
    if (!groupId) fail('MSC_GROUP_USAGE');
    if (sub === 'rotate') {
        const group = rotateGroupToken(stateHome, groupId);
        process.stdout.write(`${JSON.stringify({
            groupId: group.groupId,
            rotated: true,
            revision: group.revision,
        })}\n`);
        return;
    }
    const state = sub === 'pause' ? 'paused' : (sub === 'resume' ? 'active' : 'closed');
    const group = setGroupState(stateHome, groupId, state);
    printGroup(group);
}

async function commandGroupInbox(stateHome, options) {
    const { group, item } = groupForCommand(stateHome, options);
    const result = await groupRequest(item, group, '/inbox');
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result.body)}\n`);
        return;
    }
    for (const request of result.body.requests || []) {
        process.stdout.write(
            `${request.requestId} ${request.risk} ${request.tool} ${request.childName} `
            + `${request.deadline} ${(request.allowedActions || []).join(',')}\n`,
        );
    }
}

async function commandGroupShow(stateHome, options, positional) {
    const requestId = positional[0];
    if (!requestId) fail('MSC_GROUP_USAGE');
    const { group, item } = groupForCommand(stateHome, options);
    const result = await groupRequest(item, group, '/inbox');
    const request = (result.body.requests || []).find(
        (entry) => entry.requestId === requestId,
    );
    if (!request) fail('MSC_REQUEST_NOT_FOUND');
    process.stdout.write(`${JSON.stringify(request)}\n`);
}

async function commandGroupDecide(stateHome, options, positional) {
    const [requestId, decision] = positional;
    if (!requestId || !['allow', 'deny', 'escalate', 'answer'].includes(decision)) {
        fail('MSC_GROUP_USAGE');
    }
    const { group, item } = groupForCommand(stateHome, options);
    const inbox = await groupRequest(item, group, '/inbox');
    const request = (inbox.body.requests || []).find(
        (entry) => entry.requestId === requestId,
    );
    if (!request) fail('MSC_REQUEST_NOT_FOUND');
    const payload = {
        commandId: `cmd_${crypto.randomUUID()}`,
        decision,
        nonce: request.nonce,
        actionFingerprint: request.actionFingerprint,
        expectedRevision: inbox.body.revision,
    };
    if (typeof options.reason === 'string') payload.reason = options.reason;
    if (decision === 'answer') {
        let answers;
        try {
            answers = JSON.parse(options.answers);
        } catch {
            fail('MSC_GROUP_ANSWERS_INVALID');
        }
        if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
            fail('MSC_GROUP_ANSWERS_INVALID');
        }
        payload.answers = answers;
    }
    const result = await groupRequest(
        item,
        group,
        `/requests/${encodeURIComponent(requestId)}/decision`,
        { method: 'POST', body: JSON.stringify(payload) },
    );
    process.stdout.write(`${JSON.stringify(result.body)}\n`);
}

async function commandGroupStopChild(stateHome, options, positional) {
    const taskId = positional[0];
    if (!taskId) fail('MSC_GROUP_USAGE');
    const { group, item } = groupForCommand(stateHome, options);
    const result = await groupRequest(
        item,
        group,
        `/children/${encodeURIComponent(taskId)}/stop`,
        {
            method: 'POST',
            body: JSON.stringify({ commandId: `cmd_${crypto.randomUUID()}` }),
        },
    );
    process.stdout.write(`${JSON.stringify(result.body)}\n`);
}

function commandGroup(stateHome, positional, options) {
    const [sub, ...args] = positional;
    if (!sub) fail('MSC_GROUP_USAGE');
    if (sub === 'create') return commandGroupCreate(stateHome, options);
    if (sub === 'add-child') return commandGroupAddChild(stateHome, args);
    if (sub === 'pause' || sub === 'resume' || sub === 'close' || sub === 'rotate') {
        return commandGroupControl(stateHome, sub, args);
    }
    if (sub === 'inbox') return commandGroupInbox(stateHome, options);
    if (sub === 'show') return commandGroupShow(stateHome, options, args);
    if (sub === 'decide') return commandGroupDecide(stateHome, options, args);
    if (sub === 'stop-child') return commandGroupStopChild(stateHome, options, args);
    fail('MSC_GROUP_USAGE');
}

function commandStop(stateHome, options, positional) {
    const { task, paths } = findTask(stateHome, positional[0]);
    const profiles = loadProfiles(task.profileConfigPath, process.env.HOME);
    const profile = profiles.find((item) => item.id === task.profileId);
    if (!profile) fail('MSC_PROFILE_NOT_FOUND');
    if (!task.native?.shortId) fail('MSC_NATIVE_SESSION_MISSING');
    const env = managedEnv({ stateHome, profile, taskRoot: paths });
    stopManagedTask({
        claudePath: resolveClaudePath(),
        env,
        cwd: task.cwd,
        shortId: task.native.shortId,
    });
    task.state = 'stopped';
    task.reasonCode = 'stopped_by_user';
    task.reasonMessage = 'Stopped from msc CLI';
    writeTask(paths.taskFile, task);
    printTask(task);
}

async function commandAttach(stateHome, positional) {
    const { task, paths } = findTask(stateHome, positional[0]);
    const profiles = loadProfiles(task.profileConfigPath, process.env.HOME);
    const profile = profiles.find((item) => item.id === task.profileId);
    if (!profile) fail('MSC_PROFILE_NOT_FOUND');
    if (!task.native?.shortId) fail('MSC_NATIVE_SESSION_MISSING');
    const env = managedEnv({ stateHome, profile, taskRoot: paths });
    const presence = () => {
        fs.writeFileSync(paths.presenceFile, `${JSON.stringify({
            taskId: task.taskId,
            pid: process.pid,
            at: new Date().toISOString(),
        })}\n`, { mode: 0o600 });
        fs.chmodSync(paths.presenceFile, 0o600);
    };
    presence();
    const heartbeat = setInterval(presence, 5000);
    heartbeat.unref?.();
    try {
        const child = spawn(resolveClaudePath(), attachArgs(task.native.shortId), {
            env,
            cwd: task.cwd,
            stdio: 'inherit',
        });
        const status = await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code, signal) => resolve(signal ? 1 : code ?? 1));
        });
        if (status !== 0) fail('MSC_ATTACH_FAILED');
    } finally {
        clearInterval(heartbeat);
        try { fs.unlinkSync(paths.presenceFile); } catch { /* already gone */ }
    }
}

function commandAudit(stateHome, positional, options) {
    if (positional[0] !== 'export') fail('MSC_AUDIT_USAGE');
    const result = writeAuditExport({
        stateHome,
        format: options.format || 'json',
        out: options.out || null,
        eventLog: options.events || path.join(stateHome, 'events.jsonl'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

function usage() {
    process.stdout.write(`msc <start|trust|copy|cleanup|list|inbox|decide|stop|attach|group|audit> [options]

start   --profiles <file> --profile <id> [--model <model>|--alias <alias>]
        [--subagent-model <model>] [--context-suffix <[suffix]>]
        [--name <name>] [--cwd <path>] [--resume <sessionId>] [--prompt <text>]
trust   --profiles <file> --profile <id> [--cwd <path>]
copy    <taskId|name> [--name <name>] [--prompt <text>]
cleanup <taskId>
list    [--json]
inbox   [--json]
decide  <requestId> <allow|deny>
stop    <taskId|name>
attach  <taskId|name>
group create --parent <taskId>
group add-child <parentId> <childId>
group inbox [--json] [--group <groupId>]
group show <requestId> [--group <groupId>]
group decide <requestId> allow|deny|escalate|answer [--reason <text>]
             [--answers <json>] [--group <groupId>]
group stop-child <taskId> [--group <groupId>]
group pause|resume|close|rotate <groupId>
audit export [--format json|md] [--out <absolute>] [--events <absolute>]

Managed tasks keep running when the terminal closes. Starting with a prompt
sends a model request; use a fake provider unless a real run was approved.
copy requires a source with a known native session and starts a new task with
a forked session ID; the source task root and transcript are not modified.
cleanup uses the recorded managed CLAUDE_CONFIG_DIR, not the default config.
Group create/add/pause/resume/close/rotate are local computer actions.
`);
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const { options, positional } = parseArgs(rest);
    const stateHome = resolveStateHome();
    if (!command || command === '--help' || options.help) {
        usage();
        return;
    }
    if (command === 'start') return commandStart(stateHome, options);
    if (command === 'trust') return commandTrust(stateHome, options);
    if (command === 'copy') return commandCopy(stateHome, options, positional);
    if (command === 'cleanup') return commandCleanup(stateHome, positional);
    if (command === 'list') return commandList(stateHome, options);
    if (command === 'inbox') return commandInbox(stateHome, options);
    if (command === 'decide') return commandDecide(stateHome, positional);
    if (command === 'stop') return commandStop(stateHome, options, positional);
    if (command === 'attach') return commandAttach(stateHome, positional);
    if (command === 'group') return commandGroup(stateHome, positional, options);
    if (command === 'audit') return commandAudit(stateHome, positional, options);
    fail('MSC_COMMAND_INVALID');
}

main().catch((error) => {
    process.stderr.write(`${error.code || error.message}\n`);
    if (error.cleanup === true && typeof error.shortId === 'string' && error.shortId.length > 0) {
        if (error.cleanupRecorded === true) {
            process.stderr.write(`cleanup: msc cleanup ${error.taskId}\n`);
        } else {
            process.stderr.write(
                `cleanup: task ${error.taskId} short ${error.shortId} config ${error.configDir}\n`,
            );
        }
    }
    process.exitCode = 1;
});
