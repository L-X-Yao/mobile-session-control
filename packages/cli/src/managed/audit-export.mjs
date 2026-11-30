// Local audit export for managed tasks and groups.
//
// The export is private machine evidence: it is written with mode 0600 under
// the MSC state directory, never includes hook/group/client tokens, and
// redacts credential-shaped values and the operator's home path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listGroups, listTaskRoots, resolveStateHome } from './task-root.mjs';

export const AUDIT_FORMATS = new Set(['json', 'md']);
export const MAX_AUDIT_EVENTS = 10_000;
const MAX_STRING = 64 * 1024;

const SENSITIVE_KEYS = new Set([
    'token', 'tokenhash', 'secret', 'password', 'authorization', 'apikey',
    'privatekey', 'keyfile', 'keyenv', 'grouptoken', 'hooktoken',
    'clienttoken', 'workertoken', 'pairingcode', 'refreshtoken',
    'accesstoken', 'clientsecret', 'statekeyfile', 'nonce', 'cookie',
    'setcookie',
]);
const TOKEN_COUNTERS = new Set([
    'inputtokens', 'outputtokens', 'cachereadinputtokens',
    'cachecreationinputtokens', 'totaltokens',
]);

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

function sensitiveKey(key) {
    const normalized = String(key).replace(/[^a-z0-9]/gi, '').toLowerCase();
    if (TOKEN_COUNTERS.has(normalized)) return false;
    if (SENSITIVE_KEYS.has(normalized)) return true;
    return ['token', 'secret', 'password', 'apikey', 'privatekey', 'keyfile',
        'keyenv', 'pairingcode', 'nonce', 'authorization', 'credential', 'cookie']
        .some((part) => normalized.includes(part));
}

function redactString(value, { home, stateHome }) {
    let text = value;
    if (stateHome) {
        text = text.split(stateHome).join('<state>');
    }
    if (home) {
        text = text.split(home).join('~');
    }
    text = text.replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
    text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]');
    text = text.replace(/\b[a-f0-9]{32,64}\b/gi, '[REDACTED_TOKEN]');
    text = text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
    text = text.replace(/([?&](?:token|key|secret|password)=)[^&\s"']+/gi, '$1[REDACTED]');
    if (text.length > MAX_STRING) {
        text = `${text.slice(0, MAX_STRING)}…[truncated]`;
    }
    return text;
}

export function sanitizeAuditValue(value, context = {}) {
    if (typeof value === 'string') return redactString(value, context);
    if (Array.isArray(value)) return value.map((item) => sanitizeAuditValue(item, context));
    if (value && typeof value === 'object') {
        const output = {};
        for (const [key, item] of Object.entries(value)) {
            if (sensitiveKey(key)) {
                output[key] = '[REDACTED]';
            } else {
                output[key] = sanitizeAuditValue(item, context);
            }
        }
        return output;
    }
    return value;
}

function privateEventLog(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch {
        return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) !== 0
        || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        fail('AUDIT_EVENT_LOG_NOT_PRIVATE');
    }
    return stat;
}

export function readAuditEvents(file) {
    if (!file) return { events: [], skipped: 0, missing: true };
    const stat = privateEventLog(file);
    if (!stat) return { events: [], skipped: 0, missing: true };
    let lines;
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
        fail('AUDIT_EVENT_LOG_UNREADABLE');
    }
    const parsed = [];
    let skipped = 0;
    for (const line of lines) {
        if (line.length === 0) continue;
        try {
            const value = JSON.parse(line);
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                skipped += 1;
                continue;
            }
            parsed.push(value);
        } catch {
            skipped += 1;
        }
    }
    return {
        events: parsed.slice(-MAX_AUDIT_EVENTS),
        skipped,
        missing: false,
        truncated: parsed.length > MAX_AUDIT_EVENTS,
    };
}

function publicTask(item) {
    const task = item.task;
    const result = {
        taskId: task.taskId,
        name: task.name,
        cwd: task.cwd,
        profileId: task.profileId,
        model: task.model,
        state: task.state,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        nativeShortId: task.native?.shortId ?? null,
        relaySessionId: task.relay?.sessionId ?? null,
        group: task.group
            ? { groupId: task.group.groupId, role: task.group.role }
            : null,
    };
    return result;
}

function publicGroup(entry) {
    const group = entry.group;
    return {
        groupId: group.groupId,
        parentTaskId: group.parentTaskId,
        children: group.children.slice(),
        projectRoot: group.projectRoot,
        state: group.state,
        revision: group.revision,
        timing: { ...group.timing },
        createdAt: group.createdAt,
    };
}

export function buildAuditExport({
    stateHome,
    eventLog = null,
    now = new Date(),
    toolVersion = null,
} = {}) {
    const resolved = stateHome || resolveStateHome();
    const home = os.homedir();
    const context = { home, stateHome: resolved };
    const tasks = listTaskRoots(resolved).map(publicTask);
    const groups = listGroups(resolved).map(publicGroup);
    const auditEvents = readAuditEvents(eventLog);
    const warnings = [];
    if (auditEvents.missing) warnings.push('event_log_missing');
    if (auditEvents.truncated) warnings.push('event_log_truncated');
    if (auditEvents.skipped > 0) warnings.push(`event_log_skipped_${auditEvents.skipped}`);
    const data = {
        format: 'msc-audit-export',
        version: 1,
        generatedAt: now.toISOString(),
        tool: { name: 'msc', version: toolVersion },
        source: {
            eventLog: eventLog ? redactString(eventLog, context) : null,
        },
        stats: {
            tasks: tasks.length,
            groups: groups.length,
            events: auditEvents.events.length,
            skippedEventLines: auditEvents.skipped,
        },
        warnings,
        tasks,
        groups,
        events: auditEvents.events,
    };
    return sanitizeAuditValue(data, context);
}

