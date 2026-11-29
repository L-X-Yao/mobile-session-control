// Task-group state for managed tasks.
//
// A group links one parent managed task to child managed tasks. The relay
// stores only the SHA-256 of the parent group token; the raw token lives in the
// parent task root's group.json (0600). Group state changes come from the local
// computer CLI through the managed registry, and parent decisions arrive on the
// group-token channel.
import crypto from 'node:crypto';

export const GROUP_ID_RE = /^grp_[a-f0-9]{16,64}$/;
export const GROUP_TOKEN_RE = /^[a-f0-9]{64}$/;
export const TASK_ID_RE = /^tsk_[a-f0-9]{16,64}$/;
export const GROUP_STATES = new Set(['active', 'paused', 'closed']);
export const DEFAULT_GROUP_TIMING = {
    hookTimeoutMs: 1_200_000,
    parentWindowMs: 90_000,
    userWindowMs: 900_000,
    totalTtlMs: 990_000,
};
const MAX_AUDIT = 200;
const MAX_COMMANDS = 100;
const MAX_SUMMARIES = 5;

function fail(code, status = 400) {
    const error = new Error(code);
    error.code = code;
    error.status = status;
    throw error;
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

export function groupPayloadHash(body) {
    const copy = { ...body };
    delete copy.commandId;
    return crypto.createHash('sha256').update(canonical(copy), 'utf8').digest('hex');
}

function validTiming(timing) {
    if (!timing || typeof timing !== 'object' || Array.isArray(timing)) return null;
    const values = ['hookTimeoutMs', 'parentWindowMs', 'userWindowMs', 'totalTtlMs']
        .map((key) => timing[key]);
    if (!values.every((value) => Number.isSafeInteger(value) && value > 0)) return null;
    if (timing.parentWindowMs + timing.userWindowMs !== timing.totalTtlMs) return null;
    if (timing.hookTimeoutMs < timing.totalTtlMs + 1000) return null;
    return {
        hookTimeoutMs: timing.hookTimeoutMs,
        parentWindowMs: timing.parentWindowMs,
        userWindowMs: timing.userWindowMs,
        totalTtlMs: timing.totalTtlMs,
    };
}

export function normalizeGroupTiming(timing, fallback = DEFAULT_GROUP_TIMING) {
    if (timing === undefined || timing === null) return { ...fallback };
    const normalized = validTiming(timing);
    if (!normalized) fail('invalid_group_timing');
    return normalized;
}

export class GroupStore {
    constructor({
        now = Date.now,
        timing = DEFAULT_GROUP_TIMING,
        burstLimit = 20,
        burstWindowMs = 10 * 60 * 1000,
        quietMs = 10 * 60 * 1000,
    } = {}) {
        if (!Number.isSafeInteger(burstLimit) || burstLimit <= 0) fail('INVALID_BURST_LIMIT');
        if (!Number.isSafeInteger(burstWindowMs) || burstWindowMs <= 0) {
            fail('INVALID_BURST_WINDOW');
        }
        if (!Number.isSafeInteger(quietMs) || quietMs <= 0) fail('INVALID_QUIET_WINDOW');
        this.now = now;
        this.timing = normalizeGroupTiming(timing);
        this.burstLimit = burstLimit;
        this.burstWindowMs = burstWindowMs;
        this.quietMs = quietMs;
        this.groups = new Map();
        this.byTokenHash = new Map();
        this.summaries = new Map();
    }

    register({
        groupId,
        tokenHash,
        parentTaskId,
        parentSessionId,
        projectRoot,
        children,
        state,
        revision,
        timing,
    }) {
        if (typeof groupId !== 'string' || !GROUP_ID_RE.test(groupId)) {
            fail('group_id_invalid');
        }
        if (typeof tokenHash !== 'string' || !GROUP_TOKEN_RE.test(tokenHash)) {
            fail('group_token_invalid');
        }
        if (typeof parentTaskId !== 'string' || !TASK_ID_RE.test(parentTaskId)) {
            fail('group_parent_invalid');
        }
        if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) {
            fail('group_parent_invalid');
        }
        if (typeof projectRoot !== 'string' || !projectRoot.startsWith('/')) {
            fail('group_root_invalid');
        }
        if (!Array.isArray(children) || children.length > 64) fail('group_children_invalid');
        const normalizedChildren = [];
        const seen = new Set();
        for (const child of children) {
            if (!child || typeof child !== 'object'
                || typeof child.taskId !== 'string' || !TASK_ID_RE.test(child.taskId)
                || typeof child.sessionId !== 'string' || child.sessionId.length === 0) {
                fail('group_children_invalid');
            }
            if (seen.has(child.taskId) || child.taskId === parentTaskId) {
                fail('group_children_invalid');
            }
            seen.add(child.taskId);
            normalizedChildren.push({ taskId: child.taskId, sessionId: child.sessionId });
        }
        if (!GROUP_STATES.has(state)) fail('group_state_invalid');
        if (!Number.isSafeInteger(revision) || revision < 1) fail('group_revision_invalid');
        const pinned = normalizeGroupTiming(timing, this.timing);

        const existing = this.groups.get(groupId);
        if (existing && (existing.parentTaskId !== parentTaskId
            || existing.parentSessionId !== parentSessionId)) {
            fail('group_parent_mismatch');
        }
        const conflicting = this.byTokenHash.get(tokenHash);
        if (conflicting && conflicting.groupId !== groupId) fail('group_token_collision');

        const at = new Date(this.now()).toISOString();
        const group = existing || {
            groupId,
            parentTaskId,
            parentSessionId,
            projectRoot,
            children: [],
            tokenHash,
            state,
            revision,
            timing: pinned,
            createdAt: at,
            burst: { count: 0, windowStart: this.now(), lastRequestAt: 0, frozenUntil: 0 },
            commands: new Map(),
            audit: [],
            parentDenies: [],
            denySummaryAt: 0,
        };
        if (existing) this.byTokenHash.delete(existing.tokenHash);
        group.tokenHash = tokenHash;
        group.projectRoot = projectRoot;
        group.children = normalizedChildren;
        group.state = state;
        group.revision = revision;
        group.timing = pinned;
        group.updatedAt = at;
        this.groups.set(groupId, group);
        this.byTokenHash.set(tokenHash, group);
        return group;
    }

    authenticate(token) {
        if (typeof token !== 'string' || !GROUP_TOKEN_RE.test(token)) {
            fail('group_auth_failed', 401);
        }
        const group = this.byTokenHash.get(hashToken(token));
        if (!group) fail('group_auth_failed', 401);
        return group;
    }

    get(groupId) {
        return this.groups.get(groupId) || null;
    }

    list() {
        return [...this.groups.values()];
    }

    findByChildSession(sessionId) {
        for (const group of this.groups.values()) {
            if (group.children.some((child) => child.sessionId === sessionId)) return group;
        }
        return null;
    }

    findByChildTask(taskId) {
        for (const group of this.groups.values()) {
            if (group.children.some((child) => child.taskId === taskId)) return group;
        }
        return null;
    }

    setState(groupId, state, revision) {
        const group = this.groups.get(groupId);
        if (!group) fail('group_not_found', 404);
        if (!GROUP_STATES.has(state)) fail('group_state_invalid');
        group.state = state;
        if (Number.isSafeInteger(revision) && revision >= 1) group.revision = revision;
        group.updatedAt = new Date(this.now()).toISOString();
        return group;
    }

    noteRequest(groupId) {
        const group = this.groups.get(groupId);
        if (!group) return { frozen: false, until: null };
        const at = this.now();
        const burst = group.burst;
        if (at - burst.windowStart >= this.burstWindowMs) {
            burst.windowStart = at;
            burst.count = 0;
        }
        burst.count += 1;
        burst.lastRequestAt = at;
        const wasFrozen = at < burst.frozenUntil;
        // Every new request while over the limit restarts the quiet window.
        if (burst.count > this.burstLimit) {
            burst.frozenUntil = at + this.quietMs;
        }
        return {
            frozen: at < burst.frozenUntil,
            started: !wasFrozen && at < burst.frozenUntil,
            until: burst.frozenUntil ? new Date(burst.frozenUntil).toISOString() : null,
        };
    }

    burstState(groupId) {
        const group = this.groups.get(groupId);
        if (!group) return { approvalBurstFrozen: false, until: null };
        return {
            approvalBurstFrozen: this.now() < group.burst.frozenUntil,
            until: group.burst.frozenUntil
                ? new Date(group.burst.frozenUntil).toISOString() : null,
        };
    }

    clearBurst(groupId) {
        const group = this.groups.get(groupId);
        if (!group) return;
        group.burst = {
            count: 0,
            windowStart: this.now(),
            lastRequestAt: this.now(),
            frozenUntil: 0,
        };
    }

    audit(groupId, entry) {
        const group = this.groups.get(groupId);
        if (!group) return;
        group.audit.push({ at: new Date(this.now()).toISOString(), ...entry });
        if (group.audit.length > MAX_AUDIT) {
            group.audit.splice(0, group.audit.length - MAX_AUDIT);
        }
    }

    auditForRequest(groupId, requestId, limit = 20) {
        const group = this.groups.get(groupId);
        if (!group) return [];
        return group.audit.filter((entry) => entry.requestId === requestId).slice(-limit);
    }

    noteParentDeny(groupId) {
        const group = this.groups.get(groupId);
        if (!group) return null;
        const at = this.now();
        const cutoff = at - 10 * 60 * 1000;
        group.parentDenies = group.parentDenies.filter((value) => value >= cutoff);
        group.parentDenies.push(at);
        if (group.parentDenies.length < 3) return null;
        if (group.denySummaryAt && at - group.denySummaryAt < 10 * 60 * 1000) return null;
        group.denySummaryAt = at;
        const summary = {
            itemId: `grpsum_${group.groupId}_${at}`,
            kind: 'summary',
            groupId: group.groupId,
            parentTaskId: group.parentTaskId,
            status: 'event',
            createdAt: new Date(at).toISOString(),
            payload: {
                summary: 'parent_denied_three_times',
                count: group.parentDenies.length,
            },
        };
        const list = this.summaries.get(groupId) || [];
        list.push(summary);
        if (list.length > MAX_SUMMARIES) list.splice(0, list.length - MAX_SUMMARIES);
        this.summaries.set(groupId, list);
        return summary;
    }

    summariesFor(groupId) {
        return (this.summaries.get(groupId) || []).slice();
    }

    command(groupId, commandId) {
        const group = this.groups.get(groupId);
        if (!group) return null;
        return group.commands.get(commandId) || null;
    }

    beginCommand(groupId, commandId, hash, result = null) {
        const group = this.groups.get(groupId);
        if (!group) fail('group_not_found', 404);
        const existing = group.commands.get(commandId);
        if (existing) return existing;
        const entry = {
            commandId,
            hash,
            status: 'accepted',
            result: null,
            at: new Date(this.now()).toISOString(),
        };
        group.commands.set(commandId, entry);
        if (group.commands.size > MAX_COMMANDS) {
            group.commands.delete(group.commands.keys().next().value);
        }
        return entry;
    }

    setCommandStatus(groupId, commandId, status, result = null) {
        const group = this.groups.get(groupId);
        if (!group) return null;
        const entry = group.commands.get(commandId);
        if (!entry) return null;
        entry.status = status;
        if (result !== null) {
            entry.result = result && typeof result === 'object' && !Array.isArray(result)
                ? result : { error: String(result) };
        }
        entry.updatedAt = new Date(this.now()).toISOString();
        return entry;
    }

    markCommandExecuted(groupId, commandId) {
        return this.setCommandStatus(groupId, commandId, 'executed');
    }

    lastCommand(groupId) {
        const group = this.groups.get(groupId);
        if (!group) return null;
        let last = null;
        for (const command of group.commands.values()) {
            if (!last || command.at >= last.at) last = command;
        }
        return last ? { ...last } : null;
    }

    summary(group, { includeAudit = true } = {}) {
        if (!group) return null;
        return {
            groupId: group.groupId,
            parentTaskId: group.parentTaskId,
            parentSessionId: group.parentSessionId,
            childTaskIds: group.children.map((child) => child.taskId),
            children: group.children.map((child) => ({ ...child })),
            projectRoot: group.projectRoot,
            state: group.state,
            revision: group.revision,
            timing: { ...group.timing },
            burst: this.burstState(group.groupId),
            lastCommand: this.lastCommand(group.groupId),
            createdAt: group.createdAt,
            updatedAt: group.updatedAt,
            audit: includeAudit ? group.audit.slice(-20) : undefined,
        };
    }

    serialize() {
        return {
            version: 1,
            groups: [...this.groups.values()].map((group) => ({
                groupId: group.groupId,
                tokenHash: group.tokenHash,
                parentTaskId: group.parentTaskId,
                parentSessionId: group.parentSessionId,
                projectRoot: group.projectRoot,
                children: group.children.map((child) => ({ ...child })),
                state: group.state,
                revision: group.revision,
                timing: { ...group.timing },
                createdAt: group.createdAt,
                updatedAt: group.updatedAt,
                burst: { ...group.burst },
                commands: [...group.commands.values()].map((command) => ({
                    ...command,
                    result: command.result === null ? null : command.result,
                })),
                audit: group.audit.map((entry) => ({ ...entry })),
                parentDenies: group.parentDenies.slice(),
                denySummaryAt: group.denySummaryAt,
            })),
            summaries: [...this.summaries.entries()].map(([groupId, items]) => ({
                groupId, items: items.map((item) => ({ ...item })),
            })),
        };
    }

    load(data) {
        if (data === undefined || data === null) return this;
        if (!data || data.version !== 1 || !Array.isArray(data.groups)
            || !Array.isArray(data.summaries)) {
            fail('GROUP_STATE_INVALID');
        }
        const groups = new Map();
        const byTokenHash = new Map();
        for (const raw of data.groups) {
            if (!raw || typeof raw !== 'object'
                || typeof raw.groupId !== 'string' || !GROUP_ID_RE.test(raw.groupId)
                || typeof raw.tokenHash !== 'string' || !GROUP_TOKEN_RE.test(raw.tokenHash)
                || typeof raw.parentTaskId !== 'string' || !TASK_ID_RE.test(raw.parentTaskId)
                || typeof raw.parentSessionId !== 'string' || !raw.parentSessionId
                || typeof raw.projectRoot !== 'string' || !raw.projectRoot.startsWith('/')
                || !Array.isArray(raw.children)
                || !GROUP_STATES.has(raw.state)
                || !Number.isSafeInteger(raw.revision) || raw.revision < 1
                || !raw.burst || !Array.isArray(raw.audit)
                || !Array.isArray(raw.commands)) {
                fail('GROUP_STATE_INVALID');
            }
            const childIds = new Set();
            for (const child of raw.children) {
                if (!child || typeof child !== 'object'
                    || typeof child.taskId !== 'string' || !TASK_ID_RE.test(child.taskId)
                    || typeof child.sessionId !== 'string' || child.sessionId.length === 0
                    || childIds.has(child.taskId)) {
                    fail('GROUP_STATE_INVALID');
                }
                childIds.add(child.taskId);
            }
            if (!Number.isSafeInteger(raw.burst.count) || raw.burst.count < 0
                || !Number.isSafeInteger(raw.burst.windowStart)
                || !Number.isSafeInteger(raw.burst.lastRequestAt)
                || !Number.isSafeInteger(raw.burst.frozenUntil)) {
                fail('GROUP_STATE_INVALID');
            }
            if (raw.audit.some((entry) => !entry || typeof entry !== 'object'
                || typeof entry.type !== 'string')) {
                fail('GROUP_STATE_INVALID');
            }
            const timing = validTiming(raw.timing);
            if (!timing) fail('GROUP_STATE_INVALID');
            const group = {
                groupId: raw.groupId,
                tokenHash: raw.tokenHash,
                parentTaskId: raw.parentTaskId,
                parentSessionId: raw.parentSessionId,
                projectRoot: raw.projectRoot,
                children: raw.children.map((child) => ({ ...child })),
                state: raw.state,
                revision: raw.revision,
                timing,
                createdAt: raw.createdAt,
                updatedAt: raw.updatedAt,
                burst: { ...raw.burst },
                commands: new Map(),
                audit: raw.audit.map((entry) => ({ ...entry })),
                parentDenies: Array.isArray(raw.parentDenies)
                    ? raw.parentDenies.filter((value) => Number.isFinite(value)) : [],
                denySummaryAt: Number.isFinite(raw.denySummaryAt) ? raw.denySummaryAt : 0,
            };
            if (byTokenHash.has(group.tokenHash)) fail('GROUP_STATE_INVALID');
            for (const command of raw.commands) {
                if (!command || typeof command.commandId !== 'string'
                    || !command.commandId || typeof command.hash !== 'string'
                    || typeof command.status !== 'string'
                    || (command.result !== null
                        && (typeof command.result !== 'object'
                            || Array.isArray(command.result)))) {
                    fail('GROUP_STATE_INVALID');
                }
                group.commands.set(command.commandId, { ...command });
            }
            groups.set(group.groupId, group);
            byTokenHash.set(group.tokenHash, group);
        }
        const summaries = new Map();
        for (const entry of data.summaries) {
            if (!entry || typeof entry.groupId !== 'string' || !Array.isArray(entry.items)) {
                fail('GROUP_STATE_INVALID');
            }
            summaries.set(entry.groupId, entry.items.map((item) => ({ ...item })));
        }
        this.groups = groups;
        this.byTokenHash = byTokenHash;
        this.summaries = summaries;
        return this;
    }
}
