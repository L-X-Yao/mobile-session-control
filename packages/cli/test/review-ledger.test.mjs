// Review ledger keeps verdicts bound to a packet in private, append-only state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packetHash, sha256 } from '../../../scripts/review-packet-lib.mjs';

const REVIEW = fileURLToPath(new URL('../../../scripts/review-packet.mjs', import.meta.url));
const REVIEW_LIB = fileURLToPath(
    new URL('../../../scripts/review-packet-lib.mjs', import.meta.url),
);
const WORKFLOW_RULES = fileURLToPath(
    new URL('../../../scripts/workflow-rules.mjs', import.meta.url),
);
const LEDGER = fileURLToPath(new URL('../../../scripts/review-ledger.mjs', import.meta.url));
const SCAN = fileURLToPath(
    new URL('../../../scripts/review-content-scan.mjs', import.meta.url),
);

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-ledger-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(REVIEW, path.join(dir, 'scripts', 'review-packet.mjs'));
    fs.copyFileSync(REVIEW_LIB, path.join(dir, 'scripts', 'review-packet-lib.mjs'));
    fs.copyFileSync(WORKFLOW_RULES, path.join(dir, 'scripts', 'workflow-rules.mjs'));
    fs.copyFileSync(SCAN, path.join(dir, 'scripts', 'review-content-scan.mjs'));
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
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-files-'));
    return { dir, git, files, ledger: path.join(common, 'review-ledger.jsonl') };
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

function writeJson(directory, name, value) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
    return file;
}

function append(dir, packetFile, verdictFile, extra = []) {
    return spawnSync(process.execPath, [
        path.join(dir, 'scripts', 'review-ledger.mjs'), 'append',
        '--packet', packetFile, '--verdict', verdictFile, ...extra,
    ], { cwd: dir, encoding: 'utf8' });
}

function readLedger(file) {
    return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
}

