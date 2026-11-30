// Relay history/search and transcript token aggregation. Loopback fake relay
// only; no provider, phone or deployment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../../server/src/relay.mjs';
import { hydrateSession, serializeSession } from '../../server/src/relay/state.mjs';

const PROVIDERS = [{
    id: 'fake', label: 'Fake', model: 'm1-demo', effort: 'low',
    transport: 'openai-compatible-sse', enabled: true,
}];

async function call(url, {
    token = null, method = 'GET', body = undefined,
} = {}) {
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
    const data = await response.json().catch(() => null);
    return { status: response.status, body: data };
}

async function pair(relay) {
    const response = await call(`${relay.url}/v1/pair`, {
        method: 'POST', body: { code: relay.pairingCode },
    });
    assert.equal(response.status, 200);
    return response.body.token;
}

async function createSession(relay, pairToken) {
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
    const list = await call(`${relay.url}/v1/sessions`, { token: relay.managerToken });
    const managed = list.body.sessions.find((item) => item.sessionId === created.body.sessionId);
    return {
        sessionId: created.body.sessionId,
        clientToken: created.body.clientToken,
        workerToken: managed.workerToken,
    };
}

async function postEvent(relay, workerToken, sessionId, body) {
    return call(`${relay.url}/v1/sessions/${sessionId}/events`, {
        token: workerToken, method: 'POST', body,
    });
}

test('relay aggregates event usage and applies a configured price table', async (t) => {
    const relay = await createRelay({
        port: 0,
        providers: PROVIDERS,
        pricing: {
            'model-a': { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.5 },
        },
    });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);

    let response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'first answer',
        eventId: 'evt-usage-1',
        model: 'model-a',
        usage: { inputTokens: 1000, outputTokens: 400, cacheReadInputTokens: 200 },
    });
    assert.equal(response.status, 201);
    // Duplicate eventId must not double count.
    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'first answer',
        eventId: 'evt-usage-1',
        model: 'model-a',
        usage: { inputTokens: 1000, outputTokens: 400, cacheReadInputTokens: 200 },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.duplicate, true);

    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'turn-end',
        status: 'completed',
        eventId: 'evt-usage-2',
        model: 'model-a',
        usage: { outputTokens: 350 },
    });
    assert.equal(response.status, 201);

    const list = await call(`${relay.url}/v1/sessions`, { token: pairToken });
    const item = list.body.sessions.find((entry) => entry.sessionId === session.sessionId);
    assert.equal(item.usage.inputTokens, 1000);
    assert.equal(item.usage.outputTokens, 750);
    assert.equal(item.usage.cacheReadInputTokens, 200);
    assert.equal(item.usage.calls, 2);
    // (1000*1 + 750*2 + 200*0.5) / 1e6
    assert.equal(item.usage.estimatedCostUsd, 0.0026);

    const usage = await call(`${relay.url}/v1/usage`, { token: pairToken });
    assert.equal(usage.status, 200);
    assert.equal(usage.body.pricingConfigured, true);
    assert.equal(usage.body.usage.inputTokens, 1000);
    assert.equal(usage.body.usage.outputTokens, 750);
    assert.equal(usage.body.usage.calls, 2);
    assert.equal(usage.body.usage.estimatedCostUsd, 0.0026);
    assert.equal(usage.body.byModel['model-a'].estimatedCostUsd, 0.0026);
    assert.deepEqual(usage.body.unpricedModels, []);
});

test('relay rejects malformed usage and keeps unpriced models out of cost', async (t) => {
    const relay = await createRelay({
        port: 0,
        providers: PROVIDERS,
        pricing: { 'model-a': { inputPerMTok: 1 } },
    });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);

    let response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'bad',
        usage: { inputTokens: -1 },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'invalid_event_usage');
    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'bad',
        usage: { inputTokens: 1, unknownTokens: 2 },
    });
    assert.equal(response.status, 400);

    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'unpriced',
        model: 'model-b',
        usage: { inputTokens: 10 },
    });
    assert.equal(response.status, 201);
    const list = await call(`${relay.url}/v1/sessions`, { token: pairToken });
    const item = list.body.sessions.find((entry) => entry.sessionId === session.sessionId);
    assert.equal(item.usage.estimatedCostUsd, null);
    assert.deepEqual(item.usage.unpricedModels, ['model-b']);

    // Model names are untrusted event data; they must not reach Object.prototype.
    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-message',
        content: 'proto',
        model: '__proto__',
        usage: { inputTokens: 5 },
    });
    assert.equal(response.status, 201);
    assert.equal(Object.prototype.calls, undefined);
    assert.equal(Object.prototype.inputTokens, undefined);
});

