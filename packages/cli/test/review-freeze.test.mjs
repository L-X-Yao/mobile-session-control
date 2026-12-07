// Freeze and push-gate behavior for the local review workflow.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonical, packetHash, sha256 } from '../../../scripts/review-packet-lib.mjs';

const REVIEW = fileURLToPath(new URL('../../../scripts/review-packet.mjs', import.meta.url));
const REVIEW_LIB = fileURLToPath(
    new URL('../../../scripts/review-packet-lib.mjs', import.meta.url),
);
const WORKFLOW_RULES = fileURLToPath(
    new URL('../../../scripts/workflow-rules.mjs', import.meta.url),
);
const LEDGER = fileURLToPath(new URL('../../../scripts/review-ledger.mjs', import.meta.url));
const FREEZE = fileURLToPath(new URL('../../../scripts/review-freeze.mjs', import.meta.url));
const SCAN = fileURLToPath(
    new URL('../../../scripts/review-content-scan.mjs', import.meta.url),
);
const BYPASS = fileURLToPath(new URL('../../../scripts/review-bypass.mjs', import.meta.url));
const INSTALL_HOOKS = fileURLToPath(
    new URL('../../../scripts/install-hooks.mjs', import.meta.url),
);
const VERIFY_LOG = 'OK syntax (1 files)\nOK tracked paths (1 files)\n'
    + 'OK secret/path scan (1 files)\nOK cli tests (1)\nOK all offline checks\n';
const VERIFY_LOG_SCAN2 = 'OK syntax (2 files)\nOK tracked paths (1 files)\n'
    + 'OK secret/path scan (2 files)\nOK cli tests (1)\nOK all offline checks\n';

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-freeze-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    for (const [source, name] of [
        [REVIEW, 'review-packet.mjs'],
        [REVIEW_LIB, 'review-packet-lib.mjs'],
        [WORKFLOW_RULES, 'workflow-rules.mjs'],
        [SCAN, 'review-content-scan.mjs'],
        [BYPASS, 'review-bypass.mjs'],
        [LEDGER, 'review-ledger.mjs'],
        [FREEZE, 'review-freeze.mjs'],
        [INSTALL_HOOKS, 'install-hooks.mjs'],
    ]) {
        fs.copyFileSync(source, path.join(dir, 'scripts', name));
    }
    fs.writeFileSync(
        path.join(dir, 'scripts', 'precommit.mjs'),
        'process.exit(0);\n',
    );
    fs.writeFileSync(
        path.join(dir, 'scripts', 'verify.mjs'),
        `process.stdout.write(${JSON.stringify(VERIFY_LOG)});\n`,
    );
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
        history: path.join(common, 'review-freeze-history.jsonl'),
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

