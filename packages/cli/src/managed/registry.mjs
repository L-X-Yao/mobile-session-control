// Managed-task registry: reconcile task roots, native background sessions and
// relay sessions. The service owns this loop; the CLI only starts task roots.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    listTaskRoots, readGroupForTask, rotateGroupToken, setRelayBinding, writeTask,
} from './task-root.mjs';
import { listBackgroundAgents, selectAgent, stopManagedTask } from './native-bg.mjs';

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

const TRANSCRIPT_USAGE_FIELDS = {
    inputTokens: 'input_tokens',
    outputTokens: 'output_tokens',
    cacheReadInputTokens: 'cache_read_input_tokens',
    cacheCreationInputTokens: 'cache_creation_input_tokens',
};
// Keep this equal to the relay's MAX_USAGE_TOKENS. An oversized or malformed
// usage object is ignored without dropping the transcript event itself.
const MAX_TRANSCRIPT_USAGE_TOKENS = 1_000_000_000_000;

function transcriptUsage(message) {
    const raw = message?.usage;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const usage = {};
    let any = false;
    for (const [field, source] of Object.entries(TRANSCRIPT_USAGE_FIELDS)) {
        if (raw[source] === undefined) continue;
        if (!Number.isSafeInteger(raw[source]) || raw[source] < 0
            || raw[source] > MAX_TRANSCRIPT_USAGE_TOKENS) return null;
        usage[field] = raw[source];
        any = true;
    }
    return any ? usage : null;
}

function mergeTranscriptUsage(base, extra) {
    if (!base) return { ...extra };
    for (const field of Object.keys(TRANSCRIPT_USAGE_FIELDS)) {
        if (extra[field] !== undefined) base[field] = (base[field] || 0) + extra[field];
    }
    return base;
}

export class ManagedRegistry {
    constructor({
        stateHome,
        relayUrl,
        managerToken,
        claudePath,
        envForTask,
        registerManagedTask,
        fetchImpl = globalThis.fetch,
        listAgents = listBackgroundAgents,
        appendEvent = null,
        updateState = null,
        updatePresence = null,
        pumpInput = null,
        isClosed = null,
        registerGroup = null,
        notifyParent = null,
        takeGroupUserTimeouts = null,
        stopInput = null,
        scanMs = 2000,
        staleStartMs = 30000,
        onLog = () => {},
        now = () => new Date(),
    }) {
        if (typeof stateHome !== 'string' || !stateHome.startsWith('/')) {
            fail('STATE_HOME_INVALID');
        }
        if (typeof relayUrl !== 'string' || relayUrl.length === 0) fail('RELAY_URL_INVALID');
        if (typeof managerToken !== 'string' || managerToken.length === 0) {
            fail('MANAGER_TOKEN_INVALID');
        }
        if (typeof envForTask !== 'function') fail('ENV_RESOLVER_REQUIRED');
        if (typeof registerManagedTask !== 'function') fail('REGISTER_REQUIRED');
        if (!Number.isSafeInteger(scanMs) || scanMs < 100) fail('SCAN_INTERVAL_INVALID');
        this.stateHome = stateHome;
        this.relayUrl = relayUrl.replace(/\/$/, '');
        this.managerToken = managerToken;
        this.claudePath = claudePath;
        this.envForTask = envForTask;
        this.registerManagedTask = registerManagedTask;
        this.fetchImpl = fetchImpl;
        this.listAgents = listAgents;
        this.appendEvent = appendEvent;
        this.updateState = updateState;
        this.updatePresence = updatePresence;
        this.pumpInput = pumpInput;
        this.isClosed = isClosed;
        this.registerGroup = registerGroup;
        this.notifyParentCb = notifyParent;
        this.takeGroupUserTimeouts = takeGroupUserTimeouts;
        this.stopInput = stopInput;
        this.groupsByParentSession = new Map();
        this.groupSyncHashes = new Map();
        this.wokenParents = new Set();
        this.pendingUserTimeouts = new Map();
        this.transcripts = new Map();
        this.scanMs = scanMs;
        this.staleStartMs = staleStartMs;
        this.onLog = onLog;
        this.now = now;
        this.timer = null;
        this.scanning = false;
    }

