import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    createTaskRoot, createGroup, addGroupChild, setRelayBinding,
} from '../src/managed/task-root.mjs';
import {
    buildAuditExport, renderAuditMarkdown, sanitizeAuditValue, writeAuditExport,
} from '../src/managed/audit-export.mjs';

const CLI = fileURLToPath(new URL('../src/managed/cli.mjs', import.meta.url));
const SECRET_SHAPE = ['s', 'k', '-', 'a'.repeat(16)].join('');

function writePrivate(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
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

async function setup(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-audit-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const stateHome = path.join(tmp, 'msc');
    const project = path.join(tmp, 'work');
    const childCwd = path.join(project, 'child');
    fs.mkdirSync(childCwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const profiles = path.join(tmp, 'profiles.json');
    writePrivate(profiles, '{}\n');
    const parentId = `tsk_${'a'.repeat(32)}`;
    const childId = `tsk_${'b'.repeat(32)}`;
    const parent = createTaskRoot({
        stateHome, taskId: parentId, name: 'msc-ds', cwd: project,
        profileId: 'deepseek', model: 'm1', profileConfigPath: profiles,
    });
    const child = createTaskRoot({
        stateHome, taskId: childId, name: 'msc-kimi', cwd: childCwd,
        profileId: 'kimi', model: 'm1', profileConfigPath: profiles,
    });
    const relayUrl = 'http://127.0.0.1:6011';
    setRelayBinding(parent.paths.taskFile, {
        url: relayUrl, sessionId: `sess_${'a'.repeat(16)}`,
    });
    setRelayBinding(child.paths.taskFile, {
        url: relayUrl, sessionId: `sess_${'b'.repeat(16)}`,
    });
    const created = createGroup(stateHome, { parent: parentId });
    addGroupChild(stateHome, { parent: parentId, child: childId });
    return {
        tmp, stateHome, project, parentId, childId, groupId: created.group.groupId,
        secret: SECRET_SHAPE,
    };
}

test('audit export redacts credentials, tokens and home paths', async (t) => {
    const env = await setup(t);
    const eventLog = path.join(env.stateHome, 'events.jsonl');
    writePrivate(eventLog, [
        JSON.stringify({
            at: '2026-11-30T00:00:00.000Z',
            sessionId: `sess_${'a'.repeat(16)}`,
            provider: 'deepseek',
            event: {
                type: 'assistant-message',
                content: `Bearer ${env.secret} at ${os.homedir()}/private and ${env.secret} `
                    + 'f'.repeat(48),
                inputTokens: 7,
                token: 'do-not-export',
                api_key: 'api-key-value',
                client_secret: 'client-secret-value',
                access_token: 'access-token-value',
                sessionToken: 'session-token-value',
            },
        }),
        '{"broken":',
        '',
    ].join('\n'));

    const data = buildAuditExport({
        stateHome: env.stateHome,
        eventLog,
        now: new Date('2026-11-30T12:00:00.000Z'),
    });
    assert.equal(data.stats.tasks, 2);
    assert.equal(data.stats.groups, 1);
    assert.equal(data.stats.events, 1);
    assert.equal(data.stats.skippedEventLines, 1);
    assert.equal(data.tasks[0].taskId, env.parentId);
    assert.equal(data.groups[0].groupId, env.groupId);
    assert.equal(data.groups[0].children[0], env.childId);
    assert.equal(data.events[0].event.inputTokens, 7);
    assert.equal(data.events[0].event.token, '[REDACTED]');
    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes(env.secret), false);
    assert.equal(serialized.includes(os.homedir()), false);
    assert.equal(serialized.includes('do-not-export'), false);
    assert.equal(serialized.includes('f'.repeat(48)), false);
    assert.equal(serialized.includes('api-key-value'), false);
    assert.equal(serialized.includes('client-secret-value'), false);
    assert.equal(serialized.includes('access-token-value'), false);
    assert.equal(serialized.includes('session-token-value'), false);
    assert.equal(serialized.includes(createdGroupToken(env)), false);
    assert.match(serialized, /\[REDACTED/);
});

test('audit export writes private JSON and Markdown under the state directory', async (t) => {
    const env = await setup(t);
    const eventLog = path.join(env.stateHome, 'events.jsonl');
    writePrivate(eventLog, `${JSON.stringify({
        at: '2026-11-30T00:00:00.000Z',
        sessionId: `sess_${'a'.repeat(16)}`,
        provider: 'deepseek',
        event: { type: 'turn-end', status: 'completed' },
    })}\n`);
    const now = new Date('2026-11-30T12:00:00.000Z');
    const json = writeAuditExport({
        stateHome: env.stateHome, eventLog, now, format: 'json',
    });
    assert.equal(json.path, path.join(
        env.stateHome, 'exports', 'audit-2026-11-30T12-00-00-000Z.json',
    ));
    assert.equal(fs.statSync(json.path).mode & 0o777, 0o600);
    const parsed = JSON.parse(fs.readFileSync(json.path, 'utf8'));
    assert.equal(parsed.format, 'msc-audit-export');
    assert.equal(parsed.stats.tasks, 2);
    assert.equal(parsed.tasks[0].hookToken, undefined);

    const markdown = writeAuditExport({
        stateHome: env.stateHome, eventLog, now, format: 'md',
    });
    assert.match(markdown.path, /\.md$/);
    const text = fs.readFileSync(markdown.path, 'utf8');
    assert.match(text, /# MSC audit export/);
    assert.match(text, /\| Task \| Name \|/);
    assert.equal(text.includes(createdGroupToken(env)), false);
});

test('audit export rejects unsafe output and event log paths', async (t) => {
    const env = await setup(t);
    const eventLog = path.join(env.stateHome, 'events.jsonl');
    writePrivate(eventLog, '{"at":"x","event":{}}\n');
    assert.throws(
        () => writeAuditExport({
            stateHome: env.stateHome, eventLog, out: path.join(env.tmp, 'outside.json'),
        }),
        (error) => error.code === 'AUDIT_OUTPUT_OUTSIDE_STATE',
    );
    const exportsDir = path.join(env.stateHome, 'exports');
    fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
    const link = path.join(exportsDir, 'link.json');
    fs.symlinkSync(path.join(env.tmp, 'target.json'), link);
    assert.throws(
        () => writeAuditExport({ stateHome: env.stateHome, eventLog, out: link }),
        (error) => error.code === 'AUDIT_OUTPUT_SYMLINK',
    );
    const outsideDir = path.join(env.tmp, 'outside-dir');
    fs.mkdirSync(outsideDir, { mode: 0o700 });
    const linkedDir = path.join(exportsDir, 'linked');
    fs.symlinkSync(outsideDir, linkedDir, 'dir');
    assert.throws(
        () => writeAuditExport({
            stateHome: env.stateHome,
            eventLog,
            out: path.join(linkedDir, 'nested', 'audit.json'),
        }),
        (error) => error.code === 'AUDIT_OUTPUT_OUTSIDE_STATE',
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'nested')), false);
    fs.chmodSync(eventLog, 0o644);
    assert.throws(
        () => buildAuditExport({ stateHome: env.stateHome, eventLog }),
        (error) => error.code === 'AUDIT_EVENT_LOG_NOT_PRIVATE',
    );
});

test('audit export CLI writes a report and keeps the command local', async (t) => {
    const env = await setup(t);
    const eventLog = path.join(env.stateHome, 'events.jsonl');
    writePrivate(eventLog, `${JSON.stringify({
        at: '2026-11-30T00:00:00.000Z',
        sessionId: `sess_${'a'.repeat(16)}`,
        provider: 'deepseek',
        event: { type: 'turn-end', status: 'completed' },
    })}\n`);
    const result = await runCli(
        ['audit', 'export', '--format', 'json'],
        { ...process.env, XDG_STATE_HOME: env.tmp },
        env.tmp,
    );
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.redacted, true);
    assert.equal(fs.statSync(body.path).mode & 0o777, 0o600);
});

