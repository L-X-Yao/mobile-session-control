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

export function realPath(target) {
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

export function pathInside(cwd, candidate) {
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
    grep: /^-[nivclwEF]+$/,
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

export function classifyRisk({ tool, action, cwd, role = null }) {
    if (typeof tool !== 'string' || tool.length === 0) return 'high';
    if (tool === 'Bash') {
        const command = action?.command;
        if (typeof command === 'string' && /(^|\s)msc(?=\s|$)/.test(command)) {
            // Only the parent model's exact control argv is machine-allowed.
            // In a child or unknown task every msc command is trust-boundary.
            return role === 'parent' && parentControlAllowed(command)
                ? 'auto' : 'trust_boundary';
        }
        if (referencesTrustMaterial(action)) return 'trust_boundary';
        return classifyBash(command, cwd);
    }
    if (referencesTrustMaterial(action)) return 'trust_boundary';
    if (tool === 'AskUserQuestion') return 'question';
    if (tool.startsWith('mcp__')) return 'trust_boundary';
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

// Group cards follow the P1 delegation matrix. The phone never gets
// `allow_once` for high, trust-boundary or ambiguous actions, and a burst
// freeze pins new cards to the computer without an allow action.
export function groupUserAllowedActions(risk, owner) {
    if (risk === 'question') return owner === 'phone' ? ['answer', 'instruct'] : [];
    if (owner !== 'phone') return ['stop', 'handoff'];
    if (risk === 'medium') {
        return ['allow_once', 'deny', 'stop_child', 'instruct', 'handoff'];
    }
    return ['deny', 'stop_child', 'instruct', 'handoff'];
}

export function parentAllowedActionsFor(risk) {
    if (risk === 'question') return ['answer', 'escalate'];
    if (risk === 'medium') return ['allow_once', 'deny', 'escalate'];
    return [];
}

const PARENT_CONTROL_ACTIONS = new Set(['inbox', 'show', 'decide', 'stop-child']);

// Shell operators outside quotes. Quoted JSON in `--answers` is still one
// argv token, so it is allowed; chaining, substitution and globs are not.
// Inside double quotes `$`, backticks and `\` remain special in POSIX shells,
// so they still reject the command; single quotes are literal.
function shellOperatorsOutsideQuotes(command) {
    let quote = null;
    for (const ch of command) {
        if (quote === "'") {
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '"') quote = null;
            else if (ch === '$' || ch === '`' || ch === '\\'
                || ch === '\n' || ch === '\r') return true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (/[|;&<>`$\\\n\r*?\[\]{}()!~]/.test(ch)) return true;
    }
    return quote !== null;
}

// Only the exact `msc group inbox|show|decide|stop-child` argv is allowed in
// the parent control channel. Everything else, including create/add/pause/
// resume/close and any shell chaining, stays trust-boundary.
export function parentControlAllowed(command) {
    if (typeof command !== 'string' || command.length === 0 || command.length > 2000) {
        return false;
    }
    if (shellOperatorsOutsideQuotes(command)) return false;
    const tokens = tokenizeBash(command.trim());
    if (!tokens || tokens.length < 3) return false;
    if (tokens[0] !== 'msc' || tokens[1] !== 'group') return false;
    const action = tokens[2];
    if (!PARENT_CONTROL_ACTIONS.has(action)) return false;
    const rest = tokens.slice(3);
    const positional = [];
    for (let index = 0; index < rest.length; index += 1) {
        const token = rest[index];
        if (!token.startsWith('--')) {
            positional.push(token);
            continue;
        }
        if (token === '--json') continue;
        if (token === '--group') {
            const value = rest[index + 1];
            if (!/^grp_[a-f0-9]{16,64}$/.test(value || '')) return false;
            index += 1;
            continue;
        }
        if (action === 'decide' && (token === '--reason' || token === '--answers')) {
            const value = rest[index + 1];
            if (value === undefined || value.startsWith('--')) return false;
            index += 1;
            continue;
        }
        return false;
    }
    if (action === 'inbox') return positional.length === 0;
    if (action === 'show') return positional.length === 1;
    if (action === 'stop-child') return positional.length === 1;
    // decide <requestId> <allow|deny|escalate|answer>
    return positional.length === 2
        && ['allow', 'deny', 'escalate', 'answer'].includes(positional[1]);
}

function referencesTrustMaterial(action) {
    let serialized;
    try {
        serialized = JSON.stringify(action ?? {});
    } catch {
        return true;
    }
    return /hook\.token|\/v1\/(?:hooks|sessions|groups|inbox|pair|providers|metrics|device|tokens)\b|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|groupToken|relaySessionId|\/tasks\/tsk_[a-f0-9]|\bmsc\s+(?:group|start|trust|list|inbox|decide|stop|attach|--)\b|permission\s*(?:mode|override)|policy\s*override|dangerously-skip-permissions|bypassPermissions|allowedTools|\bMSC_[A-Z0-9_]+\b|\.claude\/settings|\/hooks\/settings\.json/i
        .test(serialized);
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
        this.groupForSession = null;
        this.noteGroupRequest = null;
        this.clearGroupBurst = null;
        this.groupTransition = null;
    }

    setGroupHooks({
        groupForSession = null,
        noteGroupRequest = null,
        clearGroupBurst = null,
        onTransition = null,
    } = {}) {
        this.groupForSession = typeof groupForSession === 'function' ? groupForSession : null;
        this.noteGroupRequest = typeof noteGroupRequest === 'function' ? noteGroupRequest : null;
        this.clearGroupBurst = typeof clearGroupBurst === 'function' ? clearGroupBurst : null;
        this.groupTransition = typeof onTransition === 'function' ? onTransition : null;
    }

    setGroupBinding(sessionId, binding) {
        const task = this.tasksBySession.get(sessionId);
        if (!task) fail('TASK_NOT_REGISTERED', 404);
        if (binding === null) {
            task.group = null;
            return this.publicTask(task);
        }
        if (!binding || typeof binding.groupId !== 'string'
            || !/^grp_[a-f0-9]{16,64}$/.test(binding.groupId)
            || (binding.role !== 'parent' && binding.role !== 'child')) {
            fail('GROUP_BINDING_INVALID');
        }
        task.group = { groupId: binding.groupId, role: binding.role };
        return this.publicTask(task);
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
            group: null,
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

    taskGroup(task) {
        return task.group ? { ...task.group } : null;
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

    emitTransition(event) {
        if (typeof this.groupTransition === 'function') this.groupTransition(event);
    }

    expire() {
        this.sweep();
    }

    expireRequest(request, reason) {
        if (request.status !== 'pending' && request.status !== 'user_pending') return;
        const wasUser = request.status === 'user_pending';
        request.status = 'expired';
        request.reason = reason || 'timeout';
        this.record(request, 'expired');
        if (request.groupId) {
            this.emitTransition({
                type: wasUser ? 'user-timeout' : 'group-expired',
                request: this.publicRequest(request),
            });
        }
    }

    escalate(request, trigger, {
        parentDecision = 'none',
        decision = null,
        reason = null,
    } = {}) {
        if (request.status !== 'pending_parent') return null;
        const task = this.tasksBySession.get(request.sessionId);
        const owner = trigger === 'parent_unavailable' && task?.owner === 'computer'
            ? 'computer' : (task?.owner === 'computer' ? 'computer' : 'phone');
        request.status = 'user_pending';
        request.trigger = trigger;
        request.parentDecision = parentDecision;
        if (decision !== null) request.decision = decision;
        if (reason !== null) request.parentReason = reason;
        request.pinnedOwner = owner;
        request.allowedActions = groupUserAllowedActions(request.risk, request.pinnedOwner);
        const group = this.groupForSession?.(request.sessionId) || null;
        const windowMs = Number.isSafeInteger(request.userWindowMs) && request.userWindowMs > 0
            ? request.userWindowMs
            : (group?.timing?.userWindowMs ?? 900_000);
        const totalDeadline = Date.parse(request.expiresAt);
        const userDeadline = this.now() + windowMs;
        request.expiresAt = new Date(Number.isFinite(totalDeadline)
            ? Math.min(totalDeadline, userDeadline)
            : userDeadline).toISOString();
        request.escalatedAt = new Date(this.now()).toISOString();
        const actor = trigger === 'parent_escalated' ? 'parent' : 'system';
        this.record(request, 'escalated', actor);
        this.emitTransition({
            type: 'escalated',
            trigger,
            request: this.publicRequest(request),
        });
        return request;
    }

    sweep() {
        const at = this.now();
        for (const request of this.requests.values()) {
            if (request.status === 'pending_parent') {
                const group = this.groupForSession?.(request.sessionId) || null;
                if (!group || group.parentAvailable === false) {
                    this.escalate(request, 'parent_unavailable');
                } else {
                    const deadline = Date.parse(request.parentDeadline);
                    if (!Number.isFinite(deadline) || at >= deadline) {
                        this.escalate(request, 'parent_timeout');
                    }
                }
                if (request.status === 'user_pending'
                    && Date.parse(request.expiresAt) <= at) {
                    this.expireRequest(request, 'user_timeout');
                }
                continue;
            }
            if (request.status === 'user_pending') {
                if (Date.parse(request.expiresAt) <= at) {
                    this.expireRequest(request, 'user_timeout');
                }
                continue;
            }
            if (request.status === 'pending' && Date.parse(request.expiresAt) <= at) {
                this.expireRequest(request, 'timeout');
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
        this.sweep();

        const group = this.groupForSession?.(task.sessionId) || null;
        if (group?.invalid) fail('group_child_mismatch', 409);
        if (group && group.state === 'paused') fail('group_paused', 409);
        const effectiveGroup = group && group.state === 'active' ? group : null;

        const requestId = `dec_${crypto.randomBytes(16).toString('hex')}`;
        const risk = classifyRisk({
            tool, action, cwd: task.cwd, role: task.group?.role || null,
        });
        const kind = risk === 'question' ? 'question' : 'permission';
        const timing = effectiveGroup?.timing || null;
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
            expiresAt: new Date(this.now() + (timing?.totalTtlMs ?? this.ttlMs)).toISOString(),
            consumedAt: null,
            pinnedOwner: task.owner,
            allowedActions: allowedActionsFor(risk, task.owner),
            frozen: false,
            groupId: null,
            parentTaskId: effectiveGroup?.parentTaskId || null,
            parentSessionId: effectiveGroup?.parentSessionId || null,
            parentDeadline: null,
            parentDecision: 'none',
            parentReason: null,
            parentAllowedActions: [],
            parentDecidedAt: null,
            decidedCommandId: null,
            trigger: null,
            escalatedAt: null,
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

        if (effectiveGroup && risk !== 'auto') {
            request.groupId = effectiveGroup.groupId;
            request.parentTaskId = effectiveGroup.parentTaskId;
            request.parentSessionId = effectiveGroup.parentSessionId;
            request.userWindowMs = effectiveGroup.timing.userWindowMs;
            const note = this.noteGroupRequest?.(effectiveGroup.groupId)
                || { frozen: false };
            const frozen = Boolean(note.frozen || request.frozen);
            const parentAvailable = effectiveGroup.parentAvailable !== false;
            const delegable = risk === 'medium' || risk === 'question';
            if (delegable && parentAvailable && !frozen) {
                request.status = 'pending_parent';
                request.pinnedOwner = 'parent';
                request.allowedActions = [];
                request.parentAllowedActions = parentAllowedActionsFor(risk);
                request.parentDeadline = new Date(
                    this.now() + effectiveGroup.timing.parentWindowMs,
                ).toISOString();
            } else {
                request.status = 'user_pending';
                request.trigger = frozen ? 'group_burst'
                    : (delegable ? 'parent_unavailable' : 'high_risk');
                request.pinnedOwner = frozen ? 'computer' : task.owner;
                request.allowedActions = groupUserAllowedActions(
                    risk, request.pinnedOwner,
                );
                request.frozen = frozen;
                request.burstStarted = Boolean(note.started);
                // A direct user card has no parent window: its 900-second
                // window starts now, capped by the total TTL.
                request.expiresAt = new Date(
                    this.now() + effectiveGroup.timing.userWindowMs,
                ).toISOString();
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
        if (request.groupId && request.status !== 'decided') {
            this.emitTransition({
                type: 'group-issued',
                request: this.publicRequest(request),
            });
        }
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

    groupBindingInvalid(request) {
        if (!request.groupId) return false;
        const group = this.groupForSession?.(request.sessionId) || null;
        return !group || group.invalid === true || group.state === 'closed';
    }

    revokeInvalidGroup(request) {
        if (['consumed', 'expired', 'revoked'].includes(request.status)) return false;
        request.status = 'revoked';
        request.decision = 'deny';
        request.reason = 'group_child_mismatch';
        this.record(request, 'revoked', 'system');
        this.emitTransition({
            type: 'group-invalidated',
            request: this.publicRequest(request),
        });
        return true;
    }

    poll({ token, requestId, nonce }) {
        const task = this.authenticate(token);
        const request = this.getRequest(requestId);
        if (request.sessionId !== task.sessionId) fail('hook_session_mismatch', 403);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        // Terminal states are authoritative. A later root change must not
        // rewrite a consumed/expired/revoked history or its command status.
        if (request.status === 'consumed') fail('decision_consumed', 409);
        if (request.status === 'expired' || request.status === 'revoked') {
            return {
                status: request.status,
                requestId: request.requestId,
                decision: 'deny',
                reason: request.status,
                transitioned: false,
                actionFingerprint: request.actionFingerprint,
            };
        }
        if (this.groupBindingInvalid(request)) {
            const transitioned = this.revokeInvalidGroup(request);
            return {
                status: 'revoked',
                requestId: request.requestId,
                decision: 'deny',
                reason: 'group_child_mismatch',
                transitioned,
                actionFingerprint: request.actionFingerprint,
            };
        }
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
                reason: request.reason || request.status,
                actionFingerprint: request.actionFingerprint,
            };
        }
        return { status: 'pending', requestId: request.requestId };
    }

    decideLocal({
        token, requestId, nonce, actionFingerprint: fingerprint,
        decision, answers = null, reason = null,
    }) {
        const task = this.authenticate(token);
        const request = this.getRequest(requestId);
        if (request.sessionId !== task.sessionId) fail('hook_session_mismatch', 403);
        if (this.groupBindingInvalid(request)) fail('group_child_mismatch', 409);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        if (request.actionFingerprint !== fingerprint) fail('action_fingerprint_mismatch', 409);
        if (!['pending', 'pending_parent', 'user_pending'].includes(request.status)) {
            fail('decision_not_pending', 409);
        }
        if (request.status === 'user_pending' && Date.parse(request.expiresAt) <= this.now()) {
            this.expireRequest(request, 'user_timeout');
            fail('user_timeout', 409);
        }
        if (request.kind === 'question') {
            if (decision !== 'answer') fail('DECISION_INVALID');
            if (!answers || typeof answers !== 'object' || Array.isArray(answers)
                || Object.keys(answers).length === 0) {
                fail('invalid_answers');
            }
            request.answers = answers;
        } else if (decision !== 'allow_once' && decision !== 'deny') {
            fail('DECISION_INVALID');
        }
        request.status = 'decided';
        request.decision = decision;
        request.actor = 'computer';
        request.decidedBy = 'computer';
        request.reason = reason;
        if (request.groupId) this.clearGroupBurst?.(request.groupId);
        this.record(request, 'decided', 'computer');
        if (request.groupId) {
            this.emitTransition({
                type: 'computer-decided',
                request: this.publicRequest(request),
            });
        }
        return this.publicRequest(request);
    }

    handoff({ requestId }) {
        const request = this.getRequest(requestId);
        if (this.groupBindingInvalid(request)) fail('group_child_mismatch', 409);
        if (!['pending', 'user_pending'].includes(request.status)) {
            fail('decision_not_pending', 409);
        }
        if (request.kind !== 'permission') fail('question_not_pending', 409);
        request.pinnedOwner = 'computer';
        request.handedOff = true;
        request.allowedActions = ['stop', 'handoff'];
        this.record(request, 'handed_off', 'user');
        return this.publicRequest(request);
    }

    answerQuestion({ requestId, answers }) {
        const request = this.getRequest(requestId);
        if (this.groupBindingInvalid(request)) fail('group_child_mismatch', 409);
        if (request.kind !== 'question') fail('question_not_pending', 409);
        if (!['pending', 'user_pending'].includes(request.status)) {
            fail('decision_not_pending', 409);
        }
        if (request.pinnedOwner !== 'phone') fail('decision_owner_mismatch', 403);
        if (request.status === 'user_pending' && Date.parse(request.expiresAt) <= this.now()) {
            this.expireRequest(request, 'user_timeout');
            fail('user_timeout', 409);
        }
        if (!answers || typeof answers !== 'object' || Array.isArray(answers)
            || Object.keys(answers).length === 0) {
            fail('invalid_answers');
        }
        request.status = 'decided';
        request.decision = 'answer';
        request.answers = answers;
        request.actor = 'user';
        request.decidedBy = 'user';
        this.record(request, 'decided', 'user');
        if (request.groupId) {
            this.emitTransition({
                type: 'user-decided',
                request: this.publicRequest(request),
            });
        }
        return this.publicRequest(request);
    }

    decidePhone({ requestId, nonce, actionFingerprint: fingerprint, decision, reason = null }) {
        const request = this.getRequest(requestId);
        if (this.groupBindingInvalid(request)) fail('group_child_mismatch', 409);
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        if (request.actionFingerprint !== fingerprint) fail('action_fingerprint_mismatch', 409);
        if (!['pending', 'user_pending'].includes(request.status)) {
            fail('decision_not_pending', 409);
        }
        if (request.pinnedOwner !== 'phone') fail('decision_owner_mismatch', 403);
        if (request.status === 'user_pending' && Date.parse(request.expiresAt) <= this.now()) {
            this.expireRequest(request, 'user_timeout');
            fail('user_timeout', 409);
        }
        if (!request.allowedActions.includes(decision)) fail('decision_forbidden', 403);
        request.status = 'decided';
        request.decision = decision;
        request.actor = 'user';
        request.decidedBy = 'user';
        request.reason = reason;
        this.record(request, 'decided', 'user');
        if (request.groupId) {
            this.emitTransition({
                type: 'user-decided',
                request: this.publicRequest(request),
            });
        }
        return this.publicRequest(request);
    }

    decideParent({
        requestId, groupId, parentSessionId, nonce, actionFingerprint: fingerprint,
        decision, answers = null, reason = null, commandId = null,
    }) {
        const request = this.getRequest(requestId);
        if (!request.groupId || request.groupId !== groupId) fail('request_not_child', 404);
        if (request.parentSessionId !== parentSessionId) fail('request_not_child', 404);
        if (this.groupBindingInvalid(request)) fail('group_child_mismatch', 409);
        if (request.status !== 'pending_parent') fail('decision_not_pending', 409);
        if (request.pinnedOwner !== 'parent' || request.handedOff) {
            fail('decision_owner_mismatch', 403);
        }
        if (request.nonce !== nonce) fail('decision_nonce_invalid', 409);
        if (request.actionFingerprint !== fingerprint) fail('action_fingerprint_mismatch', 409);
        if (Date.parse(request.parentDeadline) <= this.now()) {
            this.escalate(request, 'parent_timeout');
            fail('parent_timeout', 409);
        }
        if (decision === 'escalate') {
            this.escalate(request, 'parent_escalated', {
                parentDecision: 'escalate',
                decision: 'escalate',
                reason,
            });
            return this.publicRequest(request);
        }
        if (request.kind === 'question') {
            if (decision !== 'answer') fail('delegation_forbidden', 403);
            if (!answers || typeof answers !== 'object' || Array.isArray(answers)
                || Object.keys(answers).length === 0) {
                fail('invalid_answers');
            }
            request.answers = answers;
        } else if (decision !== 'allow_once' && decision !== 'deny') {
            fail('delegation_forbidden', 403);
        }
        if (request.risk !== 'medium' && request.risk !== 'question') {
            fail('delegation_forbidden', 403);
        }
        request.status = 'decided';
        request.decision = decision;
        request.actor = 'parent';
        request.decidedBy = 'parent';
        request.reason = reason;
        request.parentDecision = decision;
        request.parentReason = reason;
        request.parentDecidedAt = new Date(this.now()).toISOString();
        request.decidedCommandId = commandId;
        this.record(request, 'decided', 'parent');
        this.emitTransition({
            type: 'parent-decided',
            request: this.publicRequest(request),
        });
        return this.publicRequest(request);
    }

    listGroupRequests(groupId, statuses = null) {
        this.expire();
        return [...this.requests.values()]
            .filter((request) => request.groupId === groupId
                && (statuses === null || statuses.includes(request.status)))
            .map((request) => this.publicRequest(request));
    }

    revokeGroup(groupId) {
        const revoked = [];
        for (const request of this.requests.values()) {
            if (request.groupId !== groupId
                || (request.status !== 'pending_parent' && request.status !== 'user_pending')) {
                continue;
            }
            request.status = 'revoked';
            request.decision = 'deny';
            request.reason = 'revoked';
            this.record(request, 'revoked', 'system');
            revoked.push(this.publicRequest(request));
        }
        return revoked;
    }

    revokePending(sessionId) {
        for (const request of this.requests.values()) {
            if (request.sessionId !== sessionId
                || !['pending', 'pending_parent', 'user_pending'].includes(request.status)) {
                continue;
            }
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
            let group = null;
            if (raw.group !== undefined && raw.group !== null) {
                if (!raw.group || typeof raw.group !== 'object'
                    || typeof raw.group.groupId !== 'string'
                    || !/^grp_[a-f0-9]{16,64}$/.test(raw.group.groupId)
                    || (raw.group.role !== 'parent' && raw.group.role !== 'child')) {
                    fail('HOOK_STATE_INVALID');
                }
                group = { groupId: raw.group.groupId, role: raw.group.role };
            }
            const task = {
                sessionId: raw.sessionId,
                taskId: raw.taskId,
                tokenHash: raw.tokenHash,
                cwd: raw.cwd,
                owner: raw.owner,
                revision: raw.revision,
                revoked: raw.revoked,
                group,
            };
            tasksByToken.set(task.tokenHash, task);
            tasksBySession.set(task.sessionId, task);
        }
        const requests = new Map();
        for (const raw of data.requests) {
            if (!raw || typeof raw !== 'object'
                || typeof raw.requestId !== 'string' || typeof raw.sessionId !== 'string'
                || !raw.sessionId || !raw.requestId
                || !['pending', 'pending_parent', 'user_pending', 'decided',
                    'consumed', 'expired', 'revoked'].includes(raw.status)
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
