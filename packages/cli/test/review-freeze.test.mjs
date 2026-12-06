// Freeze and push-gate behavior for the local review workflow.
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
const FREEZE = fileURLToPath(new URL('../../../scripts/review-freeze.mjs', import.meta.url));
const INSTALL_HOOKS = fileURLToPath(
    new URL('../../../scripts/install-hooks.mjs', import.meta.url),
);

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-freeze-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    for (const [source, name] of [
        [REVIEW, 'review-packet.mjs'],
        [REVIEW_LIB, 'review-packet-lib.mjs'],
        [WORKFLOW_RULES, 'workflow-rules.mjs'],
        [LEDGER, 'review-ledger.mjs'],
        [FREEZE, 'review-freeze.mjs'],
        [INSTALL_HOOKS, 'install-hooks.mjs'],
    ]) {
        fs.copyFileSync(source, path.join(dir, 'scripts', name));
    }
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
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-freeze-files-'));
    return {
        dir,
        files,
        git,
        common,
        freeze: path.join(common, 'review-freeze.json'),
        ledger: path.join(common, 'review-ledger.jsonl'),
    };
}

function packetFixture(dir, taskId = 'msc-test-freeze') {
    const result = spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-packet.mjs'),
        '--base', 'main', '--json', '--task-id', taskId,
    ], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

function withGate(packet) {
    const gated = {
        ...packet,
        gate: {
            name: 'offline-tests',
            sha: 'a'.repeat(64),
            epoch: '2026-12-06T00:00:00Z',
            steps: [{
                name: 'node scripts/verify.mjs',
                exit_code: 0,
                log_sha256: 'a'.repeat(64),
            }],
            result: 'PASS',
            expires_at: null,
            acceptance: [],
        },
    };
    gated.packet_hash = packetHash(gated);
    return gated;
}

function verdictFor(packet) {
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
    };
}

function writeJson(dir, name, value) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
    return file;
}

function runFreeze(dir, args, input = undefined) {
    return spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-freeze.mjs'), ...args,
    ], { cwd: dir, encoding: 'utf8', input });
}

function appendVerdict(dir, packetFile, verdictFile) {
    return spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-ledger.mjs'), 'append',
        '--packet', packetFile, '--verdict', verdictFile,
    ], { cwd: dir, encoding: 'utf8' });
}

function pushLine(ref, sha) {
    return `${ref} ${sha} ${ref} ${'0'.repeat(40)}\n`;
}

test('review freeze opens, blocks commits, and supersedes', () => {
    const { dir, files, freeze } = fixture();
    try {
        const packet = packetFixture(dir);
        const packetFile = writeJson(files, 'packet.json', packet);
        const opened = runFreeze(dir, ['open', '--packet', packetFile]);
        assert.equal(opened.status, 0, opened.stderr);
        assert.equal(fs.statSync(freeze).mode & 0o777, 0o600);
        const status = runFreeze(dir, ['status']);
        assert.match(status.stdout, /"active": true/);

        const blocked = runFreeze(dir, ['check-commit']);
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /commit blocked/);

        const closed = runFreeze(dir, ['close']);
        assert.equal(closed.status, 0, closed.stderr);
        const allowed = runFreeze(dir, ['check-commit']);
        assert.equal(allowed.status, 0, allowed.stderr);

        const reopened = runFreeze(dir, ['open', '--packet', packetFile]);
        assert.equal(reopened.status, 0, reopened.stderr);
        const same = runFreeze(dir, ['open', '--packet', packetFile]);
        assert.equal(same.status, 0);
        assert.match(same.stdout, /already frozen/);

        const other = { ...packet, task_id: 'msc-test-freeze-other' };
        other.packet_hash = packetHash(other);
        const otherFile = writeJson(files, 'other.json', other);
        const conflict = runFreeze(dir, ['open', '--packet', otherFile]);
        assert.equal(conflict.status, 2);
        assert.match(conflict.stderr, /active freeze/);
        const superseded = runFreeze(dir, ['open', '--packet', otherFile, '--supersede']);
        assert.equal(superseded.status, 0, superseded.stderr);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze push gate requires PASS, gate and exact diff', () => {
    const { dir, files, git } = fixture();
    try {
        const packet = withGate(packetFixture(dir));
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        const ledger = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(ledger.status, 0, ledger.stderr);

        const allowed = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', packet.head_sha),
        );
        assert.equal(allowed.status, 0, allowed.stderr);

        const tag = runFreeze(
            dir, ['check-push'], pushLine('refs/tags/v1', packet.head_sha),
        );
        assert.equal(tag.status, 2);
        assert.match(tag.stderr, /tag push/);

        fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra\n');
        git('add', 'extra.txt');
        git('commit', '-m', 'extra');
        const extra = git('rev-parse', 'HEAD');
        const blocked = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', extra),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);

        const deleteRef = runFreeze(
            dir, ['check-push'], `(delete) ${'0'.repeat(40)} refs/heads/old ${extra}\n`,
        );
        assert.equal(deleteRef.status, 0, deleteRef.stderr);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze rejects a PASS row without a green gate', () => {
    const { dir, files } = fixture();
    try {
        const packet = packetFixture(dir);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        const ledger = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(ledger.status, 0, ledger.stderr);
        const blocked = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', packet.head_sha),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('install hooks adds freeze checks to pre-commit and pre-push', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        const hooks = git('rev-parse', '--git-path', 'hooks');
        const preCommit = fs.readFileSync(path.join(dir, hooks, 'pre-commit'), 'utf8');
        const prePush = fs.readFileSync(path.join(dir, hooks, 'pre-push'), 'utf8');
        assert.match(preCommit, /review-freeze\.mjs" check-commit/);
        assert.match(preCommit, /precommit\.mjs/);
        assert.match(prePush, /review-freeze\.mjs" check-push/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