test('sanitizeAuditValue keeps token counters but redacts token values', () => {
    const value = sanitizeAuditValue({
        token: 'secret',
        inputTokens: 3,
        outputTokens: 4,
        nested: { groupToken: 'secret', nonce: 'n' },
        api_key: 'a',
        client_secret: 'b',
        access_token: 'c',
        sessionToken: 'd',
        text: `Bearer abc and ${SECRET_SHAPE}`,
    });
    assert.equal(value.token, '[REDACTED]');
    assert.equal(value.inputTokens, 3);
    assert.equal(value.outputTokens, 4);
    assert.equal(value.nested.groupToken, '[REDACTED]');
    assert.equal(value.nested.nonce, '[REDACTED]');
    assert.equal(value.api_key, '[REDACTED]');
    assert.equal(value.client_secret, '[REDACTED]');
    assert.equal(value.access_token, '[REDACTED]');
    assert.equal(value.sessionToken, '[REDACTED]');
    assert.match(value.text, /Bearer \[REDACTED\]/);
    assert.equal(value.text.includes(SECRET_SHAPE), false);
});

function createdGroupToken(env) {
    const group = JSON.parse(fs.readFileSync(
        path.join(env.stateHome, 'tasks', env.parentId, 'group.json'), 'utf8',
    ));
    return group.groupToken;
}
