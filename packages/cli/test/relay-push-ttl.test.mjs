// Push endpoint expiry after a persistent snapshot. Loopback only; no real
// push delivery or phone is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../../server/src/relay.mjs';

const PROVIDERS = [{
    id: 'fake', label: 'Fake', model: 'm1-demo', effort: 'low',
    transport: 'openai-compatible-sse', enabled: true,
}];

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

test('push endpoints expire and are pruned without a working credential', async (t) => {
    const previous = process.env.MSC_PUSH_TEST_LOOPBACK;
    process.env.MSC_PUSH_TEST_LOOPBACK = '1';
    t.after(() => {
        if (previous === undefined) delete process.env.MSC_PUSH_TEST_LOOPBACK;
        else process.env.MSC_PUSH_TEST_LOOPBACK = previous;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-push-ttl-'));
    fs.chmodSync(dir, 0o700);
    const stateFile = path.join(dir, 'state.json');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let relay = await createRelay({
        port: 0, providers: PROVIDERS, stateFile, pushEndpointTtlMs: 1000,
    });
    const paired = await call(`${relay.url}/v1/pair`, {
        method: 'POST', body: { code: relay.pairingCode },
    });
    assert.equal(paired.status, 200);
    const endpoint = 'http://127.0.0.1:9/push';
    const registered = await call(`${relay.url}/v1/push/register`, {
        token: paired.body.token,
        method: 'POST',
        body: { endpoint },
    });
    assert.equal(registered.status, 201);
    await relay.close();

    const snapshot = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(snapshot.pushEndpoints, [{
        endpoint, at: snapshot.pushEndpoints[0].at,
    }]);
    snapshot.pushEndpoints = [{ endpoint, at: Date.now() - 5000 }];
    fs.writeFileSync(stateFile, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    fs.chmodSync(stateFile, 0o600);

    relay = await createRelay({
        port: 0, providers: PROVIDERS, stateFile, pushEndpointTtlMs: 1000,
    });
    await relay.close();
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(after.pushEndpoints, []);
});

