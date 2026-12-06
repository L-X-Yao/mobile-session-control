// Review ledger keeps verdicts bound to a packet in private, append-only state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packetHash } from '../../../scripts/review-packet-lib.mjs';

const REVIEW = fileURLToPath(new URL('../../../scripts/review-packet.mjs', import.meta.url));
const REVIEW_LIB = fileURLToPath(
    new URL('../../../scripts/review-packet-lib.mjs', import.meta.url),
);
const WORKFLOW_RULES = fileURLToPath(
    new URL('../../../scripts/workflow-rules.mjs', import.meta.url),
);
const LEDGER = fileURLToPath(new URL('../../../scripts/review-ledger.mjs', import.meta.url));

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-ledger-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(REVIEW, path.join(dir, 'scripts', 'review-packet.mjs'));
    fs.copyFileSync(REVIEW_LIB, path.join(dir, 'scripts', 'review-packet-lib.mjs'));
    fs.copyFileSync(WORKFLOW_RULES, path.join(dir, 'scripts', 'workflow-rules.mjs'));
    fs.copyFileSync(LEDGER, path.join(dir, 'scripts', 'review-ledger.mjs'));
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
    git('checkout', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'feature.txt'), 'feature\n');
    git('add', 'feature.txt');
    git('commit', '-m', 'feature');
    const common = spawnSync(
        'git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: dir, encoding: 'utf8' },
    ).stdout.trim();
    return { dir, git, ledger: path.join(common, 'review-ledger.jsonl') };
}

function packetFixture(dir, args = ['--base', 'main']) {
    const result = spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-packet.mjs'), ...args, '--json',
        '--task-id', 'msc-test-ledger',
    ], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

function verdictFor(packet, overrides = {}) {
    return {
        schema: 'review-verdict/2',
        task_id: packet.task_id,
        packet_hash: packet.packet_hash,
        diff_sha256: packet.diff_sha256,
        model: 'step-5',
        session: 'msc-step',
        review_kind: packet.review_kind,
        verdict: 'PASS',
        findings: [],
        false_positives: 0,
        rework: false,
        signed_at: '2026-12-06T00:00:00Z',
        ...overrides,
    };
}

function writeJson(dir, name, value) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
    return file;
}

function append(dir, packetFile, verdictFile, extra = []) {
    return spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-ledger.mjs'), 'append',
        '--packet', packetFile, '--verdict', verdictFile, ...extra,
    ], { cwd: dir, encoding: 'utf8' });
}

test('review ledger appends a packet-bound verdict with private permissions', () => {
    const { dir, ledger } = fixture();
    try {
        const packet = packetFixture(dir);
        assert.equal(packetHash(packet), packet.packet_hash);
        const packetFile = writeJson(dir, 'packet.json', packet);
        const verdictFile = writeJson(dir, 'verdict.json', verdictFor(packet));

        const first = append(dir, packetFile, verdictFile);
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /appended msc PASS/);
        assert.equal(fs.statSync(ledger).mode & 0o777, 0o600);
        const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].packet_hash, packet.packet_hash);
        assert.equal(rows[0].diff_sha256, packet.diff_sha256);
        assert.equal(rows[0].base_tree, packet.base_tree);
        assert.equal(rows[0].head_sha, packet.head_sha);
        assert.equal(rows[0].model, 'step-5');
        assert.equal(rows[0].session, 'msc-step');
        assert.equal(rows[0].verdict, 'PASS');
        assert.match(rows[0].toolchain_lock_sha, /^[0-9a-f]{64}$/);
        assert.equal(rows[0].brief_sha, null);

        const duplicate = append(dir, packetFile, verdictFile);
        assert.equal(duplicate.status, 0, duplicate.stderr);
        assert.match(duplicate.stdout, /already recorded/);
        assert.equal(fs.readFileSync(ledger, 'utf8').trim().split('\n').length, 1);

        const query = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-ledger.mjs'), 'query',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(query.status, 0, query.stderr);
        assert.match(query.stdout, /msc-test-ledger/);
        assert.match(query.stdout, /1 entry/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('review ledger rejects tampering, provisional PASS and unfounded fixes', () => {
    const { dir, ledger } = fixture();
    try {
        const packet = packetFixture(dir);
        const packetFile = writeJson(dir, 'packet.json', packet);
        const verdictFile = writeJson(dir, 'verdict.json', verdictFor(packet));

        const tampered = { ...packet, task_id: 'msc-tampered' };
        const tamperedFile = writeJson(dir, 'tampered.json', tampered);
        const edited = append(dir, tamperedFile, verdictFile);
        assert.equal(edited.status, 2);
        assert.match(edited.stderr, /packet_hash does not match/);

        fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty\n');
        const provisional = packetFixture(dir, []);
        assert.equal(provisional.worktree, 'provisional');
        const provisionalVerdict = writeJson(
            dir, 'provisional-verdict.json', verdictFor(provisional),
        );
        const provisionalFile = writeJson(dir, 'provisional.json', provisional);
        const rejected = append(
            dir, provisionalFile, provisionalVerdict,
            ['--file', path.join(dir, 'provisional-ledger.jsonl')],
        );
        assert.equal(rejected.status, 2);
        assert.match(rejected.stderr, /provisional packet/);

        const unfounded = writeJson(dir, 'unfounded.json', verdictFor(packet, {
            findings: [{
                id: 'M1',
                severity: 'medium',
                file: 'feature.txt:1',
                evidence: 'review message',
                status: 'fixed',
            }],
        }));
        const noFailFirst = append(dir, packetFile, unfounded);
        assert.equal(noFailFirst.status, 2);
        assert.match(noFailFirst.stderr, /fixed without fail_first_commit/);

        const badCommit = writeJson(dir, 'bad-commit.json', verdictFor(packet, {
            findings: [{
                id: 'M1',
                severity: 'medium',
                file: 'feature.txt:1',
                evidence: 'review message',
                status: 'fixed',
                fail_first_commit: 'deadbeef',
            }],
        }));
        const missingCommit = append(dir, packetFile, badCommit);
        assert.equal(missingCommit.status, 2);
        assert.match(missingCommit.stderr, /fail_first_commit not found/);
        assert.equal(fs.existsSync(ledger), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