test('history lists, searches and details retained sessions without tokens', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const alpha = await createSession(relay, pairToken);
    const beta = await createSession(relay, pairToken);

    await call(`${relay.url}/v1/sessions/${alpha.sessionId}/messages`, {
        token: alpha.clientToken,
        method: 'POST',
        body: { content: 'please inspect the needle-alpha result' },
    });
    await postEvent(relay, alpha.workerToken, alpha.sessionId, {
        type: 'assistant-message',
        content: 'needle-alpha completed in the worker',
        eventId: 'alpha-answer',
    });
    await postEvent(relay, alpha.workerToken, alpha.sessionId, {
        type: 'turn-end', status: 'completed', eventId: 'alpha-end',
    });
    await call(`${relay.url}/v1/sessions/${alpha.sessionId}/close`, {
        token: alpha.clientToken, method: 'POST',
    });

    await call(`${relay.url}/v1/sessions/${beta.sessionId}/messages`, {
        token: beta.clientToken,
        method: 'POST',
        body: { content: 'unrelated beta message' },
    });

    const recent = await call(`${relay.url}/v1/history?limit=10`, { token: pairToken });
    assert.equal(recent.status, 200);
    assert.equal(recent.body.items.length, 2);
    const closed = recent.body.items.find((item) => item.sessionId === alpha.sessionId);
    assert.equal(closed.closed, true);
    assert.equal(closed.lastTurn.status, 'completed');
    assert.match(closed.lastOutput, /needle-alpha/);
    assert.equal(Object.hasOwn(closed, 'workerToken'), false);
    assert.equal(Object.hasOwn(closed, 'clientToken'), false);

    const search = await call(
        `${relay.url}/v1/history?q=${encodeURIComponent('needle-alpha')}`,
        { token: pairToken },
    );
    assert.equal(search.status, 200);
    assert.equal(search.body.items.length, 1);
    assert.equal(search.body.items[0].sessionId, alpha.sessionId);
    assert.ok(search.body.items[0].matchCount >= 2);
    assert.ok(search.body.items[0].matches.every((match) => /needle-alpha/.test(match.text)));

    const detail = await call(`${relay.url}/v1/history/${alpha.sessionId}`, {
        token: pairToken,
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.sessionId, alpha.sessionId);
    assert.equal(detail.body.messages[0].content, 'please inspect the needle-alpha result');
    const types = detail.body.events.map((event) => event.type);
    assert.ok(types.includes('assistant-message'));
    assert.ok(types.includes('turn-end'));
    assert.equal(Object.hasOwn(detail.body.session, 'workerToken'), false);
    assert.equal(Object.hasOwn(detail.body.session, 'nativeSessionId'), false);

    const missing = await call(`${relay.url}/v1/history/sess_missing`, { token: pairToken });
    assert.equal(missing.status, 404);
    const longQuery = await call(`${relay.url}/v1/history?q=${'x'.repeat(129)}`, {
        token: pairToken,
    });
    assert.equal(longQuery.status, 400);
    assert.equal(longQuery.body.error, 'invalid_query');
    const unauthorized = await call(`${relay.url}/v1/history`);
    assert.equal(unauthorized.status, 401);
});

test('managed events drop only invalid usage, not the transcript event', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);

    let result = relay.appendManagedEvent(session.sessionId, {
        type: 'assistant-message',
        content: 'text must survive',
        eventId: 'managed-oversized-1',
        usage: { cacheReadInputTokens: 1_000_000_001_001 },
    });
    assert.ok(result);
    result = relay.appendManagedEvent(session.sessionId, {
        type: 'turn-end',
        status: 'completed',
        eventId: 'managed-oversized-2',
        usage: { inputTokens: 1_000_000_001_001 },
    });
    assert.ok(result);
    const stored = relay.sessions.get(session.sessionId);
    assert.equal(stored.usage.calls, 0);
    const messageSeq = stored.eventsById.get('managed-oversized-1');
    assert.equal(stored.events.find((event) => event.seq === messageSeq)?.content,
        'text must survive');
    const turnEnd = stored.events.find((event) => event.type === 'turn-end'
        && event.seq === result.seq);
    assert.equal(turnEnd.status, 'completed');
    assert.equal(turnEnd.usage, undefined);
});

