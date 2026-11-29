#!/usr/bin/env node
// Offline task-group end to end: real Claude Code background sessions (parent
// idle, child runs a tool), fake loopback provider, local group CLI decision,
// child hook consumption. No real provider, credential, phone, ADB or deploy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFakeProvider } from '../packages/cli/src/testing/fake-provider.mjs';
import { createRelay } from '../packages/server/src/relay.mjs';
import {
    createTaskRoot, readGroupForTask, setRelayBinding,
} from '../packages/cli/src/managed/task-root.mjs';
import { startManagedTask, stopManagedTask } from '../packages/cli/src/managed/native-bg.mjs';
import { ManagedRegistry } from '../packages/cli/src/managed/registry.mjs';
import { ManagedInputBridge } from '../packages/cli/src/managed/input-bridge.mjs';

const ROOT = path.resolve('.local/e2e-managed-group');
const CLAUDE = process.env.MSC_E2E_CLAUDE || findClaude();
const MODEL = process.env.MSC_E2E_MODEL || 'claude-sonnet-5';
const CLI = fileURLToPath(new URL('../packages/cli/src/managed/cli.mjs', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findClaude() {
    const result = spawnSync('which', ['claude'], { encoding: 'utf8' });
    if (result.status !== 0) {
        console.error('managed-group-e2e: claude not found');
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
    for (const file of [path.join(home, '.claude.json'), path.join(config, '.claude.json')]) {
        let parsed = {};
        try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { parsed = {}; }
        parsed.hasCompletedOnboarding = true;
        parsed.projects = parsed.projects && typeof parsed.projects === 'object'
            ? parsed.projects : {};
        parsed.projects[cwd] = { allowedTools: [], hasTrustDialogAccepted: true };
        writePrivate(file, JSON.stringify(parsed));
    }
}

async function json(url, options = {}) {
    const response = await fetch(url, options);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { status: response.status, body };
}

async function waitFor(label, fn, timeoutMs = 40000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await fn();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(`timeout: ${label}`);
}

function runCli(args, env, cwd) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { env, cwd });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
}

async function main() {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    const run = fs.mkdtempSync(path.join(ROOT, 'run-'));
    fs.chmodSync(run, 0o700);
    const home = path.join(run, 'home');
    const config = path.join(run, 'config');
    const work = path.join(run, 'work');
    const childWork = path.join(work, 'child');
    const tmp = path.join(run, 'tmp');
    const stateHome = path.join(run, 'msc');
    const profileConfig = path.join(run, 'profiles.json');
    for (const dir of [home, config, work, childWork, tmp, stateHome]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(profileConfig, '{}\n', { mode: 0o600 });
    trust(home, config, work);
    trust(home, config, childWork);

    const target = path.join(childWork, 'group-tool-target');
    const provider = await createFakeProvider({
        marker: 'GROUP-E2E-OK',
        toolUse: { name: 'Bash', input: { command: `touch '${target}'` } },
        toolUseMinToolCount: 1,
    });
    const relay = await createRelay({ port: 0 });
    const parentShort = [];
    const childShort = [];
    let registry = null;
    let input = null;
    try {
        const makeSession = async (profileId) => {
            const session = await json(`${relay.url}/v1/sessions`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${relay.managerToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    provider: {
                        id: profileId,
                        model: MODEL,
                        effort: 'low',
                        transport: 'anthropic-compatible-sse',
                    },
                }),
            });
            if (session.status !== 201) throw new Error(`session create ${session.status}`);
            return session.body;
        };
        const parentSession = await makeSession('deepseek');
        const childSession = await makeSession('kimi');
        const parentId = `tsk_${'a'.repeat(32)}`;
        const childId = `tsk_${'b'.repeat(32)}`;
        const parentRoot = createTaskRoot({
            stateHome,
            taskId: parentId,
            name: 'msc-group-parent',
            cwd: work,
            profileId: 'deepseek',
            model: MODEL,
            profileConfigPath: profileConfig,
        });
        const childRoot = createTaskRoot({
            stateHome,
            taskId: childId,
            name: 'msc-group-child',
            cwd: childWork,
            profileId: 'kimi',
            model: MODEL,
            profileConfigPath: profileConfig,
        });
        const parentHook = fs.readFileSync(parentRoot.paths.hookTokenFile, 'utf8').trim();
        const childHook = fs.readFileSync(childRoot.paths.hookTokenFile, 'utf8').trim();
        relay.registerManagedTask({
            sessionId: parentSession.sessionId,
            taskId: parentId,
            hookToken: parentHook,
            cwd: work,
            name: 'msc-group-parent',
        });
        relay.registerManagedTask({
            sessionId: childSession.sessionId,
            taskId: childId,
            hookToken: childHook,
            cwd: childWork,
            name: 'msc-group-child',
            profileId: 'kimi',
            model: MODEL,
        });
        setRelayBinding(parentRoot.paths.taskFile, {
            url: relay.url, sessionId: parentSession.sessionId,
        });
        setRelayBinding(childRoot.paths.taskFile, {
            url: relay.url, sessionId: childSession.sessionId,
        });

        const env = {
            HOME: home,
            PATH: `${path.dirname(CLAUDE)}:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
            TMPDIR: tmp,
            XDG_STATE_HOME: run,
            CLAUDE_CONFIG_DIR: config,
            ANTHROPIC_BASE_URL: provider.url,
            ANTHROPIC_AUTH_TOKEN: 'fake-token',
            DISABLE_TELEMETRY: '1',
            DISABLE_ERROR_REPORTING: '1',
            DISABLE_AUTOUPDATER: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
        };
        const parentStart = startManagedTask({
            claudePath: CLAUDE,
            env,
            cwd: work,
            name: 'msc-group-parent',
            model: MODEL,
            settingsPath: parentRoot.paths.hookSettings,
            prompt: 'stand by for group decisions',
        });
        parentShort.push(parentStart.shortId);
        console.log(`started parent ${parentStart.shortId}`);

        const created = await runCli(['group', 'create', '--parent', parentId], env, run);
        if (created.status !== 0) throw new Error(`group create: ${created.stderr}`);
        const added = await runCli(['group', 'add-child', parentId, childId], env, run);
        if (added.status !== 0) throw new Error(`group add: ${added.stderr}`);
        const group = readGroupForTask(stateHome, parentId);
        console.log(`group ${group.groupId} rev ${group.revision}`);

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
            registerManagedTask: () => {
                throw new Error('TASK_ALREADY_REGISTERED');
            },
            appendEvent: (sessionId, event) => relay.appendManagedEvent(sessionId, event),
            pumpInput: (task, taskEnv) => input.pump(task, taskEnv),
            registerGroup: (payload) => relay.registerGroup(payload),
            notifyParent: (task) => {
                console.log(`parent wake for ${task.taskId}`);
                return false;
            },
            takeGroupUserTimeouts: () => relay.takeGroupUserTimeouts(),
            stopInput: (taskId) => input.kill(taskId),
            scanMs: 200,
        });
        registry.start();
        await waitFor('group registration', async () => {
            const inbox = await runCli(
                ['group', 'inbox', '--json', '--group', group.groupId], env, work,
            );
            return inbox.status === 0;
        }, 10000);
        const childStart = startManagedTask({
            claudePath: CLAUDE,
            env,
            cwd: childWork,
            name: 'msc-group-child',
            model: MODEL,
            settingsPath: childRoot.paths.hookSettings,
            prompt: 'run the tool',
        });
        childShort.push(childStart.shortId);
        console.log(`started child ${childStart.shortId}`);

        const request = await waitFor('pending parent request', async () => {
            const inbox = await runCli(
                ['group', 'inbox', '--json', '--group', group.groupId], env, work,
            );
            if (inbox.status !== 0) return null;
            return JSON.parse(inbox.stdout).requests?.[0] || null;
        });
        console.log(`request ${request.requestId} ${request.risk} ${request.allowedActions}`);
        if (request.risk !== 'medium') throw new Error(`unexpected risk ${request.risk}`);

        const decided = await runCli(
            ['group', 'decide', request.requestId, 'allow', '--group', group.groupId],
            env,
            work,
        );
        if (decided.status !== 0) throw new Error(`decide: ${decided.stderr}`);
        console.log(`decided ${decided.stdout.trim()}`);
        await waitFor('tool target', async () => fs.existsSync(target));
        await waitFor('turn end', async () => {
            const events = await json(
                `${relay.url}/v1/sessions/${childSession.sessionId}/events?after=0`,
                { headers: { authorization: `Bearer ${childSession.clientToken}` } },
            );
            return (events.body?.events || []).find((event) => event.type === 'turn-end'
                && event.status === 'completed');
        });
        await waitFor('group command executed', async () => (
            relay.groupStore.lastCommand(group.groupId)?.status === 'executed'
        ));
        const audit = relay.groupStore.get(group.groupId).audit;
        const auditTypes = audit.map((entry) => entry.type);
        if (!auditTypes.includes('parent-requested') || !auditTypes.includes('parent-decided')) {
            throw new Error(`audit missing: ${auditTypes.join(',')}`);
        }
        registry.stop();
        input.close();
        for (const shortId of childShort) {
            stopManagedTask({ claudePath: CLAUDE, env, cwd: childWork, shortId });
        }
        childShort.length = 0;
        console.log('managed-group-e2e PASS');
        console.log(JSON.stringify({
            run,
            groupId: group.groupId,
            requestId: request.requestId,
            audit: auditTypes,
            providerRequests: provider.requests.length,
        }, null, 2));
    } finally {
        if (registry) registry.stop();
        if (input) input.close();
        for (const shortId of childShort) {
            try { stopManagedTask({ claudePath: CLAUDE, env, cwd: childWork, shortId }); } catch {}
        }
        for (const shortId of parentShort) {
            try { stopManagedTask({ claudePath: CLAUDE, env, cwd: work, shortId }); } catch {}
        }
        await provider.close();
        await relay.close();
    }
}

main().catch((error) => {
    console.error(`managed-group-e2e FAIL: ${error.code || error.message}`);
    if (error.stdout) console.error(String(error.stdout).trim());
    if (error.stderr) console.error(String(error.stderr).trim());
    process.exitCode = 1;
});
