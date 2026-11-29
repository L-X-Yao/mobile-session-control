#!/usr/bin/env node
// Offline managed-task failure paths: relay loss while a hook is blocked, and
// the native background process dying mid-turn. Real Claude Code background
// session, fake loopback provider. No real provider, credential, phone, ADB or
// deployment.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFakeProvider } from '../packages/cli/src/testing/fake-provider.mjs';
import { createRelay } from '../packages/server/src/relay.mjs';
import { createTaskRoot, setRelayBinding } from '../packages/cli/src/managed/task-root.mjs';
import {
    listBackgroundAgents,
    selectAgent,
    startManagedTask,
    stopManagedTask,
} from '../packages/cli/src/managed/native-bg.mjs';
import { ManagedRegistry } from '../packages/cli/src/managed/registry.mjs';

const ROOT = path.resolve('.local/e2e-managed-failure');
const CLAUDE = process.env.MSC_E2E_CLAUDE || findClaude();
const MODEL = process.env.MSC_E2E_MODEL || 'claude-sonnet-5';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findClaude() {
    const result = spawnSync('which', ['claude'], { encoding: 'utf8' });
    if (result.status !== 0) {
        console.error('managed-failure-e2e: claude not found');
        process.exit(2);
    }
    return result.stdout.trim();
}

function writePrivate(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
}

function trust(home, config, cwd) {
    const value = JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [cwd]: { allowedTools: [], hasTrustDialogAccepted: true } },
    });
    writePrivate(path.join(home, '.claude.json'), value);
    writePrivate(path.join(config, '.claude.json'), value);
}

async function json(url, options = {}) {
    const response = await fetch(url, options);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { status: response.status, body };
}

async function waitFor(label, fn, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await fn();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(`timeout: ${label}`);
}