test('assistant-usage events aggregate per call and require usage', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);

    let response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-usage',
        model: 'model-a',
        usage: { inputTokens: 10 },
        eventId: 'usage-call-1',
    });
    assert.equal(response.status, 201);
    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-usage',
        model: 'model-a',
        usage: { inputTokens: 20 },
        eventId: 'usage-call-2',
    });
    assert.equal(response.status, 201);
    response = await postEvent(relay, session.workerToken, session.sessionId, {
        type: 'assistant-usage',
        eventId: 'usage-missing',
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'invalid_event_usage');

    const stored = relay.sessions.get(session.sessionId);
    assert.equal(stored.usage.inputTokens, 30);
    assert.equal(stored.usage.calls, 2);
    assert.equal(stored.usageByModel['model-a'].inputTokens, 30);
});

test('usage aggregation clamps at the safe integer limit', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);
    const stored = relay.sessions.get(session.sessionId);
    stored.usage.inputTokens = Number.MAX_SAFE_INTEGER - 5;
    relay.appendManagedEvent(session.sessionId, {
        type: 'assistant-usage',
        usage: { inputTokens: 1_000_000_000_000 },
    });
    assert.equal(stored.usage.inputTokens, Number.MAX_SAFE_INTEGER);
    assert.equal(Number.isSafeInteger(stored.usage.inputTokens), true);
    // The persisted snapshot must still hydrate.
    const hydrated = hydrateSession(serializeSession(stored));
    assert.equal(hydrated.usage.inputTokens, Number.MAX_SAFE_INTEGER);
});

test('legacy snapshots hydrate usageByModel without a normal prototype', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);
    const raw = serializeSession(relay.sessions.get(session.sessionId));
    delete raw.usageByModel;
    const hydrated = hydrateSession(raw);
    assert.equal(Object.getPrototypeOf(hydrated.usageByModel), null);
    hydrated.usageByModel['__proto__'] = { inputTokens: 1, calls: 1 };
    assert.equal(Object.prototype.inputTokens, undefined);
});

test('history orders by the newest of state time and event time', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const older = await createSession(relay, pairToken);
    const newerState = await createSession(relay, pairToken);
    const a = relay.sessions.get(older.sessionId);
    const b = relay.sessions.get(newerState.sessionId);
    a.createdAt = '2020-01-01T00:00:00.000Z';
    b.createdAt = '2020-01-01T00:00:00.000Z';
    a.managedUpdatedAt = '2020-01-01T00:00:00.000Z';
    b.managedUpdatedAt = '2020-01-01T00:00:01.000Z';
    relay.appendManagedEvent(a.id, { type: 'assistant-message', content: 'newer event' });

    const history = await call(`${relay.url}/v1/history?limit=10`, { token: pairToken });
    assert.equal(history.status, 200);
    assert.equal(history.body.items[0].sessionId, a.id);
    assert.equal(history.body.items[1].sessionId, b.id);
});

test('history search scans all retained sessions and exposes paging', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const created = [];
    for (let i = 0; i < 201; i += 1) {
        created.push(await createSession(relay, pairToken));
    }
    const ids = [...relay.sessions.keys()];
    ids.forEach((id, index) => {
        const session = relay.sessions.get(id);
        session.managedUpdatedAt = new Date(Date.now() - (index + 1) * 60_000).toISOString();
    });
    const target = created.at(-1);
    await call(`${relay.url}/v1/sessions/${target.sessionId}/messages`, {
        token: target.clientToken,
        method: 'POST',
        body: { content: 'needle in the oldest session' },
    });

    const search = await call(
        `${relay.url}/v1/history?q=${encodeURIComponent('needle in the oldest')}`,
        { token: pairToken },
    );
    assert.equal(search.status, 200);
    assert.equal(search.body.items.length, 1);
    assert.equal(search.body.items[0].sessionId, target.sessionId);

    const paged = await call(`${relay.url}/v1/history?limit=10&offset=0`, { token: pairToken });
    assert.equal(paged.status, 200);
    assert.equal(paged.body.items.length, 10);
    assert.equal(paged.body.hasMore, true);
    assert.equal(paged.body.nextOffset, 10);
});

test('history and usage require a pair or manager token', async (t) => {
    const relay = await createRelay({ port: 0, providers: PROVIDERS });
    t.after(() => relay.close());
    const pairToken = await pair(relay);
    const session = await createSession(relay, pairToken);

    const history = await call(`${relay.url}/v1/history`, { token: session.clientToken });
    assert.equal(history.status, 403);
    const usage = await call(`${relay.url}/v1/usage`, { token: session.workerToken });
    assert.equal(usage.status, 403);
});
