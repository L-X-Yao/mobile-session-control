// Phone task-start API: whitelist, default-off and no cwd/arg injection.
// Loopback fake relay only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../../server/src/relay.mjs';

const PROVIDERS = [{
    id: 'fake', label: 'Fake', model: 'm1-demo', effort: 'low',
    transport: 'openai-compatible-sse', enabled: true,
}];
const PROJECTS = [{ id: 'proj_a', label: 'Project A' }];

async function call(url, { token = null, method = 'GET', body = undefined } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}

async function pair(relay) {
    const response = await call(`${relay.url}/v1/pair`, {
        method: 'POST', body: { code: relay.pairingCode },
    });
    assert.equal(response.status, 200);
    return response.body.token;
}

test('start projects expose labels only to the pair token', async (t) => {
    const relay = await createRelay({
        port: 0,
        providers: PROVIDERS,
        taskStart: { enabled: false, projects: PROJECTS, start: async () => ({}) },
    });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const projects = await call(`${relay.url}/v1/start/projects`, { token: pairToken });
    assert.equal(projects.status, 200);
    assert.equal(projects.body.enabled, false);
    assert.deepEqual(projects.body.projects, PROJECTS);
    assert.equal(JSON.stringify(projects.body).includes('cwd'), false);

    const created = await call(`${relay.url}/v1/sessions`, {
        token: pairToken,
        method: 'POST',
        body: {
            provider: {
                id: 'fake', model: 'm1-demo', effort: 'low',
                transport: 'openai-compatible-sse',
            },
        },
    });
    assert.equal(created.status, 201);
    const forbidden = await call(`${relay.url}/v1/start/projects`, {
        token: created.body.clientToken,
    });
    assert.equal(forbidden.status, 403);
    assert.equal((await call(`${relay.url}/v1/start/projects`)).status, 401);
});

test('start is default-off and rejects cwd or unknown projects', async (t) => {
    let starts = 0;
    const relay = await createRelay({
        port: 0,
        providers: PROVIDERS,
        taskStart: {
            enabled: false,
            projects: PROJECTS,
            start: async () => { starts += 1; return { taskId: 'tsk_x' }; },
        },
    });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const disabled = await call(`${relay.url}/v1/start`, {
        token: pairToken,
        method: 'POST',
        body: { projectId: 'proj_a', goal: 'do work' },
    });
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.error, 'start_disabled');
    assert.equal(starts, 0);

    const enabled = await createRelay({
        port: 0,
        providers: PROVIDERS,
        taskStart: {
            enabled: true,
            projects: PROJECTS,
            start: async () => { starts += 1; return { taskId: 'tsk_x' }; },
        },
    });
    t.after(() => enabled.close());
    const token = await pair(enabled);

    const unknown = await call(`${enabled.url}/v1/start`, {
        token, method: 'POST', body: { projectId: 'proj_missing', goal: 'x' },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'unknown_project');
    const extra = await call(`${enabled.url}/v1/start`, {
        token,
        method: 'POST',
        body: { projectId: 'proj_a', goal: 'x', cwd: '/tmp' },
    });
    assert.equal(extra.status, 400);
    assert.equal(extra.body.error, 'invalid_start_request');
    for (const goal of ['', '   ', '-danger', 'x'.repeat(2001), 'bad\u0000goal']) {
        const response = await call(`${enabled.url}/v1/start`, {
            token, method: 'POST', body: { projectId: 'proj_a', goal },
        });
        assert.equal(response.status, 400);
        assert.equal(response.body.error, 'invalid_start_goal');
    }
    assert.equal(starts, 0);

    const ok = await call(`${enabled.url}/v1/start`, {
        token,
        method: 'POST',
        body: { projectId: 'proj_a', goal: '  implement feature  ' },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.taskId, 'tsk_x');
    assert.equal(ok.body.projectId, 'proj_a');
    assert.equal(starts, 1);
});

test('start maps whitelist and cwd changes fail closed', async (t) => {
    let mode = 'changed';
    const relay = await createRelay({
        port: 0,
        providers: PROVIDERS,
        taskStart: {
            enabled: true,
            projects: PROJECTS,
            start: async () => {
                const error = new Error(mode === 'changed' ? 'START_CWD_CHANGED'
                    : 'BACKGROUND_START_FAILED');
                error.code = mode === 'changed' ? 'START_CWD_CHANGED'
                    : 'BACKGROUND_START_FAILED';
                throw error;
            },
        },
    });
    t.after(() => relay.close());
    const token = await pair(relay);
    let response = await call(`${relay.url}/v1/start`, {
        token, method: 'POST', body: { projectId: 'proj_a', goal: 'x' },
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'START_CWD_CHANGED');

    mode = 'failed';
    response = await call(`${relay.url}/v1/start`, {
        token, method: 'POST', body: { projectId: 'proj_a', goal: 'x' },
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'start_failed');
});
