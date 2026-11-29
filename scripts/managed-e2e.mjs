#!/usr/bin/env node
// Offline managed-task end to end: real Claude Code background session, fake
// loopback provider, relay hook decision, phone-style allow, Stop.
// No real provider, credential, phone, ADB or deployment.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFakeProvider } from '../packages/cli/src/testing/fake-provider.mjs';
import { createRelay } from '../packages/server/src/relay.mjs';
import { createTaskRoot, setRelayBinding } from '../packages/cli/src/managed/task-root.mjs';
import { startManagedTask, stopManagedTask } from '../packages/cli/src/managed/native-bg.mjs';
import { ManagedRegistry } from '../packages/cli/src/managed/registry.mjs';
import { ManagedInputBridge } from '../packages/cli/src/managed/input-bridge.mjs';

const ROOT = path.resolve('.local/e2e-managed');
const CLAUDE = process.env.MSC_E2E_CLAUDE || findClaude();
const MODEL = process.env.MSC_E2E_MODEL || 'claude-sonnet-5';
const QUESTION_MODE = process.env.MSC_E2E_QUESTION === '1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findClaude() {
    const result = spawnSync('which', ['claude'], { encoding: 'utf8' });
    if (result.status !== 0) {
        console.error('managed-e2e: claude not found');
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

async function main() {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    const run = fs.mkdtempSync(path.join(ROOT, 'run-'));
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
        marker: 'E2E-OK',
        toolUse: QUESTION_MODE
            ? {
                name: 'AskUserQuestion',
                input: {
                    questions: [{
                        question: 'Pick one',
                        header: 'Pick',
                        options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }],
                        multiSelect: false,
                    }],
                },
            }
            : { name: 'Bash', input: { command: `touch '${target}'` } },
        toolUseMinToolCount: 1,
    });
    const relay = await createRelay({ port: 0 });
    let shortId = null;
    let env = {};
    let registry = null;
    let input = null;
    try {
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

        const taskId = `tsk_${'e'.repeat(32)}`;
        const { paths } = createTaskRoot({
            stateHome,
            taskId,
            name: 'msc-e2e',
            cwd: work,
            profileId: 'deepseek',
            model: MODEL,
            profileConfigPath: profileConfig,
        });
        const hookToken = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
        relay.registerManagedTask({
            sessionId, taskId, hookToken, cwd: work,
        });
        setRelayBinding(paths.taskFile, { url: relay.url, sessionId });

        env = {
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
            name: 'msc-e2e',
            model: MODEL,
            settingsPath: paths.hookSettings,
            prompt: 'run the tool',
        });
        shortId = started.shortId;
        console.log(`started ${shortId}`);

        input = new ManagedInputBridge({
            relay,
            claudePath: CLAUDE,
            onLog: (message) => console.log(`input: ${message}`),
        });
        registry = new ManagedRegistry({
            stateHome,
            relayUrl: relay.url,
            managerToken: relay.managerToken,
            claudePath: CLAUDE,
            envForTask: () => env,
            registerManagedTask: (binding) => relay.registerManagedTask(binding),
            appendEvent: (sessionId, event) => relay.appendManagedEvent(sessionId, event),
            pumpInput: (task, taskEnv) => input.pump(task, taskEnv),
            scanMs: 200,
        });
        registry.start();

        const requestType = QUESTION_MODE ? 'question-request' : 'permission-request';
        const approval = await waitFor(QUESTION_MODE ? 'question request' : 'permission request', async () => {
            const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
                headers: { authorization: `Bearer ${clientToken}` },
            });
            return (events.body?.events || []).find((event) => event.type === requestType);
        });
        console.log('request', approval.requestId, approval.risk, approval.allowedActions);
        const command = QUESTION_MODE
            ? {
                commandId: `cmd_${crypto.randomUUID()}`,
                type: 'question-answer',
                relaySessionId: sessionId,
                payload: {
                    requestId: approval.requestId,
                    answers: { 'Pick one': 'A' },
                },
            }
            : {
                commandId: `cmd_${crypto.randomUUID()}`,
                type: 'permission-decision',
                relaySessionId: sessionId,
                payload: {
                    requestId: approval.requestId,
                    nonce: approval.nonce,
                    actionFingerprint: approval.actionFingerprint,
                    decision: 'allow',
                },
            };
        const decided = await json(`${relay.url}/v1/sessions/${sessionId}/commands`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${clientToken}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify(command),
        });
        if (decided.status !== 202) throw new Error(`decision ${decided.status} ${JSON.stringify(decided.body)}`);
        if (!QUESTION_MODE) await waitFor('tool target', async () => fs.existsSync(target));
        await waitFor('turn end', async () => {
            const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
                headers: { authorization: `Bearer ${clientToken}` },
            });
            return (events.body?.events || []).find((event) => event.type === 'turn-end'
                && event.status === 'completed');
        });
        if (!QUESTION_MODE) {
            const message = await json(`${relay.url}/v1/sessions/${sessionId}/messages`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${clientToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    commandId: `cmd_${crypto.randomUUID()}`,
                    type: 'message',
                    relaySessionId: sessionId,
                    payload: { content: 'E2E-MSG' },
                    expectedRevision: relay.sessions.get(sessionId).controlRevision,
                }),
            });
            if (message.status !== 202) throw new Error(`message ${message.status}`);
            await waitFor('second turn end', async () => {
                const events = await json(`${relay.url}/v1/sessions/${sessionId}/events?after=0`, {
                    headers: { authorization: `Bearer ${clientToken}` },
                });
                return (events.body?.events || []).filter((event) => event.type === 'turn-end').length >= 2;
            });
        }
        if (registry) registry.stop();
        if (input) input.close();
        stopManagedTask({ claudePath: CLAUDE, env, cwd: work, shortId });
        shortId = null;
        console.log('managed-e2e PASS');
        console.log(JSON.stringify({
            run,
            sessionId,
            taskId,
            toolTarget: target,
            providerRequests: provider.requests.length,
        }, null, 2));
    } finally {
        if (registry) registry.stop();
        if (input) input.close();
        if (shortId) {
            try { stopManagedTask({ claudePath: CLAUDE, env, cwd: work, shortId }); } catch {}
        }
        await provider.close();
        await relay.close();
    }
}

main().catch((error) => {
    console.error(`managed-e2e FAIL: ${error.code || error.message}`);
    process.exitCode = 1;
});
