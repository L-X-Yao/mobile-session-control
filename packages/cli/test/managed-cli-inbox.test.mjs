import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../../server/src/relay.mjs';
import { createTaskRoot, setRelayBinding } from '../src/managed/task-root.mjs';

const CLI = fileURLToPath(new URL('../src/managed/cli.mjs', import.meta.url));

async function json(url, options = {}) {
    const response = await fetch(url, options);
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
}

function runCli(args, env) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { env });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
}

test('msc inbox and decide use the local hook channel', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-cli-inbox-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const stateHome = path.join(tmp, 'msc');
    const cwd = path.join(tmp, 'work');
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const profiles = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profiles, '{}\n', { mode: 0o600 });
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const session = await json(`${relay.url}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${relay.managerToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            provider: {
                id: 'native-test', model: 'test-model', effort: 'low',
                transport: 'anthropic-compatible-sse',
            },
        }),
    });
    assert.equal(session.status, 201);
    const taskId = `tsk_${'c'.repeat(32)}`;
    const { paths } = createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-cli',
        cwd,
        profileId: 'deepseek',
        model: 'test-model',
        profileConfigPath: profiles,
    });
    const hookToken = fs.readFileSync(paths.hookTokenFile, 'utf8').trim();
    relay.registerManagedTask({
        sessionId: session.body.sessionId, taskId, hookToken, cwd,
    });
    setRelayBinding(paths.taskFile, {
        url: relay.url, sessionId: session.body.sessionId,
    });
    const created = await json(`${relay.url}/v1/hooks/requests`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${hookToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            sessionId: session.body.sessionId,
            nativeSessionId: 'native-uuid',
            toolUseId: 'toolu_cli',
            tool: 'Write',
            action: { file_path: path.join(cwd, 'x.txt') },
            nonce: 'k'.repeat(16),
        }),
    });
    assert.equal(created.status, 201);

    const env = { ...process.env, XDG_STATE_HOME: tmp };
    const inbox = await runCli(['inbox', '--json'], env);
    assert.equal(inbox.status, 0, inbox.stderr);
    const listed = JSON.parse(inbox.stdout).requests.find(
        (request) => request.requestId === created.body.requestId,
    );
    assert.ok(listed);
    assert.equal(listed.taskId, taskId);

    const decide = await runCli(['decide', created.body.requestId, 'allow'], env);
    assert.equal(decide.status, 0, decide.stderr);
    const polled = await json(
        `${relay.url}/v1/hooks/requests/${created.body.requestId}?nonce=${'k'.repeat(16)}`,
        { headers: { authorization: `Bearer ${hookToken}` } },
    );
    assert.equal(polled.status, 200);
    assert.equal(polled.body.decision, 'allow_once');
});
