import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ManagedInputBridge } from '../src/managed/input-bridge.mjs';

function fakeChild() {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = { written: [], write(value) { this.written.push(value); } };
    child.stdout = { resume() {} };
    child.stderr = { resume() {} };
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
    return child;
}

function makeBridge(t, inputRef, options = {}) {
    const child = fakeChild();
    let acked = null;
    let spawned = 0;
    const relay = {
        readManagedInput: () => inputRef.current,
        ackManagedInput: (sessionId, seqs) => { acked = { sessionId, ...seqs }; },
    };
    const bridge = new ManagedInputBridge({
        relay,
        claudePath: '/usr/bin/claude',
        readyMs: 0,
        onLog: () => {},
        stopTask: options.stopTask || (() => {}),
        spawnImpl: () => { spawned += 1; return child; },
    });
    t.after(() => bridge.close());
    return { bridge, child, relay, acked: () => acked, spawned: () => spawned };
}

const TASK = {
    taskId: 'tsk_aaaaaaaaaaaaaaaa',
    cwd: '/tmp/work',
    native: { shortId: 'deadbeef' },
    relay: { sessionId: 'sess_abcdef12' },
};

test('pump writes phone messages into one attach PTY and acks', async (t) => {
    const input = {
        current: {
            messages: [{ seq: 1, content: 'hello' }],
            commands: [],
            messageSeq: 1,
            commandSeq: 0,
        },
    };
    const { bridge, child, acked, spawned } = makeBridge(t, input);
    await bridge.pump(TASK, {});
    assert.equal(spawned(), 1);
    assert.deepEqual(child.stdin.written, ['hello\r']);
    assert.deepEqual(acked(), { sessionId: 'sess_abcdef12', messageSeq: 1, commandSeq: 0 });
    await bridge.pump(TASK, {});
    assert.equal(spawned(), 1);
});

test('question answers are written and stop kills the PTY', async (t) => {
    const input = {
        current: {
            messages: [],
            commands: [{ seq: 1, type: 'question-answer', answers: { q: 'yes' } }],
            messageSeq: 0,
            commandSeq: 1,
        },
    };
    let stopped = 0;
    const { bridge, child, acked } = makeBridge(t, input, { stopTask: () => { stopped += 1; } });
    await bridge.pump(TASK, {});
    assert.deepEqual(child.stdin.written, ['yes\r']);
    assert.equal(stopped, 0);
    assert.equal(acked().commandSeq, 1);

    input.current = {
        messages: [],
        commands: [{ seq: 2, type: 'stop' }],
        messageSeq: 0,
        commandSeq: 2,
    };
    await bridge.pump(TASK, {});
    assert.equal(stopped, 1);
    assert.equal(child.exitCode, 0);
    assert.equal(acked().commandSeq, 2);
});

test('control characters cannot drive the attach TUI', async (t) => {
    const input = {
        current: {
            messages: [{ seq: 1, content: 'run\u001b[2Jnow\nplease' }],
            commands: [{ seq: 1, type: 'question-answer', answers: { q: 'yes\u0007no' } }],
            messageSeq: 1,
            commandSeq: 1,
        },
    };
    const { bridge, child } = makeBridge(t, input);
    await bridge.pump(TASK, {});
    assert.deepEqual(child.stdin.written, ['run [2Jnow please\r', 'yes no\r']);
});

test('a failed Stop is not acknowledged and can be retried', async (t) => {
    const input = {
        current: {
            messages: [],
            commands: [{ seq: 1, type: 'stop' }],
            messageSeq: 0,
            commandSeq: 1,
        },
    };
    let attempts = 0;
    const { bridge, acked } = makeBridge(t, input, {
        stopTask: () => {
            attempts += 1;
            const error = new Error('STOP_FAILED');
            error.code = 'STOP_FAILED';
            throw error;
        },
    });
    await bridge.pump(TASK, {});
    assert.equal(attempts, 1);
    assert.equal(acked(), null);
    await bridge.pump(TASK, {});
    assert.equal(attempts, 2);
});

test('empty input does not spawn an attach client', async (t) => {
    const input = {
        current: { messages: [], commands: [], messageSeq: 0, commandSeq: 0 },
    };
    const { bridge, spawned } = makeBridge(t, input);
    await bridge.pump(TASK, {});
    assert.equal(spawned(), 0);
});
