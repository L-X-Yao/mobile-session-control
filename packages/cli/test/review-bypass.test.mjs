// Local --no-verify bypass records are private, append-only and acknowledged by
// the next review.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BYPASS = fileURLToPath(new URL('../../../scripts/review-bypass.mjs', import.meta.url));
const LIB = fileURLToPath(
    new URL('../../../scripts/review-packet-lib.mjs', import.meta.url),
);

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-bypass-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(BYPASS, path.join(dir, 'scripts', 'review-bypass.mjs'));
    fs.copyFileSync(LIB, path.join(dir, 'scripts', 'review-packet-lib.mjs'));
    const git = (...args) => {
        const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
    git('add', 'scripts', 'base.txt');
    git('commit', '-m', 'base');
    const common = spawnSync(
        'git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: dir, encoding: 'utf8' },
    ).stdout.trim();
    const commit = git('rev-parse', 'HEAD');
    const ledger = path.join(common, 'review-ledger.jsonl');
    fs.writeFileSync(
        ledger,
        `${JSON.stringify({
            task_id: 'msc-test',
            packet_hash: 'a'.repeat(64),
            verdict: 'PASS',
            head_sha: commit,
        })}\n`,
        { mode: 0o600 },
    );
    return {
        dir,
        commit,
        ledger,
        file: path.join(common, 'review-bypass.jsonl'),
    };
}

function run(dir, args) {
    return spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-bypass.mjs'), ...args,
    ], { cwd: dir, encoding: 'utf8' });
}

test('review bypass records, lists and acknowledges a pending bypass', () => {
    const { dir, file, commit } = fixture();
    try {
        const recorded = run(dir, [
            'record', '--action', 'push', '--commit', commit,
            '--reason', 'operator emergency', '--approved-by', 'user',
        ]);
        assert.equal(recorded.status, 0, recorded.stderr);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const listed = run(dir, ['list', '--pending']);
        assert.equal(listed.status, 0, listed.stderr);
        assert.match(listed.stdout, /pending/);
        assert.match(listed.stdout, /operator emergency/);
        const check = run(dir, ['check']);
        assert.equal(check.status, 1);
        assert.match(check.stdout, /1 pending bypass/);

        const id = listed.stdout.match(/^([0-9a-f]{16}) /m)[1];
        const acked = run(dir, [
            'ack', '--id', id, '--review-task', 'msc-test',
            '--packet-hash', 'a'.repeat(64),
        ]);
        assert.equal(acked.status, 0, acked.stderr);
        const clean = run(dir, ['check']);
        assert.equal(clean.status, 0, clean.stderr);
        assert.match(clean.stdout, /0 pending bypasses/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('review bypass repairs a missing final newline before appending', () => {
    const { dir, file, commit } = fixture();
    try {
        const first = run(dir, [
            'record', '--action', 'commit', '--commit', commit,
            '--reason', 'first', '--approved-by', 'user',
        ]);
        assert.equal(first.status, 0, first.stderr);
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n$/, ''), {
            mode: 0o600,
        });
        const second = run(dir, [
            'record', '--action', 'commit', '--commit', commit,
            '--reason', 'second', '--approved-by', 'user',
        ]);
        assert.equal(second.status, 0, second.stderr);
        const listed = run(dir, ['list']);
        assert.equal(listed.status, 0, listed.stderr);
        assert.match(listed.stdout, /2 bypasses/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('review bypass rejects invalid records and unknown acks', () => {
    const { dir } = fixture();
    try {
        const badAction = run(dir, [
            'record', '--action', 'merge', '--commit', 'a'.repeat(40),
            '--reason', 'x', '--approved-by', 'user',
        ]);
        assert.equal(badAction.status, 2);
        assert.match(badAction.stderr, /action/);
        const badCommit = run(dir, [
            'record', '--action', 'commit', '--commit', 'deadbeef',
            '--reason', 'x', '--approved-by', 'user',
        ]);
        assert.equal(badCommit.status, 2);
        assert.match(badCommit.stderr, /40-hex/);
        const missingCommit = run(dir, [
            'record', '--action', 'commit', '--commit', 'a'.repeat(40),
            '--reason', 'x', '--approved-by', 'user',
        ]);
        assert.equal(missingCommit.status, 2);
        assert.match(missingCommit.stderr, /not found/);
        const badAck = run(dir, [
            'ack', '--id', 'deadbeef', '--review-task', 'msc-test',
            '--packet-hash', 'a'.repeat(64),
        ]);
        assert.equal(badAck.status, 2);
        assert.match(badAck.stderr, /not found/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