async function createContext(label) {
    const run = fs.mkdtempSync(path.join(ROOT, `${label}-`));
    fs.chmodSync(run, 0o700);
    const home = path.join(run, 'home');
    const config = path.join(run, 'config');
    const work = path.join(run, 'work');
    const tmp = path.join(run, 'tmp');
    const stateHome = path.join(run, 'state');
    const profileConfig = path.join(run, 'profiles.json');
    for (const dir of [home, config, work, tmp, stateHome]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(profileConfig, '{}\n', { mode: 0o600 });
    trust(home, config, work);

    const target = path.join(work, 'tool-target');
    const provider = await createFakeProvider({
        marker: 'FAILURE-E2E',
        toolUse: { name: 'Bash', input: { command: `touch '${target}'` } },
        toolUseMinToolCount: 1,
    });
    const relay = await createRelay({ port: 0 });
    const session = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'deepseek',
                model: MODEL,
                effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    if (session.status !== 201) throw new Error(`session create ${session.status}`);
    const { sessionId, clientToken } = session.body;

    const taskId = `tsk_${crypto.randomBytes(16).toString('hex')}`;
    const { paths } = createTaskRoot({
        stateHome,
        taskId,
        name: `msc-failure-${label}`,
        cwd: work,
        profileId: 'deepseek',
        model: MODEL,
        profileConfigPath: profileConfig,
    });
    const hookToken = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
    relay.registerManagedTask({ sessionId, taskId, hookToken, cwd: work });
    setRelayBinding(paths.taskFile, { url: relay.url, sessionId });

    const env = {
        HOME: home,
        PATH: `${path.dirname(CLAUDE)}:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
        TMPDIR: tmp,
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: provider.url,
        ANTHROPIC_AUTH_TOKEN: 'fake-token',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    };
    const started = startManagedTask({
        claudePath: CLAUDE,
        env,
        cwd: work,
        name: `msc-failure-${label}`,
        model: MODEL,
        settingsPath: paths.hookSettings,
        prompt: 'run the tool',
    });

    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: CLAUDE,
        envForTask: () => env,
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        updateState: (state) => relay.setManagedState(
            state.sessionId,
            { state: state.state, reasonCode: state.reasonCode, reasonMessage: state.reasonMessage },
        ),
        scanMs: 200,
        onLog: (message) => console.log(`registry ${label}: ${message}`),
    });
    registry.start();

    return {
        label,
        run,
        work,
        target,
        provider,
        relay,
        sessionId,
        clientToken,
        taskId,
        paths,
        env,
        shortId: started.shortId,
        registry,
        relayClosed: false,
    };
}

async function waitForRequest(ctx) {
    return waitFor('permission request', async () => {
        const events = await json(
            `${ctx.relay.url}/v1/sessions/${ctx.sessionId}/events?after=0`,
            { headers: { authorization: `Bearer ${ctx.clientToken}` } },
        );
        return (events.body?.events || []).find(
            (event) => event.type === 'permission-request',
        );
    });
}

function readTask(ctx) {
    return JSON.parse(fs.readFileSync(ctx.paths.taskFile, 'utf8'));
}

function agentFor(ctx) {
    const agents = listBackgroundAgents({
        claudePath: CLAUDE, env: ctx.env, cwd: ctx.work,
    });
    return selectAgent(agents, { shortId: ctx.shortId });
}

function readLogs(ctx) {
    const result = spawnSync(CLAUDE, ['logs', ctx.shortId], {
        env: ctx.env, cwd: ctx.work, encoding: 'utf8', timeout: 15000,
    });
    return `${result.stdout || ''}${result.stderr || ''}`;
}

function killAgent(pid) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('AGENT_PID_INVALID');
    try {
        process.kill(-pid, 'SIGKILL');
        return 'group';
    } catch {
        process.kill(pid, 'SIGKILL');
        return 'process';
    }
}

function probeAgents(ctx) {
    const result = spawnSync(CLAUDE, ['agents', '--json'], {
        env: ctx.env, cwd: ctx.work, encoding: 'utf8', timeout: 3000,
    });
    if (result.error) return { error: result.error.code || result.error.message };
    if (result.status !== 0) return { status: result.status, stderr: (result.stderr || '').slice(0, 200) };
    try {
        const agents = JSON.parse(result.stdout || '[]');
        return { agents: agents.map((agent) => ({ id: agent.id, status: agent.status, pid: agent.pid })) };
    } catch {
        return { parse: 'invalid' };
    }
}

async function closeContext(ctx) {
    ctx.registry.stop();
    if (ctx.shortId) {
        try {
            stopManagedTask({
                claudePath: CLAUDE, env: ctx.env, cwd: ctx.work, shortId: ctx.shortId,
            });
        } catch {}
    }
    await ctx.provider.close();
    if (!ctx.relayClosed) {
        try { await ctx.relay.close(); } catch {}
    }
}

async function relayDropScenario() {
    const ctx = await createContext('relay-drop');
    try {
        const request = await waitForRequest(ctx);
        console.log(`relay-drop: request ${request.requestId}`);
        // Stop reconcile before the relay disappears; the task itself stays up.
        ctx.registry.stop();
        await ctx.relay.close();
        ctx.relayClosed = true;

        const agent = await waitFor('agent leaves busy', async () => {
            const current = agentFor(ctx);
            return !current || current.status !== 'busy' ? (current || { status: 'missing' }) : null;
        }, 15000);
        await sleep(1000);
        if (fs.existsSync(ctx.target)) throw new Error('RELAY_DROP_TOOL_EXECUTED');
        const logs = readLogs(ctx);
        const hookError = /MSC_HOOK_(?:RELAY_UNAVAILABLE|POLL_FAILED|TIMEOUT)/.exec(logs)?.[0] || null;
        return {
            scenario: 'relay-drop',
            requestId: request.requestId,
            targetExecuted: false,
            agentStatus: agent.status,
            hookError,
            relayClosed: true,
        };
    } finally {
        await closeContext(ctx);
    }
}

async function daemonDeathScenario() {
    const ctx = await createContext('daemon-death');
    try {
        const request = await waitForRequest(ctx);
        console.log(`daemon-death: request ${request.requestId}`);
        const agent = await waitFor('agent pid', async () => {
            const current = agentFor(ctx);
            return current?.pid ? current : null;
        }, 15000);
        const nativePid = readTask(ctx).native?.pid;
        let supervisorPid = null;
        try {
            const roster = JSON.parse(fs.readFileSync(
                path.join(ctx.env.CLAUDE_CONFIG_DIR, 'daemon', 'roster.json'), 'utf8',
            ));
            supervisorPid = roster.supervisorPid;
        } catch {}
        const killed = [];
        // Kill the supervisor first so it cannot respawn the worker, then the
        // worker and the pid recorded by the registry.
        for (const pid of new Set(
            [supervisorPid, agent.pid, nativePid].filter(Number.isInteger),
        )) {
            killed.push({ pid, mode: killAgent(pid) });
        }
        console.log(`daemon-death: supervisor=${supervisorPid} killed ${JSON.stringify(killed)}`);

        let lastState = null;
        const task = await waitFor('task stopped', async () => {
            const current = readTask(ctx);
            if (current.state !== lastState) {
                lastState = current.state;
                console.log(`daemon-death: task ${current.state} reason=${current.reasonCode || 'none'}`);
                console.log(`daemon-death: agents ${JSON.stringify(probeAgents(ctx))}`);
            }
            return current.state === 'stopped' ? current : null;
        }, 45000);
        if (task.reasonCode !== 'native_missing') {
            throw new Error(`DAEMON_DEATH_REASON_${task.reasonCode || 'none'}`);
        }
        await waitFor('relay state stopped', async () => {
            const session = ctx.relay.sessions.get(ctx.sessionId);
            return session?.managedState === 'stopped';
        }, 5000);
        if (fs.existsSync(ctx.target)) throw new Error('DAEMON_DEATH_TOOL_EXECUTED');
        return {
            scenario: 'daemon-death',
            requestId: request.requestId,
            supervisorPid,
            killed,
            taskState: task.state,
            reasonCode: task.reasonCode,
            targetExecuted: false,
            relayState: 'stopped',
        };
    } finally {
        await closeContext(ctx);
    }
}

async function main() {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    const results = [];
    try {
        results.push(await relayDropScenario());
        results.push(await daemonDeathScenario());
        console.log('managed-failure-e2e PASS');
        console.log(JSON.stringify({ status: 'PASS', results }, null, 2));
    } finally {
        // Individual contexts close themselves; this is only a final guard.
    }
}

main().catch((error) => {
    console.error(`managed-failure-e2e FAIL: ${error.code || error.message}`);
    process.exitCode = 1;
});
