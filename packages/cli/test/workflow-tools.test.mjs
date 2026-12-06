// Unit rules for the local workflow hooks. No git index, service, phone or
// provider is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { blockedStagedFile, isSensitive } from '../../../scripts/workflow-rules.mjs';
import { packetHash } from '../../../scripts/review-packet-lib.mjs';

const BACKUP = fileURLToPath(new URL('../../../scripts/backup-state.mjs', import.meta.url));
const RELEASE = fileURLToPath(new URL('../../../scripts/release-artifacts.mjs', import.meta.url));
const REVIEW = fileURLToPath(new URL('../../../scripts/review-packet.mjs', import.meta.url));
const REVIEW_LIB = fileURLToPath(
    new URL('../../../scripts/review-packet-lib.mjs', import.meta.url),
);
const WORKFLOW_RULES = fileURLToPath(
    new URL('../../../scripts/workflow-rules.mjs', import.meta.url),
);
const SCAN = fileURLToPath(
    new URL('../../../scripts/review-content-scan.mjs', import.meta.url),
);

test('workflow rules block nested private paths and non-regular modes', () => {
    assert.equal(
        blockedStagedFile('packages/foo/.local/state.json'),
        'private-or-runtime-directory',
    );
    assert.equal(
        blockedStagedFile('packages/foo/evidence/log.json'),
        'private-or-runtime-directory',
    );
    assert.equal(
        blockedStagedFile('src/runtime/data.json'),
        'private-or-runtime-directory',
    );
    assert.equal(blockedStagedFile('.LOCAL/state.json'), 'private-or-runtime-directory');
    assert.equal(blockedStagedFile('docs/state-of-things.md'), null);
    assert.equal(blockedStagedFile('docs/state.md'), null);
    assert.equal(blockedStagedFile('scripts/link', '120000'), 'symlink');
    assert.equal(blockedStagedFile('vendor/module', '160000'), 'gitlink');
    assert.equal(blockedStagedFile('config/.env.local'), 'environment-file');
    assert.equal(blockedStagedFile('config/.env.example'), null);
    assert.equal(blockedStagedFile('runtime.log'), 'runtime-or-key-file');
});

test('workflow rules mark sensitive source and protocol paths', () => {
    assert.equal(isSensitive('packages/server/src/relay.mjs'), true);
    assert.equal(isSensitive('packages/cli/src/session/host.mjs'), true);
    assert.equal(isSensitive('packages/cli/src/service.mjs'), true);
    assert.equal(isSensitive('deploy/msc-relay.service.example'), true);
    assert.equal(isSensitive('docs/M1-PROTOCOL.md'), true);
    assert.equal(isSensitive('docs/SERVICE.md'), true);
    assert.equal(isSensitive('apps/web/app.js'), true);
    assert.equal(isSensitive('apps/web/sw.js'), true);
    assert.equal(isSensitive('apps/android/app/src/main/AndroidManifest.xml'), true);
    assert.equal(isSensitive('scripts/scan-patterns.mjs'), true);
    assert.equal(isSensitive('scripts/workflow-rules.mjs'), true);
    assert.equal(isSensitive('scripts/precommit.mjs'), true);
    assert.equal(isSensitive('scripts/verify.mjs'), true);
    assert.equal(isSensitive('scripts/review-packet.mjs'), true);
    assert.equal(isSensitive('scripts/install-hooks.mjs'), true);
    assert.equal(isSensitive('scripts/backup-state.mjs'), true);
    assert.equal(isSensitive('scripts/release-artifacts.mjs'), true);
    assert.equal(isSensitive('scripts/scenario.mjs'), true);
    assert.equal(isSensitive('scripts/e2e-web.mjs'), true);
    assert.equal(isSensitive('scripts/soak.mjs'), true);
    assert.equal(isSensitive('.github/workflows/ci.yml'), true);
    assert.equal(isSensitive('apps/web/style.css'), false);
    assert.equal(isSensitive('README.md'), false);
    assert.equal(isSensitive('docs/DEVELOPMENT-WORKFLOW.md'), false);
});