    async ensureRelay(task, taskRoot) {
        if (task.relay && task.relay.url && task.relay.sessionId) return task.relay;
        const response = await this.fetchImpl(`${this.relayUrl}/v1/sessions`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${this.managerToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                provider: {
                    id: task.profileId,
                    model: task.model,
                    effort: 'low',
                    transport: 'anthropic-compatible-sse',
                },
            }),
        });
        let body = null;
        try { body = await response.json(); } catch { body = null; }
        if (!response.ok || !body || typeof body.sessionId !== 'string') {
            fail(`RELAY_SESSION_CREATE_FAILED_${response.status}`);
        }
        const binding = this.registerManagedTask({
            sessionId: body.sessionId,
            taskId: task.taskId,
            hookToken: taskRoot.hookToken,
            cwd: task.cwd,
            name: task.name,
            profileId: task.profileId,
            model: task.model,
        });
        setRelayBinding(taskRoot.paths.taskFile, {
            url: this.relayUrl,
            sessionId: body.sessionId,
        });
        return { url: this.relayUrl, sessionId: body.sessionId, binding };
    }

    reconcileTask(taskRoot) {
        const { task, paths, hookToken } = taskRoot;
        const env = this.envForTask(task);
        const agents = this.listAgents({
            claudePath: this.claudePath,
            env,
            cwd: task.cwd,
        });
        const agent = selectAgent(agents, {
            shortId: task.native?.shortId || undefined,
            name: task.name,
        }) || (task.native?.shortId && task.group?.role === 'parent'
            ? selectAgent(agents, { name: task.name })
            : null);
        const next = { ...task, native: { ...(task.native || {}) } };
        let changed = false;
        if (agent) {
            let rotationFailed = false;
            if (task.native?.shortId && task.native.shortId !== agent.id
                && task.group?.role === 'parent') {
                // The parent native session restarted under the same task
                // root: rotate the group token before the registry syncs the
                // group again. The old token then returns 401.
                try {
                    rotateGroupToken(this.stateHome, task.group.groupId, { now: this.now() });
                    this.onLog(`managed group ${task.group.groupId} token rotated after parent restart`);
                } catch (error) {
                    rotationFailed = true;
                    this.onLog(`managed group rotate failed: ${error.code || error.message}`);
                }
            }
            if (rotationFailed) {
                // Do not switch the parent to the new native identity while
                // the old token is still valid. Mark the task failed so the
                // relay reports parent_unavailable until rotation succeeds.
                next.state = 'failed';
                next.reasonCode = 'group_rotation_failed';
                next.reasonMessage = 'Group token rotation failed';
                writeTask(paths.taskFile, next, this.now());
                return { task: next, paths, hookToken, env, changed: true };
            }
            const nextNative = {
                shortId: agent.id,
                sessionId: agent.sessionId || next.native.sessionId || null,
                pid: agent.pid ?? next.native.pid ?? null,
            };
            if (JSON.stringify(nextNative) !== JSON.stringify(next.native)) {
                next.native = nextNative;
                changed = true;
            }
            if (next.state !== 'waiting_approval' && next.state !== 'waiting_input') {
                const state = agent.status === 'busy' ? 'running' : 'completed';
                if (next.state !== state) {
                    next.state = state;
                    changed = true;
                }
            }
            if (next.reasonCode) {
                next.reasonCode = null;
                next.reasonMessage = null;
                changed = true;
            }
        } else if (next.state !== 'stopped') {
            const age = this.now().getTime() - Date.parse(next.createdAt);
            const starting = next.state === 'starting'
                && Number.isFinite(age) && age < this.staleStartMs;
            if (!starting) {
                next.state = 'stopped';
                next.reasonCode = 'native_missing';
                next.reasonMessage = 'Native background session not observed';
                changed = true;
            }
        }
        if (changed) writeTask(paths.taskFile, next, this.now());
        return { task: next, paths, hookToken, env, changed };
    }

    hasPresence(paths) {
        try {
            const stat = fs.statSync(paths.presenceFile);
            return this.now().getTime() - stat.mtimeMs < 15000;
        } catch {
            return false;
        }
    }

    transcriptPath(task, env) {
        if (!env?.CLAUDE_CONFIG_DIR || !task.native?.sessionId) return null;
        const projectDir = task.cwd.replace(/[^A-Za-z0-9_-]/g, '-');
        return path.join(
            env.CLAUDE_CONFIG_DIR,
            'projects',
            projectDir,
            `${task.native.sessionId}.jsonl`,
        );
    }

    ingestTranscript(task, env) {
        if (!this.appendEvent || !task.relay?.sessionId) return;
        const file = this.transcriptPath(task, env);
        if (!file) return;
        let stat;
        try {
            stat = fs.statSync(file);
        } catch {
            return;
        }
        let state = this.transcripts.get(task.taskId);
        if (!state || state.file !== file) {
            state = {
                file, offset: 0, pending: '', line: 0,
                pendingUsage: null, pendingUsageModel: null,
            };
            this.transcripts.set(task.taskId, state);
        }
        if (stat.size < state.offset) {
            state.offset = 0;
            state.pending = '';
            state.line = 0;
        }
        if (stat.size === state.offset) return;
        const length = Math.min(stat.size - state.offset, 1024 * 1024);
        const buffer = Buffer.alloc(length);
        let read = 0;
        const fd = fs.openSync(file, 'r');
        try {
            read = fs.readSync(fd, buffer, 0, length, state.offset);
        } finally {
            fs.closeSync(fd);
        }
        state.offset += read;
        const parts = (state.pending + buffer.subarray(0, read).toString('utf8')).split('\n');
        state.pending = parts.pop() ?? '';
        for (const line of parts) {
            const lineNumber = state.line;
            state.line += 1;
            if (!line.trim()) continue;
            let obj;
            try { obj = JSON.parse(line); } catch { continue; }
            const eventId = `tr-${crypto.createHash('sha256')
                .update(`${task.taskId}:${lineNumber}:${line}`)
                .digest('hex').slice(0, 32)}`;
            try {
                if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
                    const text = obj.message.content
                        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
                        .map((part) => part.text)
                        .join('\n');
                    const usage = transcriptUsage(obj.message);
                    const model = typeof obj.message?.model === 'string'
                        && obj.message.model.length > 0 && obj.message.model.length <= 128
                        ? obj.message.model : null;
                    if (usage) {
                        state.pendingUsage = mergeTranscriptUsage(state.pendingUsage, usage);
                        state.pendingUsageModel = model || state.pendingUsageModel;
                    }
                    if (text.length > 0) {
                        const body = { type: 'assistant-message', content: text, eventId };
                        if (state.pendingUsage) body.usage = state.pendingUsage;
                        if (state.pendingUsageModel) body.model = state.pendingUsageModel;
                        this.appendEvent(task.relay.sessionId, body);
                        state.pendingUsage = null;
                        state.pendingUsageModel = null;
                    }
                } else if (obj.type === 'system' && obj.subtype === 'turn_duration') {
                    const body = { type: 'turn-end', status: 'completed', eventId };
                    if (state.pendingUsage) body.usage = state.pendingUsage;
                    if (state.pendingUsageModel) body.model = state.pendingUsageModel;
                    this.appendEvent(task.relay.sessionId, body);
                    state.pendingUsage = null;
                    state.pendingUsageModel = null;
                }
            } catch (error) {
                this.onLog(`managed transcript ${task.taskId}: ${error.code || error.message}`);
            }
        }
    }

    syncGroups(results) {
        if (typeof this.registerGroup !== 'function') return;
        const byTask = new Map(results.map((entry) => [entry.task.taskId, entry]));
        this.groupsByParentSession.clear();
        for (const root of listTaskRoots(this.stateHome)) {
            let group;
            try {
                group = readGroupForTask(this.stateHome, root.task.taskId);
            } catch (error) {
                this.onLog(`managed group ${root.task.taskId} skipped: ${error.code || error.message}`);
                continue;
            }
            if (!group || group.parentTaskId !== root.task.taskId) continue;
            const parent = byTask.get(group.parentTaskId);
            if (!parent?.task.relay?.sessionId) continue;
            const children = [];
            let incomplete = false;
            for (const taskId of group.children) {
                const child = byTask.get(taskId);
                if (!child?.task.relay?.sessionId) {
                    incomplete = true;
                    break;
                }
                children.push({ taskId, sessionId: child.task.relay.sessionId });
            }
            if (incomplete) {
                this.onLog(`managed group ${group.groupId} waiting for child relay bindings`);
                continue;
            }
            const payload = {
                groupId: group.groupId,
                tokenHash: crypto.createHash('sha256')
                    .update(group.groupToken, 'utf8').digest('hex'),
                parentTaskId: group.parentTaskId,
                parentSessionId: parent.task.relay.sessionId,
                projectRoot: group.projectRoot,
                children,
                state: group.state,
                revision: group.revision,
                timing: group.timing,
            };
            const hash = crypto.createHash('sha256')
                .update(JSON.stringify(payload), 'utf8').digest('hex');
            if (this.groupSyncHashes.get(group.groupId) !== hash) {
                try {
                    this.registerGroup(payload);
                    this.groupSyncHashes.set(group.groupId, hash);
                } catch (error) {
                    this.groupSyncHashes.delete(group.groupId);
                    this.onLog(`managed group ${group.groupId} not registered: ${error.code || error.message}`);
                }
            }
            this.groupsByParentSession.set(parent.task.relay.sessionId, {
                item: parent,
                group,
            });
        }
    }

    collectUserTimeouts() {
        if (typeof this.takeGroupUserTimeouts !== 'function') return;
        for (const entry of this.takeGroupUserTimeouts()) {
            if (entry?.requestId) this.pendingUserTimeouts.set(entry.requestId, entry);
        }
    }

    flushUserTimeouts(results) {
        for (const [requestId, timeout] of this.pendingUserTimeouts) {
            const item = results.find((entry) => entry.task.taskId === timeout.taskId);
            if (!item) continue;
            const task = item.task;
            if (task.state === 'stopped') {
                this.pendingUserTimeouts.delete(requestId);
                continue;
            }
            if (!task.native?.shortId) {
                // There is no live native turn to stop; record the timeout and
                // let the normal reconcile path own the stopped state.
                this.pendingUserTimeouts.delete(requestId);
                continue;
            }
            try {
                stopManagedTask({
                    claudePath: this.claudePath,
                    env: item.env,
                    cwd: task.cwd,
                    shortId: task.native.shortId,
                });
            } catch (error) {
                this.onLog(`managed user timeout stop failed: ${error.code || error.message}`);
                continue;
            }
            try {
                this.stopInput?.(task.taskId);
            } catch {
                // PTY cleanup is best effort after the native stop.
            }
            task.state = 'stopped';
            task.reasonCode = 'user_timeout';
            task.reasonMessage = 'User decision window expired';
            writeTask(item.paths.taskFile, task, this.now());
            if (this.updateState && task.relay?.sessionId) {
                this.updateState({
                    sessionId: task.relay.sessionId,
                    state: 'stopped',
                    reasonCode: 'user_timeout',
                    reasonMessage: task.reasonMessage,
                });
            }
            this.pendingUserTimeouts.delete(requestId);
            this.onLog(`managed child ${task.taskId} stopped after user timeout`);
        }
    }

    async wakeParent(info) {
        if (typeof this.notifyParentCb !== 'function' || !info?.requestId
            || this.wokenParents.has(info.requestId)) return;
        const entry = this.groupsByParentSession.get(info.parentSessionId);
        if (!entry) return;
        this.wokenParents.add(info.requestId);
        if (this.wokenParents.size > 1000) {
            this.wokenParents.delete(this.wokenParents.values().next().value);
        }
        try {
            await this.notifyParentCb(entry.item.task, entry.item.paths, info);
        } catch (error) {
            this.onLog(`managed parent wake failed: ${error.code || error.message}`);
        }
    }

    async scan() {
        if (this.scanning) return [];
        this.scanning = true;
        const results = [];
        try {
            for (const root of listTaskRoots(this.stateHome)) {
                try {
                    const reconciled = this.reconcileTask(root);
                    let relay = reconciled.task.relay;
                    if (!relay) {
                        relay = await this.ensureRelay(reconciled.task, reconciled);
                        reconciled.task.relay = relay;
                        this.onLog(`managed task ${reconciled.task.taskId} bound to ${relay.sessionId}`);
                    }
                    if (this.isClosed?.(relay.sessionId)) {
                        if (reconciled.task.state !== 'stopped') {
                            if (reconciled.task.native?.shortId) {
                                try {
                                    stopManagedTask({
                                        claudePath: this.claudePath,
                                        env: reconciled.env,
                                        cwd: reconciled.task.cwd,
                                        shortId: reconciled.task.native.shortId,
                                    });
                                } catch (error) {
                                    this.onLog(`managed close stop failed: ${error.code || error.message}`);
                                }
                            }
                            reconciled.task.state = 'stopped';
                            reconciled.task.reasonCode = 'stopped_by_user';
                            reconciled.task.reasonMessage = 'Closed from phone';
                            writeTask(reconciled.paths.taskFile, reconciled.task, this.now());
                            if (this.updateState) {
                                this.updateState({
                                    sessionId: relay.sessionId,
                                    state: 'stopped',
                                    reasonCode: reconciled.task.reasonCode,
                                    reasonMessage: reconciled.task.reasonMessage,
                                });
                            }
                        }
                        results.push({
                            task: reconciled.task,
                            paths: reconciled.paths,
                            relay,
                            changed: true,
                        });
                        continue;
                    }
                    if (this.updateState && reconciled.task.relay?.sessionId) {
                        this.updateState({
                            sessionId: reconciled.task.relay.sessionId,
                            state: reconciled.task.state,
                            reasonCode: reconciled.task.reasonCode || null,
                            reasonMessage: reconciled.task.reasonMessage || null,
                        });
                    }
                    if (this.updatePresence && reconciled.task.relay?.sessionId) {
                        this.updatePresence({
                            sessionId: reconciled.task.relay.sessionId,
                            localPresent: this.hasPresence(reconciled.paths),
                        });
                    }
                    this.ingestTranscript(reconciled.task, reconciled.env);
                    if (this.pumpInput) {
                        try {
                            await this.pumpInput(reconciled.task, reconciled.env);
                        } catch (error) {
                            this.onLog(`managed input ${reconciled.task.taskId}: ${error.code || error.message}`);
                        }
                    }
                    results.push({
                        task: reconciled.task,
                        paths: reconciled.paths,
                        relay,
                        changed: reconciled.changed || !reconciled.task.relay,
                    });
                } catch (error) {
                    this.onLog(`managed task ${root.task.taskId} skipped: ${error.code || error.message}`);
                }
            }
            this.syncGroups(results);
            this.collectUserTimeouts();
            this.flushUserTimeouts(results);
        } finally {
            this.scanning = false;
        }
        return results;
    }

    start() {
        if (this.timer) return;
        const tick = () => {
            this.scan().catch((error) => this.onLog(`managed scan failed: ${error.code || error.message}`));
        };
        tick();
        this.timer = setInterval(tick, this.scanMs);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