function markdownCell(value) {
    return String(value ?? '')
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, ' ')
        .slice(0, 1000);
}

export function renderAuditMarkdown(data) {
    const lines = [
        '# MSC audit export',
        '',
        `- Generated: ${data.generatedAt}`,
        `- Tool: ${data.tool?.name || 'msc'}${data.tool?.version ? ` ${data.tool.version}` : ''}`,
        `- Tasks: ${data.stats.tasks}`,
        `- Groups: ${data.stats.groups}`,
        `- Events: ${data.stats.events}`,
    ];
    if (data.warnings.length > 0) lines.push(`- Warnings: ${data.warnings.join(', ')}`);
    lines.push('', '## Tasks', '');
    if (data.tasks.length === 0) {
        lines.push('No managed tasks.');
    } else {
        lines.push('| Task | Name | State | Profile | Model | Group | Updated |');
        lines.push('|---|---|---|---|---|---|---|');
        for (const task of data.tasks) {
            lines.push(`| ${markdownCell(task.taskId)} | ${markdownCell(task.name)} | `
                + `${markdownCell(task.state)} | ${markdownCell(task.profileId)} | `
                + `${markdownCell(task.model)} | ${markdownCell(task.group?.groupId || '')} | `
                + `${markdownCell(task.updatedAt)} |`);
        }
    }
    lines.push('', '## Groups', '');
    if (data.groups.length === 0) {
        lines.push('No groups.');
    } else {
        lines.push('| Group | Parent | Children | State | Revision |');
        lines.push('|---|---|---|---|---|');
        for (const group of data.groups) {
            lines.push(`| ${markdownCell(group.groupId)} | ${markdownCell(group.parentTaskId)} | `
                + `${markdownCell(group.children.join(', '))} | ${markdownCell(group.state)} | `
                + `${markdownCell(group.revision)} |`);
        }
    }
    lines.push('', '## Events', '');
    if (data.events.length === 0) {
        lines.push('No event log entries.');
    } else {
        lines.push('| Time | Session | Provider | Event |');
        lines.push('|---|---|---|---|');
        for (const event of data.events) {
            const detail = JSON.stringify(event.event ?? {});
            lines.push(`| ${markdownCell(event.at)} | ${markdownCell(event.sessionId)} | `
                + `${markdownCell(event.provider)} | ${markdownCell(detail)} |`);
        }
    }
    return `${lines.join('\n')}\n`;
}

function insideStateHome(stateHome, target) {
    const relative = path.relative(stateHome, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function nearestExistingAncestor(target) {
    let current = target;
    while (true) {
        try {
            return fs.realpathSync(current);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            const parent = path.dirname(current);
            if (parent === current) fail('AUDIT_OUTPUT_OUTSIDE_STATE');
            current = parent;
        }
    }
}

function prepareOutput(stateHome, out, extension, now) {
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const stateStat = fs.statSync(stateHome);
    if (!stateStat.isDirectory() || (stateStat.mode & 0o077) !== 0) {
        fail('AUDIT_STATE_HOME_PERMISSIONS');
    }
    const realState = fs.realpathSync(stateHome);
    const base = out || path.join(
        realState, 'exports',
        `audit-${now.toISOString().replace(/[:.]/g, '-')}.${extension}`,
    );
    if (!path.isAbsolute(base)) fail('AUDIT_OUTPUT_NOT_ABSOLUTE');
    const target = path.resolve(base);
    if (!insideStateHome(realState, target)) fail('AUDIT_OUTPUT_OUTSIDE_STATE');
    const dir = path.dirname(target);
    if (!insideStateHome(realState, dir)) fail('AUDIT_OUTPUT_OUTSIDE_STATE');
    if (!insideStateHome(realState, nearestExistingAncestor(dir))) {
        fail('AUDIT_OUTPUT_OUTSIDE_STATE');
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const realDir = fs.realpathSync(dir);
    if (!insideStateHome(realState, realDir)) fail('AUDIT_OUTPUT_OUTSIDE_STATE');
    const dirStat = fs.statSync(realDir);
    if (!dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0) {
        fail('AUDIT_OUTPUT_DIRECTORY');
    }
    try {
        const existing = fs.lstatSync(target);
        if (existing.isSymbolicLink()) fail('AUDIT_OUTPUT_SYMLINK');
    } catch (error) {
        if (error.code && error.code.startsWith('AUDIT_')) throw error;
        if (error.code !== 'ENOENT') throw error;
    }
    return target;
}

export function writeAuditExport({
    stateHome,
    format = 'json',
    out = null,
    eventLog = null,
    now = new Date(),
    toolVersion = null,
} = {}) {
    if (!AUDIT_FORMATS.has(format)) fail('AUDIT_FORMAT_INVALID');
    const resolved = stateHome || resolveStateHome();
    const target = prepareOutput(resolved, out, format === 'json' ? 'json' : 'md', now);
    const data = buildAuditExport({ stateHome: resolved, eventLog, now, toolVersion });
    const content = format === 'json'
        ? `${JSON.stringify(data, null, 2)}\n`
        : renderAuditMarkdown(data);
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.writeFileSync(tmp, content, { mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, target);
    } catch (error) {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
        throw error;
    }
    return {
        path: target,
        bytes: Buffer.byteLength(content),
        format,
        redacted: true,
    };
}
