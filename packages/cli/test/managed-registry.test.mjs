import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from '../../server/src/relay.mjs';
import { createTaskRoot } from '../src/managed/task-root.mjs';
import { ManagedRegistry } from '../src/managed/registry.mjs';

test('registry binds a managed task and reconciles native state', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-state-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-cwd-'));
    t.after(() => {
        fs.rmSync(stateHome, { recursive: true, force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
    });
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    const taskId = `tsk_${'1'.repeat(32)}`;
    createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-registry',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
    });

    let agents = [{
        id: 'deadbeef',
        sessionId: 'native-uuid',
        name: 'msc-registry',
        kind: 'background',
        status: 'busy',
        state: 'working',
        pid: 123,
    }];
    let nowMs = Date.now();
    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: process.execPath,
        envForTask: () => ({}),
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        listAgents: () => agents,
        now: () => new Date(nowMs),
        staleStartMs: 30_000,
        scanMs: 1000,
        onLog: () => {},
    });

    let result = await registry.scan();
    assert.equal(result.length, 1);
    assert.equal(result[0].task.state, 'running');
    assert.equal(result[0].task.native.shortId, 'deadbeef');
    assert.ok(result[0].task.relay.sessionId.startsWith('sess_'));
    const session = relay.sessions.get(result[0].task.relay.sessionId);
    assert.equal(session.kind, 'managed');
    assert.equal(session.taskId, taskId);
    const relayFile = JSON.parse(fs.readFileSync(path.join(stateHome, 'tasks', taskId, 'task.json'), 'utf8'));
    assert.equal(relayFile.relay.sessionId, session.id);

    agents = [{ ...agents[0], status: 'idle' }];
    result = await registry.scan();
    assert.equal(result[0].task.state, 'completed');

    agents = [{ ...agents[0], status: 'busy' }];
    result = await registry.scan();
    assert.equal(result[0].task.state, 'running');

    agents = [];
    nowMs += 31_000;
    result = await registry.scan();
    assert.equal(result[0].task.state, 'stopped');
    assert.equal(result[0].task.reasonCode, 'native_missing');

    const sessions = [...relay.sessions.values()];
    assert.equal(sessions.length, 1);
});

test('two managed tasks can share one profile config dir', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-two-state-'));
    const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-two-a-'));
    const cwdB = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-two-b-'));
    t.after(() => {
        for (const dir of [stateHome, cwdA, cwdB]) fs.rmSync(dir, { recursive: true, force: true });
    });
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    createTaskRoot({
        stateHome,
        taskId: `tsk_${'3'.repeat(32)}`,
        name: 'msc-two-a',
        cwd: cwdA,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
    });
    createTaskRoot({
        stateHome,
        taskId: `tsk_${'4'.repeat(32)}`,
        name: 'msc-two-b',
        cwd: cwdB,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
    });
    const agents = [
        { id: '11111111', sessionId: 'native-a', name: 'msc-two-a', kind: 'background', status: 'busy', pid: 1 },
        { id: '22222222', sessionId: 'native-b', name: 'msc-two-b', kind: 'background', status: 'busy', pid: 2 },
    ];
    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: process.execPath,
        envForTask: () => ({}),
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        listAgents: () => agents,
        scanMs: 1000,
    });
    const result = await registry.scan();
    assert.equal(result.length, 2);
    assert.equal(new Set(result.map((item) => item.task.taskId)).size, 2);
    assert.equal(new Set(result.map((item) => item.task.relay.sessionId)).size, 2);
    assert.equal(relay.sessions.size, 2);
});

test('registry does not stop a starting task during the grace window', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-grace-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-grace-cwd-'));
    t.after(() => {
        fs.rmSync(stateHome, { recursive: true, force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
    });
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    createTaskRoot({
        stateHome,
        taskId: `tsk_${'2'.repeat(32)}`,
        name: 'msc-grace',
        cwd,
        profileId: 'kimi',
        model: 'kimi-k3.1-pro',
        profileConfigPath,
    });
    let nowMs = Date.now();
    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: process.execPath,
        envForTask: () => ({}),
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        listAgents: () => [],
        now: () => new Date(nowMs),
        staleStartMs: 30_000,
        scanMs: 1000,
    });
    let result = await registry.scan();
    assert.equal(result[0].task.state, 'starting');
    nowMs += 31_000;
    result = await registry.scan();
    assert.equal(result[0].task.state, 'stopped');
});