function withGate(packet, files, logText = VERIFY_LOG) {
    const logPath = path.join(files, `gate-${packet.task_id}.log`);
    fs.writeFileSync(logPath, logText, { mode: 0o600 });
    fs.chmodSync(logPath, 0o600);
    const log = sha256(fs.readFileSync(logPath));
    const gated = {
        ...packet,
        test: {
            command: 'node scripts/verify.mjs',
            exit_code: 0,
            passed: 1,
            failed: 0,
            skipped: null,
            ran_by: 'implementer',
            evidence_level: 'offline',
            log_sha256: log,
            log_path: logPath,
        },
        gate: {
            name: 'offline-tests',
            sha: log,
            epoch: '2026-12-06T00:00:00Z',
            steps: [{
                name: 'node scripts/verify.mjs',
                exit_code: 0,
                log_sha256: log,
            }],
            result: 'PASS',
            expires_at: null,
            acceptance: [],
        },
    };
    gated.packet_hash = packetHash(gated);
    return gated;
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
    const { dir, files, common, freeze } = fixture();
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

        const noVerdictClose = runFreeze(dir, ['close']);
        assert.equal(noVerdictClose.status, 2);
        assert.match(noVerdictClose.stderr, /recorded verdict/);
        const closed = runFreeze(dir, [
            'close', '--supersede', '--approved-by', 'test-user',
            '--reason', 'test close',
        ]);
        assert.equal(closed.status, 0, closed.stderr);
        const allowed = runFreeze(dir, ['check-commit']);
        assert.equal(allowed.status, 0, allowed.stderr);

        const fakeFiles = {
            ...packet,
            changed_files: [],
            sensitive_paths: [],
        };
        fakeFiles.packet_hash = packetHash(fakeFiles);
        const fakeFilesPath = writeJson(files, 'fake-files.json', fakeFiles);
        const fakeFilesOpen = runFreeze(dir, ['open', '--packet', fakeFilesPath]);
        assert.equal(fakeFilesOpen.status, 2);
        assert.match(fakeFilesOpen.stderr, /changed_files does not match/);

        const fakeBranch = { ...packet, branch: 'other-branch' };
        fakeBranch.packet_hash = packetHash(fakeBranch);
        const fakeBranchPath = writeJson(files, 'fake-branch.json', fakeBranch);
        const fakeBranchOpen = runFreeze(dir, ['open', '--packet', fakeBranchPath]);
        assert.equal(fakeBranchOpen.status, 2);
        assert.match(fakeBranchOpen.stderr, /branch is not the current branch/);

        const reopened = runFreeze(dir, ['open', '--packet', packetFile]);
        assert.equal(reopened.status, 0, reopened.stderr);
        const reopenedStatus = JSON.parse(runFreeze(dir, ['status']).stdout);
        assert.equal(reopenedStatus.superseded_from, null);
        const same = runFreeze(dir, ['open', '--packet', packetFile]);
        assert.equal(same.status, 0);
        assert.match(same.stdout, /already frozen/);

        const other = { ...packet, task_id: 'msc-test-freeze-other' };
        other.packet_hash = packetHash(other);
        const otherFile = writeJson(files, 'other.json', other);
        const conflict = runFreeze(dir, ['open', '--packet', otherFile]);
        assert.equal(conflict.status, 2);
        assert.match(conflict.stderr, /active freeze/);
        const noApproval = runFreeze(dir, ['open', '--packet', otherFile, '--supersede']);
        assert.equal(noApproval.status, 2);
        assert.match(noApproval.stderr, /approved-by/);
        const bidi = runFreeze(dir, [
            'open', '--packet', otherFile, '--supersede',
            '--approved-by', 'test-user', '--reason', 'bad\u202ereason',
        ]);
        assert.equal(bidi.status, 2);
        assert.match(bidi.stderr, /control characters/);
        const superseded = runFreeze(dir, [
            'open', '--packet', otherFile, '--supersede',
            '--approved-by', 'test-user', '--reason', 'test supersede',
        ]);
        assert.equal(superseded.status, 0, superseded.stderr);
        const supersededStatus = JSON.parse(runFreeze(dir, ['status']).stdout);
        assert.equal(supersededStatus.superseded_from, packet.packet_hash);
        assert.equal(supersededStatus.approved_by, 'test-user');
        const closedSupersede = runFreeze(dir, [
            'close', '--supersede', '--approved-by', 'test-user',
            '--reason', 'close supersede',
        ]);
        assert.equal(closedSupersede.status, 0, closedSupersede.stderr);
        const history = fs.readFileSync(
            path.join(common, 'review-freeze-history.jsonl'), 'utf8',
        ).trim().split('\n').map(JSON.parse);
        assert.ok(history.some((row) => (
            row.action === 'supersede-close'
            && row.approved_by === 'test-user'
            && row.reason === 'close supersede'
        )));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze push gate requires PASS, gate, fast-forward and exact tip', () => {
    const { dir, files, git } = fixture();
    try {
        const packet = withGate(packetFixture(dir), files);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        const ledger = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(ledger.status, 0, ledger.stderr);

        const allowed = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', packet.head_sha),
        );
        assert.equal(allowed.status, 0, allowed.stderr);

        const merge = git(
            'commit-tree', packet.head_tree,
            '-p', packet.merge_base, '-p', packet.head_sha, '-m', 'merge',
        );
        const mergeAllowed = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', merge),
        );
        assert.equal(mergeAllowed.status, 0, mergeAllowed.stderr);

        const tag = runFreeze(
            dir, ['check-push'], pushLine('refs/tags/v1', packet.head_sha),
        );
        assert.equal(tag.status, 2);
        assert.match(tag.stderr, /tag push/);

        const tagDelete = runFreeze(
            dir, ['check-push'],
            `(delete) ${'0'.repeat(40)} refs/tags/v1 ${'0'.repeat(40)}\n`,
        );
        assert.equal(tagDelete.status, 2);
        assert.match(tagDelete.stderr, /tag push/);

        const branchDelete = runFreeze(
            dir, ['check-push'],
            `(delete) ${'0'.repeat(40)} refs/heads/old ${packet.head_sha}\n`,
        );
        assert.equal(branchDelete.status, 2);
        assert.match(branchDelete.stderr, /deletion/);

        fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra\n');
        git('add', 'extra.txt');
        git('commit', '-m', 'extra');
        const extra = git('rev-parse', 'HEAD');
        const blocked = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', extra),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);

        const force = runFreeze(
            dir, ['check-push'],
            `refs/heads/feature ${packet.head_sha} refs/heads/feature ${extra}\n`,
        );
        assert.equal(force.status, 2);
        assert.match(force.stderr, /non-fast-forward/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze rejects hidden history and unreviewed merge parents', () => {
    const hidden = fixture();
    try {
        const packet = withGate(packetFixture(hidden.dir), hidden.files);
        const packetFile = writeJson(hidden.files, 'packet.json', packet);
        const verdictFile = writeJson(hidden.files, 'verdict.json', verdictFor(packet));
        assert.equal(appendVerdict(hidden.dir, packetFile, verdictFile).status, 0);

        fs.writeFileSync(path.join(hidden.dir, 'secret.txt'), 'secret\n');
        hidden.git('add', 'secret.txt');
        hidden.git('commit', '-m', 'add secret');
        fs.rmSync(path.join(hidden.dir, 'secret.txt'));
        hidden.git('add', '-A');
        hidden.git('commit', '-m', 'remove secret');
        const netZero = hidden.git('rev-parse', 'HEAD');
        assert.equal(
            hidden.git('rev-parse', `${netZero}^{tree}`),
            packet.head_tree,
        );
        const blocked = runFreeze(
            hidden.dir, ['check-push'], pushLine('refs/heads/feature', netZero),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);
    } finally {
        fs.rmSync(hidden.dir, { recursive: true, force: true });
        fs.rmSync(hidden.files, { recursive: true, force: true });
    }

    const ours = fixture();
    try {
        const packet = withGate(packetFixture(ours.dir), ours.files);
        const packetFile = writeJson(ours.files, 'packet.json', packet);
        const verdictFile = writeJson(ours.files, 'verdict.json', verdictFor(packet));
        assert.equal(appendVerdict(ours.dir, packetFile, verdictFile).status, 0);
        ours.git('checkout', '-b', 'side');
        fs.writeFileSync(path.join(ours.dir, 'side.txt'), 'side\n');
        ours.git('add', 'side.txt');
        ours.git('commit', '-m', 'side');
        ours.git('checkout', 'feature');
        ours.git('merge', '-s', 'ours', 'side', '-m', 'ours merge');
        const merge = ours.git('rev-parse', 'HEAD');
        const blocked = runFreeze(
            ours.dir, ['check-push'], pushLine('refs/heads/feature', merge),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);
    } finally {
        fs.rmSync(ours.dir, { recursive: true, force: true });
        fs.rmSync(ours.files, { recursive: true, force: true });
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

test('review freeze uses the latest verdict for each reviewer', () => {
    const { dir, files } = fixture();
    try {
        const packet = withGate(packetFixture(dir), files);
        const packetFile = writeJson(files, 'packet.json', packet);
        const passFile = writeJson(files, 'pass.json', verdictFor(packet));
        assert.equal(appendVerdict(dir, packetFile, passFile).status, 0);
        const noGoFile = writeJson(files, 'no-go.json', verdictFor(packet, {
            verdict: 'NO_GO',
            findings: [{
                id: 'H1',
                severity: 'high',
                file: 'feature.txt:1',
                evidence: 'later review',
                status: 'open',
                fixed: '',
                fail_first_commit: '',
            }],
        }));
        assert.equal(appendVerdict(dir, packetFile, noGoFile).status, 0);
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

test('review freeze lets a regenerated-packet NO_GO supersede the old PASS', () => {
    const { dir, files } = fixture();
    try {
        const first = withGate(packetFixture(dir), files);
        const firstFile = writeJson(files, 'first.json', first);
        const firstVerdict = writeJson(files, 'first-verdict.json', verdictFor(first));
        assert.equal(appendVerdict(dir, firstFile, firstVerdict).status, 0);

        const second = withGate(packetFixture(dir), files);
        assert.notEqual(second.packet_hash, first.packet_hash);
        const secondFile = writeJson(files, 'second.json', second);
        const secondVerdict = writeJson(files, 'second-verdict.json', verdictFor(second, {
            verdict: 'NO_GO',
            findings: [{
                id: 'H1',
                severity: 'high',
                file: 'feature.txt:1',
                evidence: 'regenerated packet later review',
                status: 'open',
                fixed: '',
                fail_first_commit: '',
            }],
        }));
        assert.equal(appendVerdict(dir, secondFile, secondVerdict).status, 0);
        const blocked = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', second.head_sha),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze rejects forged or malformed ledger rows', () => {
    const { dir, ledger } = fixture();
    try {
        const forged = {
            project: 'msc',
            verdict: 'PASS',
            task_id: 'forged',
            model: 'forged',
            session: 'forged',
            packet_hash: 'a'.repeat(64),
            verdict_hash: 'a'.repeat(64),
            diff_sha256: 'a'.repeat(64),
            gate_sha: 'a'.repeat(64),
            test_log_sha256: 'a'.repeat(64),
            merge_base: 'a'.repeat(40),
            head_sha: 'a'.repeat(40),
            head_tree: 'a'.repeat(40),
            open_high: 0,
            open_medium: 0,
            test_exit_code: 0,
            gate: {
                result: 'PASS',
                sha: 'a'.repeat(64),
                steps: [],
                expires_at: '2000-01-01T00:00:00Z',
            },
        };
        fs.writeFileSync(ledger, `${JSON.stringify(forged)}\n`, { mode: 0o600 });
        const forgedResult = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', 'b'.repeat(40)),
        );
        assert.equal(forgedResult.status, 2);
        assert.match(forgedResult.stderr, /push blocked/);

        fs.writeFileSync(ledger, 'null\n', { mode: 0o600 });
        const nullResult = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', 'b'.repeat(40)),
        );
        assert.equal(nullResult.status, 2);
        assert.doesNotMatch(nullResult.stderr, /TypeError/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('review ledger rejects an invalid gate on PASS', () => {
    const { dir, files } = fixture();
    try {
        const packet = withGate(packetFixture(dir), files);
        const bad = {
            ...packet,
            gate: { ...packet.gate, steps: [] },
        };
        bad.packet_hash = packetHash(bad);
        const packetFile = writeJson(files, 'bad-gate.json', bad);
        const verdictFile = writeJson(files, 'bad-gate-verdict.json', verdictFor(bad));
        const result = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(result.status, 2);
        assert.match(result.stderr, /gate steps/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze reruns the gate instead of trusting a forged log', () => {
    const { dir, files } = fixture();
    try {
        const base = withGate(packetFixture(dir), files);
        const logPath = path.join(files, 'forged-gate.log');
        fs.writeFileSync(logPath, 'forged log without any test run\n', { mode: 0o600 });
        fs.chmodSync(logPath, 0o600);
        const hash = sha256(fs.readFileSync(logPath));
        const forged = {
            ...base,
            test: { ...base.test, log_path: logPath, log_sha256: hash },
            gate: {
                ...base.gate,
                sha: hash,
                steps: [{
                    name: 'node scripts/verify.mjs',
                    exit_code: 0,
                    log_sha256: hash,
                }],
            },
        };
        forged.packet_hash = packetHash(forged);
        const packetFile = writeJson(files, 'forged-gate-packet.json', forged);
        const verdictFile = writeJson(files, 'forged-gate-verdict.json', verdictFor(forged));
        const forgedAppend = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(forgedAppend.status, 2);
        assert.match(forgedAppend.stderr, /test log/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze rechecks packet files and verdict findings', () => {
    const { dir, files, ledger } = fixture();
    try {
        const base = withGate(packetFixture(dir), files);
        const forgedPacket = {
            ...base,
            changed_files: [],
            sensitive_paths: [],
        };
        forgedPacket.packet_hash = packetHash(forgedPacket);
        const forgedVerdict = verdictFor(forgedPacket, {
            findings: [{
                id: 'H1',
                severity: 'high',
                file: 'feature.txt:1',
                evidence: 'forged row hides an open high finding',
                status: 'open',
                fixed: '',
                fail_first_commit: '',
            }],
        });
        const packetFile = writeJson(files, 'c1-packet.json', forgedPacket);
        const verdictFile = writeJson(files, 'c1-verdict.json', forgedVerdict);
        const row = {
            project: 'msc',
            task_id: forgedPacket.task_id,
            packet_path: packetFile,
            verdict_path: verdictFile,
            diff_sha256: forgedPacket.diff_sha256,
            base_tree: forgedPacket.base_tree,
            merge_base: forgedPacket.merge_base,
            head_sha: forgedPacket.head_sha,
            head_tree: forgedPacket.head_tree,
            model: 'step-5',
            session: 'msc-step',
            review_kind: 'code',
            verdict: 'PASS',
            packet_hash: forgedPacket.packet_hash,
            verdict_hash: sha256(canonical(forgedVerdict)),
            findings: 1,
            finding_details: [],
            open_high: 0,
            open_medium: 0,
            open_low: 0,
            false_positives: 0,
            rework: false,
            gate: forgedPacket.gate,
            gate_sha: sha256(canonical(forgedPacket.gate)),
            gate_result: 'PASS',
            test_exit_code: 0,
            test_log_sha256: forgedPacket.test.log_sha256,
            test_log_path: forgedPacket.test.log_path,
            freeze_mode: 'branch',
            signed_at: '2026-12-06T00:00:00Z',
        };
        fs.writeFileSync(ledger, `${JSON.stringify(row)}\n`, { mode: 0o600 });
        const blocked = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', forgedPacket.head_sha),
        );
        assert.equal(blocked.status, 2);
        assert.match(blocked.stderr, /push blocked/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze requires an anchored positive test summary', () => {
    const { dir, files } = fixture();
    try {
        const packet = withGate(
            packetFixture(dir),
            files,
            'NOT OK cli tests (1)\nOK all offline checks\n',
        );
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        const notOkAppend = appendVerdict(dir, packetFile, verdictFile);
        assert.equal(notOkAppend.status, 2);
        assert.match(notOkAppend.stderr, /CLI test count/);

        const bare = {
            ...packet,
            test: { ...packet.test, passed: null },
        };
        bare.packet_hash = packetHash(bare);
        const bareFile = writeJson(files, 'bare.json', bare);
        const bareVerdict = writeJson(files, 'bare-verdict.json', verdictFor(bare));
        const bareAppend = appendVerdict(dir, bareFile, bareVerdict);
        assert.equal(bareAppend.status, 2);
        assert.match(bareAppend.stderr, /test passed count/);

        const offline = withGate(
            packetFixture(dir),
            files,
            'OK cli tests (1)\nNOT OK all offline checks\n',
        );
        const offlineFile = writeJson(files, 'offline.json', offline);
        const offlineVerdict = writeJson(
            files, 'offline-verdict.json', verdictFor(offline),
        );
        const offlineAppend = appendVerdict(dir, offlineFile, offlineVerdict);
        assert.equal(offlineAppend.status, 2);
        assert.match(offlineAppend.stderr, /offline success/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review freeze ignores environment-dependent scan counts', () => {
    const { dir, files } = fixture();
    try {
        const packet = withGate(packetFixture(dir), files, VERIFY_LOG_SCAN2);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        assert.equal(appendVerdict(dir, packetFile, verdictFile).status, 0);
        const allowed = runFreeze(
            dir, ['check-push'], pushLine('refs/heads/feature', packet.head_sha),
        );
        assert.equal(allowed.status, 0, allowed.stderr);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('install hooks adds freeze checks to pre-commit and pre-push', () => {
    const { dir, files, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        const hooks = git('rev-parse', '--git-path', 'hooks');
        const preCommit = fs.readFileSync(path.join(dir, hooks, 'pre-commit'), 'utf8');
        const preMerge = fs.readFileSync(path.join(dir, hooks, 'pre-merge-commit'), 'utf8');
        const commitMsg = fs.readFileSync(path.join(dir, hooks, 'commit-msg'), 'utf8');
        const postCommit = fs.readFileSync(path.join(dir, hooks, 'post-commit'), 'utf8');
        const postMerge = fs.readFileSync(path.join(dir, hooks, 'post-merge'), 'utf8');
        const prePush = fs.readFileSync(path.join(dir, hooks, 'pre-push'), 'utf8');
        assert.match(preCommit, /review-freeze\.mjs" check-commit/);
        assert.match(preCommit, /precommit\.mjs/);
        assert.match(preMerge, /review-freeze\.mjs" check-commit/);
        assert.match(commitMsg, /review-hook-ok/);
        assert.match(postCommit, /review-bypass\.mjs" record/);
        assert.match(postMerge, /unrecorded --no-verify merge/);
        assert.match(prePush, /review-freeze\.mjs" check-push/);

        const packetFile = writeJson(files, 'packet.json', packetFixture(dir));
        assert.equal(
            runFreeze(dir, ['open', '--packet', packetFile]).status,
            0,
        );
        git('checkout', '-b', 'side');
        fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
        git('add', 'side.txt');
        git('commit', '-m', 'side');
        git('checkout', 'feature');
        const merge = spawnSync('git', ['merge', '--no-ff', 'side', '-m', 'merge'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.notEqual(merge.status, 0);
        assert.match(`${merge.stdout}${merge.stderr}`, /commit blocked/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('a normal merge does not create a bypass record', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        git('checkout', '-b', 'side');
        fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
        git('add', 'side.txt');
        git('commit', '-m', 'side');
        git('checkout', 'feature');
        const merge = spawnSync('git', ['merge', '--no-ff', 'side', '-m', 'merge'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(merge.status, 0, merge.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 0, `${check.stderr}${check.stdout}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a conflicted merge resolved with --no-verify is recorded', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        git('checkout', '-b', 'side', 'main');
        fs.writeFileSync(path.join(dir, 'feature.txt'), 'side\n');
        git('add', 'feature.txt');
        git('commit', '-m', 'side');
        git('checkout', 'feature');
        const conflicted = spawnSync('git', ['merge', 'side'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.notEqual(conflicted.status, 0);
        fs.writeFileSync(path.join(dir, 'feature.txt'), 'resolved\n');
        git('add', 'feature.txt');
        const resolved = spawnSync('git', ['commit', '--no-verify', '-m', 'resolve'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(resolved.status, 0, resolved.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a normal conflicted merge leaves no stale marker', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        git('checkout', '-b', 'side', 'main');
        fs.writeFileSync(path.join(dir, 'feature.txt'), 'side\n');
        git('add', 'feature.txt');
        git('commit', '-m', 'side');
        git('checkout', 'feature');
        spawnSync('git', ['merge', 'side'], { cwd: dir, encoding: 'utf8' });
        fs.writeFileSync(path.join(dir, 'feature.txt'), 'resolved\n');
        git('add', 'feature.txt');
        git('commit', '-m', 'resolve');
        const clean = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(clean.status, 0, `${clean.stderr}${clean.stdout}`);

        fs.writeFileSync(path.join(dir, 'next.txt'), 'next\n');
        git('add', 'next.txt');
        const bypass = spawnSync('git', ['commit', '--no-verify', '-m', 'bypass'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(bypass.status, 0, bypass.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('fast-forward and squash merges do not create bypass records', () => {
    for (const mode of ['--ff-only', '--squash']) {
        const { dir, git } = fixture();
        try {
            const installed = spawnSync(process.execPath, [
                path.join(dir, 'scripts', 'install-hooks.mjs'),
            ], { cwd: dir, encoding: 'utf8' });
            assert.equal(installed.status, 0, installed.stderr);
            git('checkout', '-b', 'side');
            fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
            git('add', 'side.txt');
            git('commit', '-m', 'side');
            git('checkout', 'feature');
            const merge = spawnSync('git', ['merge', mode, 'side'], {
                cwd: dir, encoding: 'utf8',
            });
            assert.equal(merge.status, 0, merge.stderr);
            const check = spawnSync(process.execPath, [
                path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
            ], { cwd: dir, encoding: 'utf8' });
            assert.equal(check.status, 0, `${mode}: ${check.stderr}${check.stdout}`);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

test('post-merge records a --no-verify merge bypass', () => {
    const { dir, files, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        const packetFile = writeJson(files, 'packet.json', packetFixture(dir));
        assert.equal(runFreeze(dir, ['open', '--packet', packetFile]).status, 0);
        git('checkout', '-b', 'side');
        fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
        git('add', 'side.txt');
        git('commit', '-m', 'side');
        git('checkout', 'feature');
        const merge = spawnSync('git', ['merge', '--no-verify', '--no-ff', 'side', '-m', 'merge'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(merge.status, 0, merge.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify merge/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('a stale marker after commit-msg failure does not hide a bypass', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        const hooks = git('rev-parse', '--git-path', 'hooks');
        const commitMsg = path.join(dir, hooks, 'commit-msg');
        fs.writeFileSync(commitMsg, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        fs.chmodSync(commitMsg, 0o755);
        fs.writeFileSync(path.join(dir, 'normal.txt'), 'normal\n');
        git('add', 'normal.txt');
        const failed = spawnSync('git', ['commit', '-m', 'will fail'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.notEqual(failed.status, 0);
        fs.writeFileSync(commitMsg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        fs.chmodSync(commitMsg, 0o755);
        const bypass = spawnSync('git', ['commit', '--no-verify', '-m', 'bypass'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(bypass.status, 0, bypass.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('root and cancelled commits do not hide a later bypass', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-root-'));
    try {
        fs.mkdirSync(path.join(dir, 'scripts'));
        for (const [source, name] of [
            [REVIEW, 'review-packet.mjs'],
            [REVIEW_LIB, 'review-packet-lib.mjs'],
            [WORKFLOW_RULES, 'workflow-rules.mjs'],
            [SCAN, 'review-content-scan.mjs'],
            [BYPASS, 'review-bypass.mjs'],
            [LEDGER, 'review-ledger.mjs'],
            [FREEZE, 'review-freeze.mjs'],
            [INSTALL_HOOKS, 'install-hooks.mjs'],
        ]) {
            fs.copyFileSync(source, path.join(dir, 'scripts', name));
        }
        fs.writeFileSync(
            path.join(dir, 'scripts', 'precommit.mjs'), 'process.exit(0);\n',
        );
        const git = (...args) => {
            const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            return result.stdout.trim();
        };
        git('init', '-b', 'main');
        git('config', 'user.email', 'test@example.invalid');
        git('config', 'user.name', 'Test');
        fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
        git('add', 'base.txt');
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        git('commit', '-m', 'root');
        const clean = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(clean.status, 0, `${clean.stderr}${clean.stdout}`);

        fs.writeFileSync(path.join(dir, 'next.txt'), 'next\n');
        git('add', 'next.txt');
        const cancelled = spawnSync('git', ['commit'], {
            cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'false' },
        });
        assert.notEqual(cancelled.status, 0);
        const bypass = spawnSync('git', ['commit', '--no-verify', '-m', 'bypass'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(bypass.status, 0, bypass.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('post-commit records an unrecorded --no-verify commit', () => {
    const { dir, git } = fixture();
    try {
        const installed = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'install-hooks.mjs'),
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(installed.status, 0, installed.stderr);
        fs.writeFileSync(path.join(dir, 'normal.txt'), 'normal\n');
        git('add', 'normal.txt');
        git('commit', '-m', 'normal');
        fs.writeFileSync(path.join(dir, 'bypass.txt'), 'bypass\n');
        git('add', 'bypass.txt');
        const bypassCommit = spawnSync('git', ['commit', '--no-verify', '-m', 'bypass'], {
            cwd: dir, encoding: 'utf8',
        });
        assert.equal(bypassCommit.status, 0, bypassCommit.stderr);
        const check = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-bypass.mjs'), 'check',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(check.status, 1);
        assert.match(check.stdout, /unrecorded --no-verify/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
