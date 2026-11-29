// Managed-task hook decision store.
//
// This module is transport-neutral: the relay routes in relay.mjs adapt HTTP
// to these methods. Hook tokens are stored as hashes, decisions are single-use,
// and no path auto-approves on timeout.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_BURST_LIMIT = 10;
export const DEFAULT_BURST_WINDOW_MS = 10 * 60 * 1000;
export const MAX_ACTION_BYTES = 64 * 1024;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const REQUEST_ID_RE = /^dec_[a-f0-9]{16,64}$/;
const SHORT_ID_RE = /^[a-z0-9_-]{1,128}$/i;
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);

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

export function actionFingerprint({ sessionId, toolUseId, tool, action, nonce }) {
    const material = canonical({ sessionId, toolUseId, tool, action, nonce });
    return `sha256:${crypto.createHash('sha256').update(material, 'utf8').digest('hex')}`;
}

function realPath(target) {
    let current = target;
    const suffix = [];
    while (true) {
        try {
            const resolved = fs.realpathSync(current);
            return path.join(resolved, ...suffix.reverse());
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return target;
            suffix.push(path.basename(current));
            current = parent;
        }
    }
}

function pathInside(cwd, candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const root = realPath(path.resolve(cwd));
    const target = realPath(path.resolve(cwd, candidate));
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function actionPath(action) {
    if (!action || typeof action !== 'object') return null;
    for (const key of ['file_path', 'path', 'notebook_path']) {
        if (typeof action[key] === 'string') return action[key];
    }
    return null;
}

const READ_ONLY_BASH = new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'rg']);
const WRITE_BASH = new Set(['touch', 'mkdir']);
const TEST_BASH = new Set(['npm test', 'npm run test', 'npm run lint', 'pytest', 'cargo test']);
const GIT_READ = new Set(['status', 'diff', 'log', 'show']);
const SHELL_META = /[|;&<>`$\\\n\r*?\[\]{}()!~]/;

function tokenizeBash(command) {
    const tokens = [];
    let current = '';
    let quote = null;
    for (const ch of command) {
        if (quote) {
            if (ch === quote) quote = null;
            else current += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (/\s/.test(ch)) {
            if (current) {
                tokens.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (quote) return null;
    if (current) tokens.push(current);
    return tokens;
}

const SAFE_OPTIONS = {
    ls: /^-[alhrtS1]+$/,
    cat: /^-[nbsAvET]+$/,
    wc: /^-[lwc]+$/,
    grep: /^-[nivclwEFrR]+$/,
    rg: /^-[nivclwFS]+$/,
};
const SAFE_GIT_OPTIONS = new Set([
    '--stat', '--oneline', '--porcelain', '--short', '--name-only',
    '--name-status', '--no-color', '--no-ext-diff', '--no-textconv', '--',
]);

function allPathsInside(cwd, tokens, start = 0) {
    for (const token of tokens.slice(start)) {
        if (token.startsWith('-')) continue;
        if (!pathInside(cwd, token)) return false;
    }
    return true;
}

function optionsInside(name, tokens) {
    for (const token of tokens.slice(1)) {
        if (!token.startsWith('-')) continue;
        if (name === 'git') {
            if (/^-\d+$/.test(token)) continue;
            if (SAFE_GIT_OPTIONS.has(token)) continue;
            if (/^--(?:format|pretty)=/.test(token)) continue;
            return false;
        }
        const pattern = SAFE_OPTIONS[name];
        if (!pattern || !pattern.test(token)) return false;
    }
    return true;
}

function classifyBash(command, cwd) {
    if (typeof command !== 'string' || command.trim().length === 0) return 'high';
    if (/\bclaude\s+(?:--bg|remote-control|attach)\b/.test(command)) return 'trust_boundary';
    // Deny-by-default: only a small allow-list can be medium. Shell
    // metacharacters, expansions, globs and absolute/outside paths are high,
    // because the classifier is the only gate for an unsandboxed task.
    if (SHELL_META.test(command)) return 'high';
    const tokens = tokenizeBash(command.trim());
    if (!tokens || tokens.length === 0) return 'high';
    const name = tokens[0];
    if (name.includes('/')) return 'high';
    const normalized = tokens.join(' ');
    if (TEST_BASH.has(normalized)) return 'medium';
    if (name === 'pwd') {
        return tokens.length === 1 ? 'medium' : 'high';
    }
    if (READ_ONLY_BASH.has(name)) {
        return optionsInside(name, tokens) && allPathsInside(cwd, tokens, 1)
            ? 'medium' : 'high';
    }
    if (name === 'git') {
        const sub = tokens[1];
        if (!GIT_READ.has(sub)) return 'high';
        if (!optionsInside(name, tokens)) return 'high';
        // Git resolves `<rev>:<path>` from the repository root, so a lexical
        // cwd check cannot prove containment. Reject rev:path and parent
        // traversal tokens outright.
        for (const token of tokens.slice(2)) {
            if (token.startsWith('-')) continue;
            if (token.includes(':') || token.includes('..')) return 'high';
        }
        return allPathsInside(cwd, tokens, 2) ? 'medium' : 'high';
    }
    if (WRITE_BASH.has(name)) {
        const allowedOptions = name === 'touch' ? new Set(['-c']) : new Set(['-p']);
        if (tokens.slice(1).some((token) => token.startsWith('-') && !allowedOptions.has(token))) {
            return 'high';
        }
        const paths = tokens.slice(1).filter((token) => !token.startsWith('-'));
        if (paths.length === 0) return 'high';
        return allPathsInside(cwd, paths) ? 'medium' : 'high';
    }
    return 'high';
}

export function classifyRisk({ tool, action, cwd }) {
    if (typeof tool !== 'string' || tool.length === 0) return 'high';
    if (tool === 'AskUserQuestion') return 'question';
    if (tool.startsWith('mcp__')) return 'trust_boundary';
    if (tool === 'Bash') return classifyBash(action?.command, cwd);
    if (READ_TOOLS.has(tool)) {
        const target = actionPath(action);
        if (target && cwd && pathInside(cwd, target)) return 'auto';
        return 'high';
    }
    if (WRITE_TOOLS.has(tool)) {
        const target = actionPath(action);
        if (target && cwd && pathInside(cwd, target)) return 'medium';
        return 'high';
    }
    return 'high';
}

export function allowedActionsFor(risk, pinnedOwner) {
    if (risk === 'auto') return [];
    if (risk === 'question') {
        return pinnedOwner === 'phone' ? ['answer'] : [];
    }
    if (pinnedOwner === 'phone') {
        return risk === 'medium'
            ? ['allow_once', 'deny', 'stop', 'handoff']
            : ['deny', 'stop', 'handoff'];
    }
    return ['stop', 'handoff'];
}

export class HookStore {
    constructor({
        now = Date.now,
        ttlMs = DEFAULT_TTL_MS,
        burstLimit = DEFAULT_BURST_LIMIT,
        burstWindowMs = DEFAULT_BURST_WINDOW_MS,
    } = {}) {
        if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) fail('INVALID_TTL');
        if (!Number.isSafeInteger(burstLimit) || burstLimit <= 0) fail('INVALID_BURST_LIMIT');
        if (!Number.isSafeInteger(burstWindowMs) || burstWindowMs <= 0) fail('INVALID_BURST_WINDOW');
        this.now = now;
        this.ttlMs = ttlMs;
        this.burstLimit = burstLimit;
        this.burstWindowMs = burstWindowMs;
        this.tasksByToken = new Map();
        this.tasksBySession = new Map();
        this.requests = new Map();
        this.events = [];
        this.bursts = new Map();
    }

    registerTask({ sessionId, taskId, hookToken, cwd, owner = 'phone' }) {
        if (!SHORT_ID_RE.test(sessionId) || !SHORT_ID_RE.test(taskId)) fail('TASK_BINDING_INVALID');
        if (!TOKEN_RE.test(hookToken)) fail('HOOK_TOKEN_INVALID');
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('CWD_INVALID');
        if (owner !== 'phone' && owner !== 'computer' && owner !== 'none') fail('OWNER_INVALID');
        const tokenHash = hashToken(hookToken);
        if (this.tasksByToken.has(tokenHash) || this.tasksBySession.has(sessionId)) {
            fail('TASK_ALREADY_REGISTERED', 409);
        }
        const task = {
            sessionId,
            taskId,
            tokenHash,
            cwd: path.resolve(cwd),
            owner,
            revision: 1,
            revoked: false,
        };
        this.tasksByToken.set(tokenHash, task);
        this.tasksBySession.set(sessionId, task);
        return this.publicTask(task);
    }

    unregisterTask(sessionId) {
        const task = this.tasksBySession.get(sessionId);
        if (!task) return false;
        this.tasksBySession.delete(sessionId);
        this.tasksByToken.delete(task.tokenHash);
        this.revokeSession(sessionId);
        return true;
    }

    setOwner(sessionId, owner) {
        const task = this.tasksBySession.get(sessionId);
        if (!task) fail('TASK_NOT_REGISTERED', 404);
        if (owner !== 'phone' && owner !== 'computer' && owner !== 'none') fail('OWNER_INVALID');
        task.owner = owner;
        task.revision += 1;
        return this.publicTask(task);
    }

    authenticate(token) {
        if (typeof token !== 'string' || !TOKEN_RE.test(token)) fail('hook_unauthorized', 401);
        const task = this.tasksByToken.get(hashToken(token));
        if (!task || task.revoked) fail('hook_unauthorized', 401);
        return task;
    }

    publicTask(task) {
        return {
            sessionId: task.sessionId,
            taskId: task.taskId,
            cwd: task.cwd,
            owner: task.owner,
            revision: task.revision,
            revoked: task.revoked,
        };
    }

    record(request, status, actor = 'system') {
        const event = {
            requestId: request.requestId,
            sessionId: request.sessionId,
            taskId: request.taskId,
            status,
            actor,
            at: new Date(this.now()).toISOString(),
        };
        this.events.push(event);
        request.lifecycle.push(event);
        return event;
    }

    expire() {
        const at = this.now();
        for (const request of this.requests.values()) {
            if (request.status !== 'pending') continue;
            if (Date.parse(request.expiresAt) <= at) {
                request.status = 'expired';
                this.record(request, 'expired');
            }
        }
    }

    createRequest({
        token,
        sessionId,
        nativeSessionId,
        toolUseId,
        tool,
        action,
        nonce,
    }) {
        const task = this.authenticate(token);
        if (sessionId !== task.sessionId) fail('hook_session_mismatch', 403);
        if (typeof nativeSessionId !== 'string' || nativeSessionId.length === 0) {
            fail('NATIVE_SESSION_INVALID');
        }
        if (typeof toolUseId !== 'string' || toolUseId.length === 0) fail('TOOL_USE_ID_INVALID');
        if (typeof tool !== 'string' || tool.length === 0) fail('TOOL_INVALID');
        if (!action || typeof action !== 'object' || Array.isArray(action)) fail('ACTION_INVALID');
        if (Buffer.byteLength(JSON.stringify(action)) > MAX_ACTION_BYTES) fail('ACTION_TOO_LARGE');
        if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 128) fail('NONCE_INVALID');
        this.expire();

        const requestId = `dec_${crypto.randomBytes(16).toString('hex')}`;
        const risk = classifyRisk({ tool, action, cwd: task.cwd });
        const kind = risk === 'question' ? 'question' : 'permission';
        const request = {
            requestId,
            sessionId: task.sessionId,
            taskId: task.taskId,
            nativeSessionId,
            toolUseId,
            tool,
            action,
            kind,
            questions: kind === 'question' ? action.questions : null,
            nonce,
            risk,
            status: 'pending',
            decision: null,
            actor: null,
            reason: null,
            actionFingerprint: actionFingerprint({ sessionId: task.sessionId, toolUseId, tool, action, nonce }),
            createdAt: new Date(this.now()).toISOString(),
            expiresAt: new Date(this.now() + this.ttlMs).toISOString(),
            consumedAt: null,
            pinnedOwner: task.owner,
            allowedActions: allowedActionsFor(risk, task.owner),
            frozen: false,
            lifecycle: [],
        };

        if (risk !== 'auto' && risk !== 'question') {
            const burst = this.bursts.get(task.sessionId) || { start: this.now(), count: 0 };
            if (this.now() - burst.start >= this.burstWindowMs) {
                burst.start = this.now();
                burst.count = 0;
            }
            burst.count += 1;
            this.bursts.set(task.sessionId, burst);
            if (burst.count > this.burstLimit) {
                request.frozen = true;
                request.pinnedOwner = 'computer';
                request.allowedActions = ['stop', 'handoff'];
            }
        }

        if (risk === 'auto') {
            request.status = 'decided';
            request.decision = 'allow_once';
            request.actor = 'system';
            this.record(request, 'decided', 'system');
        } else {
            this.record(request, 'issued');
        }
        this.requests.set(requestId, request);
        return this.publicRequest(request);
    }

    getRequest(requestId) {
        if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) fail('REQUEST_ID_INVALID');
        const request = this.requests.get(requestId);
        if (!request) fail('decision_not_found', 404);
        return request;
    }

    publicRequest(request) {
        const copy = { ...request };
        delete copy.lifecycle;
        return copy;
    }

    poll({ token, requestId, nonce }) {
        const task = this.authenticate(token);
        const request = this.getRequest(requestId);
        if (request.sessionId !== task.sessionId) fail('hook_session_mismatch', 403);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        this.expire();
        if (request.status === 'consumed') fail('decision_consumed', 409);
        if (request.status === 'decided') {
            request.status = 'consumed';
            request.consumedAt = new Date(this.now()).toISOString();
            this.record(request, 'consumed', request.actor || 'system');
            return {
                status: 'consumed',
                requestId: request.requestId,
                decision: request.decision,
                reason: request.reason,
                answers: request.answers ?? null,
                actionFingerprint: request.actionFingerprint,
            };
        }
        if (request.status === 'expired' || request.status === 'revoked') {
            return {
                status: request.status,
                requestId: request.requestId,
                decision: 'deny',
                reason: request.status,
                actionFingerprint: request.actionFingerprint,
            };
        }
        return { status: 'pending', requestId: request.requestId };
    }

    decideLocal({ token, requestId, nonce, actionFingerprint: fingerprint, decision, reason = null }) {
        const task = this.authenticate(token);
        const request = this.getRequest(requestId);
        if (request.sessionId !== task.sessionId) fail('hook_session_mismatch', 403);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        if (request.actionFingerprint !== fingerprint) fail('action_fingerprint_mismatch', 409);
        if (request.status !== 'pending') fail('decision_not_pending', 409);
        if (decision !== 'allow_once' && decision !== 'deny') fail('DECISION_INVALID');
        request.status = 'decided';
        request.decision = decision;
        request.actor = 'computer';
        request.reason = reason;
        this.record(request, 'decided', 'computer');
        return this.publicRequest(request);
    }

    handoff({ requestId }) {
        const request = this.getRequest(requestId);
        if (request.status !== 'pending') fail('decision_not_pending', 409);
        if (request.kind !== 'permission') fail('question_not_pending', 409);
        request.pinnedOwner = 'computer';
        request.allowedActions = ['stop', 'handoff'];
        this.record(request, 'handed_off', 'user');
        return this.publicRequest(request);
    }

    answerQuestion({ requestId, answers }) {
        const request = this.getRequest(requestId);
        if (request.kind !== 'question') fail('question_not_pending', 409);
        if (request.status !== 'pending') fail('decision_not_pending', 409);
        if (request.pinnedOwner !== 'phone') fail('decision_owner_mismatch', 403);
        if (!answers || typeof answers !== 'object' || Array.isArray(answers)
            || Object.keys(answers).length === 0) {
            fail('invalid_answers');
        }
        request.status = 'decided';
        request.decision = 'answer';
        request.answers = answers;
        request.actor = 'user';
        this.record(request, 'decided', 'user');
        return this.publicRequest(request);
    }

    decidePhone({ requestId, nonce, actionFingerprint: fingerprint, decision, reason = null }) {
        const request = this.getRequest(requestId);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        if (request.actionFingerprint !== fingerprint) fail('action_fingerprint_mismatch', 409);
        if (request.status !== 'pending') fail('decision_not_pending', 409);
        if (request.pinnedOwner !== 'phone') fail('decision_owner_mismatch', 403);
        if (!request.allowedActions.includes(decision)) fail('decision_forbidden', 403);
        request.status = 'decided';
        request.decision = decision;
        request.actor = 'user';
        request.reason = reason;
        this.record(request, 'decided', 'user');
        return this.publicRequest(request);
    }

    revokePending(sessionId) {
        for (const request of this.requests.values()) {
            if (request.sessionId !== sessionId || request.status !== 'pending') continue;
            request.status = 'revoked';
            request.decision = 'deny';
            request.reason = 'revoked';
            this.record(request, 'revoked', 'system');
        }
    }

    revokeSession(sessionId) {
        const task = this.tasksBySession.get(sessionId);
        if (task) task.revoked = true;
        this.revokePending(sessionId);
    }

    listForSession(sessionId) {
        this.expire();
        return [...this.requests.values()]
            .filter((request) => request.sessionId === sessionId)
            .map((request) => this.publicRequest(request));
    }

    listEvents() {
        return this.events.slice();
    }

    burstState(sessionId) {
        const burst = this.bursts.get(sessionId);
        if (!burst) return { approvalBurstFrozen: false, until: null };
        const frozen = burst.count > this.burstLimit;
        return {
            approvalBurstFrozen: frozen,
            until: frozen
                ? new Date(burst.start + this.burstWindowMs).toISOString()
                : null,
        };
    }

    serialize() {
        return {
            version: 1,
            tasks: [...this.tasksBySession.values()].map((task) => ({ ...task })),
            requests: [...this.requests.values()].map((request) => ({ ...request })),
            events: this.events.map((event) => ({ ...event })),
            bursts: [...this.bursts.entries()].map(([sessionId, burst]) => ({
                sessionId, ...burst,
            })),
        };
    }

    load(data) {
        if (!data || data.version !== 1 || !Array.isArray(data.tasks)
            || !Array.isArray(data.requests) || !Array.isArray(data.events)
            || !Array.isArray(data.bursts)) {
            fail('HOOK_STATE_INVALID');
        }
        const tasksByToken = new Map();
        const tasksBySession = new Map();
        for (const raw of data.tasks) {
            if (!raw || typeof raw !== 'object'
                || typeof raw.sessionId !== 'string' || typeof raw.taskId !== 'string'
                || typeof raw.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.tokenHash)
                || typeof raw.cwd !== 'string' || !path.isAbsolute(raw.cwd)
                || (raw.owner !== 'phone' && raw.owner !== 'computer' && raw.owner !== 'none')
                || !Number.isSafeInteger(raw.revision) || raw.revision < 1
                || typeof raw.revoked !== 'boolean') {
                fail('HOOK_STATE_INVALID');
            }
            const task = {
                sessionId: raw.sessionId,
                taskId: raw.taskId,
                tokenHash: raw.tokenHash,
                cwd: raw.cwd,
                owner: raw.owner,
                revision: raw.revision,
                revoked: raw.revoked,
            };
            tasksByToken.set(task.tokenHash, task);
            tasksBySession.set(task.sessionId, task);
        }
        const requests = new Map();
        for (const raw of data.requests) {
            if (!raw || typeof raw !== 'object'
                || typeof raw.requestId !== 'string' || typeof raw.sessionId !== 'string'
                || !raw.sessionId || !raw.requestId
                || !['pending', 'decided', 'consumed', 'expired', 'revoked'].includes(raw.status)
                || !Array.isArray(raw.allowedActions) || !Array.isArray(raw.lifecycle)) {
                fail('HOOK_STATE_INVALID');
            }
            if (raw.status === 'pending' && !tasksBySession.has(raw.sessionId)) {
                fail('HOOK_STATE_INVALID');
            }
            requests.set(raw.requestId, { ...raw });
        }
        const events = data.events.map((event) => {
            if (!event || typeof event !== 'object' || typeof event.requestId !== 'string'
                || typeof event.status !== 'string') {
                fail('HOOK_STATE_INVALID');
            }
            return { ...event };
        });
        const bursts = new Map();
        for (const raw of data.bursts) {
            if (!raw || typeof raw.sessionId !== 'string'
                || !Number.isSafeInteger(raw.start) || !Number.isSafeInteger(raw.count)
                || raw.count < 0) {
                fail('HOOK_STATE_INVALID');
            }
            bursts.set(raw.sessionId, { start: raw.start, count: raw.count });
        }
        this.tasksByToken = tasksByToken;
        this.tasksBySession = tasksBySession;
        this.requests = requests;
        this.events = events;
        this.bursts = bursts;
        return this;
    }
}