test('registry forwards transcript token usage without double counting tool-only turns', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-usage-state-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-usage-cwd-'));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-usage-config-'));
    t.after(() => {
        for (const dir of [stateHome, cwd, configDir]) fs.rmSync(dir, { recursive: true, force: true });
    });
    const profileConfigPath = path.join(stateHome, 'profiles.json');
    fs.writeFileSync(profileConfigPath, '{}\n', { mode: 0o600 });
    const taskId = `tsk_${'5'.repeat(32)}`;
    createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-usage',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath,
    });
    const agents = [{
        id: 'abcdef12',
        sessionId: 'native-usage',
        name: 'msc-usage',
        kind: 'background',
        status: 'busy',
        state: 'working',
        pid: 1,
    }];
    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: process.execPath,
        envForTask: () => ({ CLAUDE_CONFIG_DIR: configDir }),
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        appendEvent: (sessionId, event) => relay.appendManagedEvent(sessionId, event),
        listAgents: () => agents,
        scanMs: 1000,
    });
    const first = await registry.scan();
    assert.equal(first.length, 1);
    const sessionId = first[0].task.relay.sessionId;
    const projectDir = cwd.replace(/[^A-Za-z0-9_-]/g, '-');
    const transcript = path.join(configDir, 'projects', projectDir, 'native-usage.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, [
        JSON.stringify({
            type: 'assistant',
            message: {
                model: 'deepseek-flash[1m]',
                content: [{ type: 'text', text: 'hello usage' }],
                usage: {
                    input_tokens: 12,
                    output_tokens: 3,
                    cache_read_input_tokens: 4,
                },
            },
        }),
        JSON.stringify({
            type: 'assistant',
            message: {
                model: 'deepseek-flash[1m]',
                content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
                usage: { input_tokens: 7, output_tokens: 1 },
            },
        }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
    ].join('\n') + '\n');
    await registry.scan();
    const session = relay.sessions.get(sessionId);
    assert.equal(session.usage.inputTokens, 19);
    assert.equal(session.usage.outputTokens, 4);
    assert.equal(session.usage.cacheReadInputTokens, 4);
    assert.equal(session.usage.calls, 2);
    const messages = session.events.filter((event) => event.type === 'assistant-message');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].usage, undefined);
    assert.equal(messages[0].model, 'deepseek-flash[1m]');
    const usageEvents = session.events.filter((event) => event.type === 'assistant-usage');
    assert.equal(usageEvents.length, 2);
    assert.equal(usageEvents[0].usage.inputTokens, 12);
    assert.equal(usageEvents[1].usage.inputTokens, 7);
    assert.equal(usageEvents[1].model, 'deepseek-flash[1m]');
    const turnEnd = session.events.find((event) => event.type === 'turn-end');
    assert.equal(turnEnd.usage, undefined);

    // An oversized usage field must not drop the transcript text or turn-end.
    fs.appendFileSync(transcript, [
        JSON.stringify({
            type: 'assistant',
            message: {
                model: 'deepseek-flash[1m]',
                content: [{ type: 'text', text: 'text after oversized usage' }],
                usage: { cache_read_input_tokens: 1_000_000_001_001 },
            },
        }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
    ].join('\n') + '\n');
    await registry.scan();
    assert.equal(session.usage.calls, 2);
    assert.equal(session.usage.inputTokens, 19);
    const texts = session.events
        .filter((event) => event.type === 'assistant-message')
        .map((event) => event.content);
    assert.ok(texts.includes('text after oversized usage'));
    const turns = session.events.filter((event) => event.type === 'turn-end');
    assert.ok(turns.length >= 2);
    assert.equal(turns.at(-1).usage, undefined);
});

test('registry attributes transcript usage per model without merging entries', async (t) => {
    const relay = await createRelay({ port: 0 });
    t.after(() => relay.close());
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-models-state-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-models-cwd-'));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-reg-models-config-'));
    t.after(() => {
        for (const dir of [stateHome, cwd, configDir]) fs.rmSync(dir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(stateHome, 'profiles.json'), '{}\n', { mode: 0o600 });
    const taskId = `tsk_${'6'.repeat(32)}`;
    createTaskRoot({
        stateHome,
        taskId,
        name: 'msc-models',
        cwd,
        profileId: 'deepseek',
        model: 'deepseek-flash[1m]',
        profileConfigPath: path.join(stateHome, 'profiles.json'),
    });
    const agents = [{
        id: 'fedcba98',
        sessionId: 'native-models',
        name: 'msc-models',
        kind: 'background',
        status: 'busy',
        state: 'working',
        pid: 1,
    }];
    const registry = new ManagedRegistry({
        stateHome,
        relayUrl: relay.url,
        managerToken: relay.managerToken,
        claudePath: process.execPath,
        envForTask: () => ({ CLAUDE_CONFIG_DIR: configDir }),
        registerManagedTask: (binding) => relay.registerManagedTask(binding),
        appendEvent: (sessionId, event) => relay.appendManagedEvent(sessionId, event),
        listAgents: () => agents,
        scanMs: 1000,
    });
    const first = await registry.scan();
    const sessionId = first[0].task.relay.sessionId;
    const projectDir = cwd.replace(/[^A-Za-z0-9_-]/g, '-');
    const transcript = path.join(configDir, 'projects', projectDir, 'native-models.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    const line = (model, content, usage) => JSON.stringify({
        type: 'assistant',
        message: { model, content, usage },
    });
    fs.writeFileSync(transcript, [
        line('model-a', [{ type: 'text', text: 'answer' }], { input_tokens: 10 }),
        line('model-a', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
            { input_tokens: 20 }),
        line('model-b', [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }],
            { input_tokens: 30 }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
    ].join('\n') + '\n');
    await registry.scan();
    const session = relay.sessions.get(sessionId);
    assert.equal(session.usage.calls, 3);
    assert.equal(session.usage.inputTokens, 60);
    assert.equal(session.usageByModel['model-a'].inputTokens, 30);
    assert.equal(session.usageByModel['model-a'].calls, 2);
    assert.equal(session.usageByModel['model-b'].inputTokens, 30);
    assert.equal(session.usageByModel['model-b'].calls, 1);

    // Two individually valid tool-only entries must not be merged into an
    // out-of-bounds pending value.
    const largeTranscript = path.join(configDir, 'projects', projectDir, 'native-large.jsonl');
    agents[0] = { ...agents[0], sessionId: 'native-large' };
    fs.writeFileSync(largeTranscript, [
        line('model-a', [{ type: 'tool_use', id: 't3', name: 'Bash', input: {} }],
            { input_tokens: 600_000_000_000 }),
        line('model-a', [{ type: 'tool_use', id: 't4', name: 'Bash', input: {} }],
            { input_tokens: 600_000_000_000 }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
    ].join('\n') + '\n');
    await registry.scan();
    const large = relay.sessions.get(sessionId);
    assert.equal(large.usage.inputTokens, 1_200_000_000_060);
    assert.equal(large.usage.calls, 5);
});
