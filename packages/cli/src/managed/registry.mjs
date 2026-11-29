// Managed-task registry: reconcile task roots, native background sessions and
// relay sessions. The service owns this loop; the CLI only starts task roots.
import fs from 'node:fs';
import { listTaskRoots, setRelayBinding, writeTask } from './task-root.mjs';
import { listBackgroundAgents, selectAgent } from './native-bg.mjs';

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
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
        });
        const next = { ...task, native: { ...(task.native || {}) } };
        let changed = false;
        if (agent) {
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
        return { task: next, paths, hookToken, changed };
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
