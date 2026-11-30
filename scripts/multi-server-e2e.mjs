#!/usr/bin/env node
// Offline two-relay isolation check for the multi-server client model. Both
// relays bind ephemeral loopback ports and use fake provider metadata; no real
// provider, phone, ADB, Tailscale or deployment is touched.
import assert from 'node:assert/strict';
import { createRelay } from '../packages/server/src/relay.mjs';

const PROVIDER = (id) => ({
    id,
    label: `Fake ${id}`,
    model: 'm1-demo',
    effort: 'low',
    transport: 'openai-compatible-sse',
    enabled: true,
});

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

async function create(relay, token, providerId) {
    const response = await call(`${relay.url}/v1/sessions`, {
        token,
        method: 'POST',
        body: {
            provider: {
                id: providerId, model: 'm1-demo', effort: 'low',
                transport: 'openai-compatible-sse',
            },
        },
    });
    assert.equal(response.status, 201);
    const list = await call(`${relay.url}/v1/sessions`, { token: relay.managerToken });
    const managed = list.body.sessions.find((item) => item.sessionId === response.body.sessionId);
    assert.ok(managed);
    return { ...response.body, workerToken: managed.workerToken };
}

const a = await createRelay({ port: 0, providers: [PROVIDER('desk')] });
const b = await createRelay({ port: 0, providers: [PROVIDER('laptop')] });
try {
    const pairA = await pair(a);
    const pairB = await pair(b);
    const sessionA = await create(a, pairA, 'desk');
    const sessionB = await create(b, pairB, 'laptop');

    const listA = await call(`${a.url}/v1/sessions`, { token: pairA });
    const listB = await call(`${b.url}/v1/sessions`, { token: pairB });
    assert.deepEqual(listA.body.sessions.map((item) => item.sessionId), [sessionA.sessionId]);
    assert.deepEqual(listB.body.sessions.map((item) => item.sessionId), [sessionB.sessionId]);
    assert.notEqual(sessionA.sessionId, sessionB.sessionId);

    // A token issued by one relay is not accepted by the other.
    assert.equal((await call(`${b.url}/v1/sessions`, { token: pairA })).status, 401);
    assert.equal((await call(`${a.url}/v1/sessions`, { token: pairB })).status, 401);
    assert.equal((await call(
        `${b.url}/v1/sessions/${sessionB.sessionId}/events`,
        { token: sessionA.clientToken },
    )).status, 401);

    // Each client token can act only on its own origin session.
    assert.equal((await call(`${a.url}/v1/sessions/${sessionA.sessionId}/messages`, {
        token: sessionA.clientToken, method: 'POST', body: { content: 'desk note' },
    })).status, 201);
    assert.equal((await call(`${b.url}/v1/sessions/${sessionB.sessionId}/messages`, {
        token: sessionB.clientToken, method: 'POST', body: { content: 'laptop note' },
    })).status, 201);
    assert.equal((await call(`${b.url}/v1/sessions/${sessionA.sessionId}/messages`, {
        token: sessionB.clientToken, method: 'POST', body: { content: 'cross' },
    })).status, 404);

    const inboxA = await call(`${a.url}/v1/inbox`, { token: pairA });
    const inboxB = await call(`${b.url}/v1/inbox`, { token: pairB });
    assert.equal(inboxA.status, 200);
    assert.equal(inboxB.status, 200);
    assert.equal(inboxA.body.items.length, 0);
    assert.equal(inboxB.body.items.length, 0);

    console.log('multi-server-e2e PASS');
    console.log(JSON.stringify({
        relays: 2,
        sessions: [sessionA.sessionId, sessionB.sessionId],
        crossoverStatus: 401,
    }, null, 2));
} finally {
    await a.close();
    await b.close();
}