test('review ledger appends a packet-bound verdict with private permissions', () => {
    const { dir, files, ledger } = fixture();
    try {
        const packet = packetFixture(dir);
        assert.equal(packetHash(packet), packet.packet_hash);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));

        const first = append(dir, packetFile, verdictFile);
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /appended msc PASS/);
        assert.equal(fs.statSync(ledger).mode & 0o777, 0o600);
        const rows = readLedger(ledger);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].packet_hash, packet.packet_hash);
        assert.equal(rows[0].diff_sha256, packet.diff_sha256);
        assert.equal(rows[0].base_tree, packet.base_tree);
        assert.equal(rows[0].head_sha, packet.head_sha);
        assert.equal(rows[0].model, 'step-5');
        assert.equal(rows[0].session, 'msc-step');
        assert.equal(rows[0].verdict, 'PASS');
        assert.equal(rows[0].open_high, 0);
        assert.equal(rows[0].open_medium, 0);
        assert.match(rows[0].toolchain_lock_sha, /^[0-9a-f]{64}$/);
        assert.equal(rows[0].brief_sha, null);
        assert.match(rows[0].verdict_hash, /^[0-9a-f]{64}$/);

        const duplicate = append(dir, packetFile, verdictFile);
        assert.equal(duplicate.status, 0, duplicate.stderr);
        assert.match(duplicate.stdout, /already recorded/);
        assert.equal(readLedger(ledger).length, 1);

        const corrected = writeJson(files, 'corrected.json', verdictFor(packet, {
            findings: [{
                id: 'L1',
                severity: 'low',
                file: 'feature.txt:1',
                evidence: 'review message',
                status: 'open',
            }],
            false_positives: 1,
            rework: true,
        }));
        const correction = append(dir, packetFile, corrected);
        assert.equal(correction.status, 0, correction.stderr);
        const correctedRows = readLedger(ledger);
        assert.equal(correctedRows.length, 2);
        assert.equal(correctedRows[1].false_positives, 1);
        assert.equal(correctedRows[1].rework, true);
        assert.equal(correctedRows[1].findings, 1);
        assert.equal(correctedRows[1].finding_details.length, 1);
        assert.equal(correctedRows[1].open_low, 1);

        const query = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-ledger.mjs'), 'query',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(query.status, 0, query.stderr);
        assert.match(query.stdout, /msc-test-ledger/);
        assert.match(query.stdout, /2 entries/);

        const noNewline = path.join(files, 'no-newline.jsonl');
        fs.writeFileSync(noNewline, fs.readFileSync(ledger, 'utf8').replace(/\n$/, ''));
        fs.chmodSync(noNewline, 0o600);
        const extra = writeJson(files, 'extra.json', verdictFor(packet, {
            model: 'step-5-extra',
        }));
        const extraAppend = append(dir, packetFile, extra, ['--file', noNewline]);
        assert.equal(extraAppend.status, 0, extraAppend.stderr);
        assert.equal(readLedger(noNewline).length, 3);

        const openCopy = path.join(files, 'ledger-0644.jsonl');
        fs.copyFileSync(ledger, openCopy);
        fs.chmodSync(openCopy, 0o644);
        const openQuery = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-ledger.mjs'), 'query', '--file', openCopy,
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(openQuery.status, 2);
        assert.match(openQuery.stderr, /permissions must be 0600/);

        const link = path.join(files, 'ledger-link.jsonl');
        fs.symlinkSync(ledger, link);
        const linkQuery = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-ledger.mjs'), 'query', '--file', link,
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(linkQuery.status, 2);
        assert.match(linkQuery.stderr, /regular file, not a symlink/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review ledger rejects tampering, provisional PASS and unfounded fixes', () => {
    const { dir, files, git } = fixture();
    try {
        const packet = packetFixture(dir);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));

        const tampered = { ...packet, task_id: 'msc-tampered' };
        const tamperedFile = writeJson(files, 'tampered.json', tampered);
        const edited = append(dir, tamperedFile, verdictFile);
        assert.equal(edited.status, 2);
        assert.match(edited.stderr, /packet_hash does not match/);

        const oldSchema = { ...packet, schema: 'review-packet/1' };
        oldSchema.packet_hash = packetHash(oldSchema);
        const oldSchemaFile = writeJson(files, 'old-schema.json', oldSchema);
        const oldSchemaVerdict = writeJson(
            files, 'old-schema-verdict.json',
            verdictFor({ ...oldSchema, packet_hash: oldSchema.packet_hash }),
        );
        const oldSchemaAppend = append(dir, oldSchemaFile, oldSchemaVerdict);
        assert.equal(oldSchemaAppend.status, 2);
        assert.match(oldSchemaAppend.stderr, /unsupported packet schema/);

        const fakeHead = { ...packet, head_sha: '0'.repeat(40) };
        fakeHead.packet_hash = packetHash(fakeHead);
        const fakeHeadFile = writeJson(files, 'fake-head.json', fakeHead);
        const fakeHeadVerdict = writeJson(
            files, 'fake-head-verdict.json',
            verdictFor({ ...fakeHead, packet_hash: fakeHead.packet_hash }),
        );
        const fakeHeadAppend = append(dir, fakeHeadFile, fakeHeadVerdict);
        assert.equal(fakeHeadAppend.status, 2);
        assert.match(fakeHeadAppend.stderr, /head_sha not found/);

        const fakeTree = { ...packet, head_tree: packet.base_tree };
        fakeTree.packet_hash = packetHash(fakeTree);
        const fakeTreeFile = writeJson(files, 'fake-tree.json', fakeTree);
        const fakeTreeVerdict = writeJson(
            files, 'fake-tree-verdict.json',
            verdictFor({ ...fakeTree, packet_hash: fakeTree.packet_hash }),
        );
        const fakeTreeAppend = append(dir, fakeTreeFile, fakeTreeVerdict);
        assert.equal(fakeTreeAppend.status, 2);
        assert.match(fakeTreeAppend.stderr, /head_tree does not match/);

        const fakeDiff = { ...packet, diff_sha256: '0'.repeat(64) };
        fakeDiff.packet_hash = packetHash(fakeDiff);
        const fakeDiffFile = writeJson(files, 'fake-diff.json', fakeDiff);
        const fakeDiffVerdict = writeJson(
            files, 'fake-diff-verdict.json',
            verdictFor({ ...fakeDiff, packet_hash: fakeDiff.packet_hash }),
        );
        const fakeDiffAppend = append(dir, fakeDiffFile, fakeDiffVerdict);
        assert.equal(fakeDiffAppend.status, 2);
        assert.match(fakeDiffAppend.stderr, /diff_sha256 does not match/);

        const noSession = verdictFor(packet);
        delete noSession.session;
        const noSessionFile = writeJson(files, 'no-session.json', noSession);
        const noSessionAppend = append(dir, packetFile, noSessionFile);
        assert.equal(noSessionAppend.status, 2);
        assert.match(noSessionAppend.stderr, /missing fields: session/);

        const blocking = writeJson(files, 'blocking.json', verdictFor(packet, {
            findings: [{
                id: 'H1',
                severity: 'high',
                file: 'feature.txt:1',
                evidence: 'review message',
                status: 'open',
            }],
        }));
        const blockingAppend = append(dir, packetFile, blocking);
        assert.equal(blockingAppend.status, 2);
        assert.match(blockingAppend.stderr, /open high\/medium/);

        fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty\n');
        const provisional = packetFixture(dir, []);
        assert.equal(provisional.worktree, 'provisional');
        const provisionalVerdict = writeJson(
            files, 'provisional-verdict.json', verdictFor(provisional),
        );
        const provisionalFile = writeJson(files, 'provisional.json', provisional);
        const provisionalAppend = append(
            dir, provisionalFile, provisionalVerdict,
            ['--file', path.join(files, 'provisional-ledger.jsonl')],
        );
        assert.equal(provisionalAppend.status, 2);
        assert.match(
            provisionalAppend.stderr,
            /PASS requires a committed base range|provisional packet/,
        );

        const forgedClean = {
            ...provisional,
            worktree: 'clean',
            worktree_hash: 'clean',
        };
        forgedClean.packet_hash = packetHash(forgedClean);
        const forgedCleanFile = writeJson(files, 'forged-clean.json', forgedClean);
        const forgedCleanVerdict = writeJson(
            files, 'forged-clean-verdict.json',
            verdictFor({ ...forgedClean, packet_hash: forgedClean.packet_hash }),
        );
        const forgedCleanAppend = append(
            dir, forgedCleanFile, forgedCleanVerdict,
            ['--file', path.join(files, 'forged-clean-ledger.jsonl')],
        );
        assert.equal(forgedCleanAppend.status, 2);
        assert.match(forgedCleanAppend.stderr, /worktree does not match git status/);
        fs.unlinkSync(path.join(dir, 'dirty.txt'));

        fs.writeFileSync(path.join(dir, 'fail.txt'), 'fail\n');
        git('add', 'fail.txt');
        git('commit', '-m', 'fail-first');
        const failFirst = git('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(dir, 'fix.txt'), 'fix\n');
        git('add', 'fix.txt');
        git('commit', '-m', 'fix');
        const fixed = git('rev-parse', 'HEAD');
        assert.equal(git('status', '--porcelain'), '', 'worktree must be clean before fixed packet');
        const fixedPacket = packetFixture(dir);
        const fixedPacketFile = writeJson(files, 'fixed-packet.json', fixedPacket);
        const validFix = writeJson(files, 'valid-fix.json', verdictFor(fixedPacket, {
            findings: [{
                id: 'F1',
                severity: 'medium',
                file: 'fix.txt:1',
                evidence: 'review message',
                status: 'fixed',
                fixed,
                fail_first_commit: failFirst,
            }],
        }));
        const fixedLedger = path.join(files, 'fixed-ledger.jsonl');
        const validFixAppend = append(
            dir, fixedPacketFile, validFix, ['--file', fixedLedger],
        );
        assert.equal(validFixAppend.status, 0, validFixAppend.stderr);
        const fixedRows = readLedger(fixedLedger);
        assert.equal(fixedRows.length, 1);
        assert.equal(fixedRows[0].finding_details[0].fail_first_commit, failFirst);
        assert.equal(fixedRows[0].finding_details[0].fixed, fixed);

        const baseMerge = git('rev-parse', 'main');
        const unrelated = writeJson(files, 'unrelated.json', verdictFor(fixedPacket, {
            findings: [{
                id: 'F2',
                severity: 'medium',
                file: 'fix.txt:1',
                evidence: 'review message',
                status: 'fixed',
                fixed,
                fail_first_commit: baseMerge,
            }],
        }));
        const unrelatedAppend = append(
            dir, fixedPacketFile, unrelated, ['--file', path.join(files, 'unrelated-ledger.jsonl')],
        );
        assert.equal(unrelatedAppend.status, 2);
        assert.match(unrelatedAppend.stderr, /after the merge base/);

        const mutable = writeJson(files, 'mutable.json', verdictFor(fixedPacket, {
            findings: [{
                id: 'F3',
                severity: 'medium',
                file: 'fix.txt:1',
                evidence: 'review message',
                status: 'fixed',
                fixed,
                fail_first_commit: 'main',
            }],
        }));
        const mutableAppend = append(
            dir, fixedPacketFile, mutable, ['--file', path.join(files, 'mutable-ledger.jsonl')],
        );
        assert.equal(mutableAppend.status, 2);
        assert.match(mutableAppend.stderr, /full 40-hex/);

        const unfounded = writeJson(files, 'unfounded.json', verdictFor(packet, {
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

        const badCommit = writeJson(files, 'bad-commit.json', verdictFor(packet, {
            findings: [{
                id: 'M1',
                severity: 'medium',
                file: 'feature.txt:1',
                evidence: 'review message',
                status: 'fixed',
                fail_first_commit: 'deadbeef',
                fixed: 'deadbeef',
            }],
        }));
        const missingCommit = append(dir, packetFile, badCommit);
        assert.equal(missingCommit.status, 2);
        assert.match(missingCommit.stderr, /full 40-hex/);

        const badText = writeJson(files, 'bad-text.json', verdictFor(packet, {
            model: 'step\n5',
        }));
        const badTextAppend = append(dir, packetFile, badText);
        assert.equal(badTextAppend.status, 2);
        assert.match(badTextAppend.stderr, /control characters/);

        const malformed = path.join(files, 'malformed.json');
        fs.writeFileSync(malformed, '{"secret":"FAKE_SECRET"');
        const malformedAppend = append(dir, packetFile, malformed);
        assert.equal(malformedAppend.status, 2);
        assert.doesNotMatch(malformedAppend.stderr, /FAKE_SECRET/);
        assert.doesNotMatch(malformedAppend.stderr, /malformed\.json/);

        const forgedFiles = {
            ...packet,
            changed_files: [],
            sensitive_paths: [],
        };
        forgedFiles.packet_hash = packetHash(forgedFiles);
        const forgedFilesFile = writeJson(files, 'forged-files.json', forgedFiles);
        const forgedFilesVerdict = writeJson(
            files, 'forged-files-verdict.json',
            verdictFor({ ...forgedFiles, packet_hash: forgedFiles.packet_hash }),
        );
        const forgedFilesAppend = append(dir, forgedFilesFile, forgedFilesVerdict);
        assert.equal(forgedFilesAppend.status, 2);
        assert.match(forgedFilesAppend.stderr, /changed_files does not match git/);

        const emptyTree = git('hash-object', '-t', 'tree', '-w', '/dev/null');
        const unrelatedRoot = git('commit-tree', emptyTree, '-m', 'unrelated');
        const rootDiff = spawnSync(
            'git', ['diff', '--binary', '--full-index', unrelatedRoot, packet.head_sha],
            { cwd: dir, encoding: 'utf8' },
        );
        assert.equal(rootDiff.status, 0, rootDiff.stderr);
        const forgedBase = {
            ...packet,
            merge_base: unrelatedRoot,
            base_tree: emptyTree,
            diff_sha256: sha256(rootDiff.stdout),
        };
        forgedBase.packet_hash = packetHash(forgedBase);
        const forgedBaseFile = writeJson(files, 'forged-base.json', forgedBase);
        const forgedBaseVerdict = writeJson(
            files, 'forged-base-verdict.json',
            verdictFor({ ...forgedBase, packet_hash: forgedBase.packet_hash }),
        );
        const forgedBaseAppend = append(dir, forgedBaseFile, forgedBaseVerdict);
        assert.equal(forgedBaseAppend.status, 2);
        assert.match(forgedBaseAppend.stderr, /merge_base is not an ancestor/);

        const nullFinding = writeJson(files, 'null-finding.json', verdictFor(packet, {
            findings: [null],
        }));
        const nullFindingAppend = append(dir, packetFile, nullFinding);
        assert.equal(nullFindingAppend.status, 2);
        assert.match(nullFindingAppend.stderr, /finding\[0\] must be an object/);
        assert.doesNotMatch(nullFindingAppend.stderr, /TypeError/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});

test('review ledger serializes concurrent identical appends', async () => {
    const { dir, files, ledger } = fixture();
    try {
        const packet = packetFixture(dir);
        const packetFile = writeJson(files, 'packet.json', packet);
        const verdictFile = writeJson(files, 'verdict.json', verdictFor(packet));
        const children = Array.from({ length: 12 }, () => spawn(process.execPath, [
            path.join(dir, 'scripts', 'review-ledger.mjs'), 'append',
            '--packet', packetFile, '--verdict', verdictFile,
        ], { cwd: dir, stdio: 'ignore' }));
        const codes = await Promise.all(children.map((child) => new Promise((resolve) => {
            child.on('exit', resolve);
        })));
        assert.deepEqual(codes, Array(12).fill(0));
        assert.equal(readLedger(ledger).length, 1);
        assert.equal(fs.existsSync(`${ledger}.lock`), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(files, { recursive: true, force: true });
    }
});