test('review packet pins a committed branch to a clean base diff', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-'));
    let outDir = null;
    try {
        fs.mkdirSync(path.join(dir, 'scripts'));
        fs.copyFileSync(REVIEW, path.join(dir, 'scripts', 'review-packet.mjs'));
        fs.copyFileSync(REVIEW_LIB, path.join(dir, 'scripts', 'review-packet-lib.mjs'));
        fs.copyFileSync(
            WORKFLOW_RULES, path.join(dir, 'scripts', 'workflow-rules.mjs'),
        );
        fs.copyFileSync(SCAN, path.join(dir, 'scripts', 'review-content-scan.mjs'));
        fs.writeFileSync(
            path.join(dir, 'scripts', 'verify.mjs'),
            'console.log("OK cli tests (1)");\nconsole.log("OK all offline checks");\n',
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

        const packet = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--base', 'main',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(packet.status, 0, packet.stderr);
        assert.match(packet.stdout, /base: main \([0-9a-f]{7}\)/);
        assert.match(packet.stdout, /diff-sha256: [0-9a-f]{64}/);
        assert.match(packet.stdout, /changed files \(1\):/);
        assert.match(packet.stdout, /feature\.txt/);
        assert.match(packet.stdout, /worktree: clean/);

        const jsonPacket = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'),
            '--base', 'main', '--json', '--task-id', 'msc-test-json',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(jsonPacket.status, 0, jsonPacket.stderr);
        const pinned = JSON.parse(jsonPacket.stdout);
        assert.equal(pinned.schema, 'review-packet/2');
        assert.equal(pinned.project, 'msc');
        assert.equal(pinned.task_id, 'msc-test-json');
        assert.match(pinned.head_sha, /^[0-9a-f]{40}$/);
        assert.match(pinned.head_tree, /^[0-9a-f]{40}$/);
        assert.match(pinned.base_tree, /^[0-9a-f]{40}$/);
        assert.match(pinned.diff_sha256, /^[0-9a-f]{64}$/);
        assert.match(pinned.packet_hash, /^[0-9a-f]{64}$/);
        assert.equal(pinned.worktree, 'clean');
        assert.equal(pinned.worktree_hash, 'refs-frozen');
        assert.deepEqual(pinned.changed_files, ['feature.txt']);
        assert.equal(pinned.test.evidence_level, 'NO_DATA');
        assert.equal(pinned.blind, false);
        assert.equal(packetHash(pinned), pinned.packet_hash);

        const gated = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'),
            '--base', 'main', '--json', '--with-tests', '--task-id', 'msc-test-gate',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(gated.status, 0, gated.stderr);
        const gatedPacket = JSON.parse(gated.stdout);
        assert.equal(gatedPacket.gate.result, 'PASS');
        assert.equal(gatedPacket.gate.steps[0].exit_code, 0);
        assert.match(gatedPacket.gate.sha, /^[0-9a-f]{64}$/);
        assert.equal(gatedPacket.test.passed, 1);
        assert.equal(packetHash(gatedPacket), gatedPacket.packet_hash);

        fs.writeFileSync(
            path.join(dir, 'scripts', 'verify.mjs'),
            'console.log("OK cli tests (1)");\nconsole.log("NOT OK all offline checks");\n',
        );
        git('add', 'scripts/verify.mjs');
        git('commit', '-m', 'negative offline marker');
        const negative = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'),
            '--base', 'main', '--json', '--with-tests', '--task-id', 'msc-test-negative',
        ], { cwd: dir, encoding: 'utf8' });
        assert.notEqual(negative.status, 0);
        assert.match(negative.stderr, /offline checks did not report success/);

        outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-packet-out-'));
        const outFile = path.join(outDir, 'packet.json');
        const written = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'),
            '--base', 'main', '--json', '--out', outFile, '--task-id', 'msc-test-out',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(written.status, 0, written.stderr);
        assert.equal(written.stdout, '');
        assert.match(written.stderr, /wrote .*packet_hash=/);
        assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
        const writtenPacket = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        assert.equal(packetHash(writtenPacket), writtenPacket.packet_hash);
        const overwrite = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'),
            '--base', 'main', '--json', '--out', outFile, '--task-id', 'msc-test-out-2',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(overwrite.status, 2);
        assert.match(overwrite.stderr, /refusing to overwrite/);

        fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty\n');
        const dirty = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--base', 'main',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(dirty.status, 2);
        assert.match(dirty.stderr, /clean worktree/);

        fs.mkdirSync(path.join(dir, '.local'));
        fs.writeFileSync(path.join(dir, '.local', 'private.json'), '{}\n');
        git('add', '.local/private.json');
        const privatePacket = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--task-id', 'msc-test-private',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(privatePacket.status, 2);
        assert.match(privatePacket.stderr, /private or runtime path/);
        assert.doesNotMatch(privatePacket.stderr, /\.local/);

        git('rm', '--cached', '.local/private.json');
        fs.unlinkSync(path.join(dir, '.local', 'private.json'));
        fs.writeFileSync(path.join(dir, '.local', 'foo'), 'x\n');
        git('add', '.local/foo');
        git('commit', '-m', 'private base');
        git('mv', '.local/foo', 'bar');
        const renamePacket = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--task-id', 'msc-test-rename',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(renamePacket.status, 2);
        assert.match(renamePacket.stderr, /private or runtime path/);
        assert.doesNotMatch(renamePacket.stderr, /\.local/);

        fs.writeFileSync(path.join(dir, '.local', 'brief.md'), 'brief\n');
        const briefPacket = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--brief', '.local/brief.md', '--task-id', 'msc-test-brief',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(briefPacket.status, 2);
        assert.doesNotMatch(briefPacket.stderr, /\.local/);

        fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
        fs.symlinkSync('../.local/brief.md', path.join(dir, 'docs', 'brief.md'));
        const symlinkBrief = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--brief', 'docs/brief.md', '--task-id', 'msc-test-brief-link',
        ], { cwd: dir, encoding: 'utf8' });
        assert.equal(symlinkBrief.status, 2);
        assert.doesNotMatch(symlinkBrief.stderr, /\.local/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('review packet rejects sensitive content before writing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-secret-'));
    try {
        fs.mkdirSync(path.join(dir, 'scripts'));
        fs.copyFileSync(REVIEW, path.join(dir, 'scripts', 'review-packet.mjs'));
        fs.copyFileSync(REVIEW_LIB, path.join(dir, 'scripts', 'review-packet-lib.mjs'));
        fs.copyFileSync(
            WORKFLOW_RULES, path.join(dir, 'scripts', 'workflow-rules.mjs'),
        );
        fs.copyFileSync(SCAN, path.join(dir, 'scripts', 'review-content-scan.mjs'));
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
        fs.writeFileSync(path.join(dir, 'secret.txt'), `AKIA${'A'.repeat(16)}\n`);
        const runPacket = () => spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--task-id', 'msc-test-secret',
        ], { cwd: dir, encoding: 'utf8' });
        const packet = runPacket();
        assert.equal(packet.status, 2);
        assert.match(packet.stderr, /sensitive content/);
        assert.doesNotMatch(packet.stderr, /AKIA/);

        fs.rmSync(path.join(dir, 'secret.txt'));
        const binaryFile = path.join(dir, 'binary.dat');
        fs.writeFileSync(binaryFile, Buffer.concat([
            Buffer.from([0, 1, 2]),
            Buffer.from(`AKIA${'A'.repeat(16)}\n`),
        ]));
        const binaryPacket = runPacket();
        assert.equal(binaryPacket.status, 2);
        assert.match(binaryPacket.stderr, /sensitive content/);
        fs.rmSync(binaryFile);

        const utf16File = path.join(dir, 'utf16.dat');
        fs.writeFileSync(
            utf16File,
            Buffer.from(`AKIA${'A'.repeat(16)}\n`, 'utf16le'),
        );
        const utf16Packet = runPacket();
        assert.equal(utf16Packet.status, 2);
        assert.match(utf16Packet.stderr, /sensitive content/);
        fs.rmSync(utf16File);

        const largeFile = path.join(dir, 'large.txt');
        fs.writeFileSync(
            largeFile,
            `${'x'.repeat(2 * 1024 * 1024)}\nAKIA${'A'.repeat(16)}\n`,
        );
        const largePacket = runPacket();
        assert.equal(largePacket.status, 2);
        assert.match(largePacket.stderr, /sensitive content/);
        fs.rmSync(largeFile);

        const patFile = path.join(dir, 'pat.txt');
        fs.writeFileSync(patFile, `${['github', 'pat', ''].join('_')}${'A'.repeat(30)}\n`);
        const patPacket = runPacket();
        assert.equal(patPacket.status, 2);
        assert.match(patPacket.stderr, /sensitive content/);
        fs.rmSync(patFile);

        const hexFile = path.join(dir, 'hex.txt');
        fs.writeFileSync(hexFile, `${'A'.repeat(48)}\n`);
        const hexPacket = runPacket();
        assert.equal(hexPacket.status, 2);
        assert.match(hexPacket.stderr, /sensitive content/);
        fs.rmSync(hexFile);

        const cases = [
            ['client_secret', `${['client', 'secret'].join('_')}=${'a'.repeat(32)}`],
            ['access_token', `access_token: ${'A'.repeat(32)}`],
            ['sessionToken', `sessionToken=${'b'.repeat(32)}`],
            ['api.key', `api.key = '${'c'.repeat(32)}'`],
            ['API KEY', `API KEY: ${'D'.repeat(32)}`],
            ['hex64', `${'a'.repeat(64)}`],
            ['base64', `token=${Buffer.from('abcdefghijklmnopqrstuvwxyz0123456789').toString('base64')}`],
        ];
        for (const [name, content] of cases) {
            const caseFile = path.join(dir, `${name.replace(/[^a-z0-9]/gi, '_')}.txt`);
            fs.writeFileSync(caseFile, `${content}\n`);
            const result = runPacket();
            assert.equal(result.status, 2, `${name} should be rejected`);
            assert.match(result.stderr, /sensitive content/);
            fs.rmSync(caseFile);
        }

        fs.writeFileSync(
            path.join(dir, 'scripts', 'verify.mjs'),
            `console.error("AKIA${'A'.repeat(16)}");\nprocess.exit(1);\n`,
        );
        const failedTest = spawnSync(process.execPath, [
            path.join(dir, 'scripts', 'review-packet.mjs'), '--json',
            '--with-tests', '--task-id', 'msc-test-failed-secret',
        ], { cwd: dir, encoding: 'utf8' });
        assert.notEqual(failedTest.status, 0);
        assert.match(failedTest.stderr, /output withheld|sensitive/);
        assert.doesNotMatch(failedTest.stderr, /AKIA/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('release artifacts reject a tag that does not match package.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-release-'));
    try {
        const result = spawnSync(process.execPath, [
            RELEASE, '--tag', 'v0.0.0', '--out', path.join(dir, 'dist'),
        ], { encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /does not match tag/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('backup script archives state without runs and refuses overwrite', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-backup-'));
    try {
        const state = path.join(dir, 'state');
        fs.mkdirSync(path.join(state, 'runs'), { recursive: true });
        fs.writeFileSync(path.join(state, 'state.json'), '{}');
        fs.writeFileSync(path.join(state, 'state.key'), 'k');
        fs.writeFileSync(path.join(state, 'runs', 'work.txt'), 'x');
        const out = path.join(dir, 'backup.tgz');
        const first = spawnSync(process.execPath, [
            BACKUP, '--state-dir', state, '--out', out,
        ], { encoding: 'utf8' });
        assert.equal(first.status, 0);
        assert.equal(fs.statSync(out).mode & 0o777, 0o600);
        const list = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' }).stdout;
        assert.match(list, /state\.json/);
        assert.match(list, /state\.key/);
        assert.doesNotMatch(list, /runs/);
        const second = spawnSync(process.execPath, [
            BACKUP, '--state-dir', state, '--out', out,
        ], { encoding: 'utf8' });
        assert.equal(second.status, 2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
