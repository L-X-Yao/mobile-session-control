#!/usr/bin/env node
// Produce a pinned review packet for an independent session. No network and no
// approval decision; the user still authorizes gated actions.
//
// Text output is the original human-readable form. --json emits the
// review-packet/2 object with a canonical packet_hash; --out also writes it to
// an owner-only file and refuses to overwrite an existing packet.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockedStagedFile, isSensitive } from './workflow-rules.mjs';
import { scanBuffer, scanText } from './review-content-scan.mjs';
import { packetHash, sha256 } from './review-packet-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function fail(message, code = 2) {
    process.stderr.write(`FAIL review packet: ${message}\n`);
    process.exit(code);
}

function argValue(name) {
    const index = args.indexOf(name);
    if (index < 0) return null;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) fail(`${name} requires a value`);
    return value;
}

const withTests = args.includes('--with-tests');
const jsonMode = args.includes('--json');
const outPath = argValue('--out');
const taskIdArg = argValue('--task-id');
const briefArg = argValue('--brief');
const reviewKind = argValue('--review-kind') ?? 'code';
const modelArg = argValue('--model');
const baseRef = argValue('--base');
if (outPath && !jsonMode) fail('--out requires --json');
if (!['code', 'evidence'].includes(reviewKind)) {
    fail('--review-kind must be code or evidence');
}

function git(gitArgs, input = undefined) {
    return spawnSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8', input });
}

function output(result, label) {
    if (result.status !== 0) {
        process.stderr.write(`FAIL review packet: ${label}\n${result.stderr || ''}`);
        process.exit(result.status || 1);
    }
    return result.stdout.trim();
}

const head = output(git(['rev-parse', '--short', 'HEAD']), 'HEAD');
const headSha = output(git(['rev-parse', '--verify', 'HEAD^{commit}']), 'HEAD commit');
const headTree = output(git(['rev-parse', 'HEAD^{tree}']), 'HEAD tree');
const branch = output(git(['rev-parse', '--abbrev-ref', 'HEAD']), 'branch');
const statusResult = git(['status', '--porcelain=v1']);
if (statusResult.status !== 0) {
    process.stderr.write('FAIL review packet: git status\n');
    process.exit(statusResult.status || 1);
}
// Do not strip the leading space: it is part of the porcelain status column.
const status = statusResult.stdout.replace(/\n+$/, '');
let files = [];
let worktreeHash = 'clean';
let worktreeState = 'clean';
let base = null;
let mergeBase = null;
let baseTree = null;
let diffSha = null;
let diffOutput = '';
if (baseRef) {
    // A committed branch review must start from a clean worktree, otherwise the
    // packet would mix committed and uncommitted changes.
    if (status.length > 0) {
        fail('--base requires a clean worktree');
    }
    base = output(git(['rev-parse', '--verify', `${baseRef}^{commit}`]), 'base');
    mergeBase = output(git(['merge-base', base, headSha]), 'merge-base');
    baseTree = output(git(['rev-parse', `${mergeBase}^{tree}`]), 'merge-base tree');
    // --binary includes payloads for tracked binary files, which plain diff
    // reduces to "Binary files differ"; --full-index pins both blob ids.
    const diff = spawnSync(
        'git', ['diff', '--binary', '--full-index', mergeBase, headSha],
        { cwd: ROOT, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
    );
    if (diff.status !== 0) {
        process.stderr.write('FAIL review packet: git diff base\n');
        process.exit(diff.status || 1);
    }
    diffOutput = diff.stdout;
    diffSha = sha256(diffOutput);
    const names = git(['diff', '--name-only', '--no-renames', '-z', mergeBase, headSha]);
    if (names.status !== 0) {
        process.stderr.write('FAIL review packet: git diff names\n');
        process.exit(names.status || 1);
    }
    files = names.stdout.split('\0').filter(Boolean).sort();
    worktreeState = 'clean';
    worktreeHash = 'refs-frozen';
} else {
    const trackedNames = git(['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
    if (trackedNames.status !== 0) {
        process.stderr.write('FAIL review packet: git diff names\n');
        process.exit(trackedNames.status || 1);
    }
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.status !== 0) {
        process.stderr.write('FAIL review packet: git ls-files\n');
        process.exit(untracked.status || 1);
    }
    const untrackedFiles = untracked.stdout.split('\0').filter(Boolean).sort();
    files = [...new Set([
        ...trackedNames.stdout.split('\0').filter(Boolean),
        ...untrackedFiles,
    ])].sort();
    // --binary includes payloads for tracked binary files, which plain diff
    // reduces to "Binary files differ"; --full-index pins both blob ids.
    const diff = spawnSync(
        'git', ['diff', '--binary', '--full-index', 'HEAD'],
        { cwd: ROOT, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
    );
    if (diff.status !== 0) {
        process.stderr.write('FAIL review packet: git diff\n');
        process.exit(diff.status || 1);
    }
    diffOutput = diff.stdout;
    diffSha = sha256(diffOutput);
    if (files.length > 0) {
        const hash = crypto.createHash('sha256');
        hash.update(diffOutput);
        // `git diff HEAD` omits untracked files; include their paths and contents
        // so a review cannot pin a packet that silently misses new files.
        for (const file of untrackedFiles) {
            const full = path.join(ROOT, file);
            let stat;
            try {
                stat = fs.lstatSync(full);
            } catch {
                fail(`untracked file vanished: ${file}`, 1);
            }
            hash.update(`${file}\0${stat.mode}\0`);
            if (stat.isSymbolicLink()) {
                hash.update('symlink\0');
                try {
                    hash.update(fs.readlinkSync(full));
                } catch {
                    fail(`cannot read symlink: ${file}`, 1);
                }
            } else if (stat.isFile()) {
                try {
                    hash.update(fs.readFileSync(full));
                } catch {
                    fail(`cannot read untracked file: ${file}`, 1);
                }
            } else {
                fail(`unsupported untracked type: ${file}`, 1);
            }
        }
        worktreeHash = hash.digest('hex').slice(0, 16);
        worktreeState = 'provisional';
    } else {
        worktreeState = 'clean';
        worktreeHash = 'clean';
    }
}
const blocked = files.filter((file) => blockedStagedFile(file));
if (blocked.length > 0) {
    fail('private or runtime path in review packet');
}
const sensitive = files.filter(isSensitive);

let brief = null;
if (briefArg) {
    const full = path.resolve(ROOT, briefArg);
    const relative = path.relative(ROOT, full);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        fail('brief must be inside the repository');
    }
    if (blockedStagedFile(relative)) {
        fail('brief points at a private or runtime path');
    }
    let real;
    try {
        real = fs.realpathSync(full);
    } catch {
        fail('cannot read brief');
    }
    const realRoot = fs.realpathSync(ROOT);
    const realRelative = path.relative(realRoot, real);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        fail('brief must resolve inside the repository');
    }
    if (blockedStagedFile(realRelative)) {
        fail('brief points at a private or runtime path');
    }
    let content;
    try {
        content = fs.readFileSync(real);
    } catch {
        fail('cannot read brief');
    }
    brief = {
        path: relative,
        sha256: sha256(content),
    };
}

function gitVersion() {
    const result = spawnSync('git', ['--version'], { cwd: ROOT, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
}

let packageLockSha = null;
try {
    packageLockSha = sha256(fs.readFileSync(path.join(ROOT, 'package-lock.json')));
} catch {
    // No lockfile is a valid repository state.
}
const envLock = {
    python: null,
    node: process.version,
    package_lock_sha: packageLockSha,
    toolchain: {
        git: gitVersion(),
        platform: process.platform,
        arch: process.arch,
    },
    model_version: modelArg ?? null,
};

let testEvidence = {
    command: null,
    exit_code: null,
    passed: null,
    failed: null,
    skipped: null,
    ran_by: null,
    evidence_level: 'NO_DATA',
    log_sha256: null,
    log_path: null,
};
let testStdout = '';
let testStderr = '';
if (withTests) {
    const verify = spawnSync(
        process.execPath,
        [path.join(ROOT, 'scripts/verify.mjs')],
        {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 600000,
            maxBuffer: 50 * 1024 * 1024,
        },
    );
    if (verify.error) fail(`tests failed to start: ${verify.error.message}`, 1);
    testStdout = verify.stdout || '';
    testStderr = verify.stderr || '';
    if (verify.status !== 0) {
        if (scanText(`${testStdout}${testStderr}`).length > 0) {
            fail('tests failed; output withheld (sensitive content)', verify.status || 1);
        }
        if (jsonMode) {
            if (testStdout) process.stderr.write(testStdout);
            if (testStderr) process.stderr.write(testStderr);
        } else {
            if (testStdout) process.stdout.write(testStdout);
            if (testStderr) process.stderr.write(testStderr);
        }
        fail('tests failed', verify.status || 1);
    }
    const testLog = `${testStdout}${testStderr}`;
    const pass = testLog.match(/^OK cli tests \((\d+)\)$/m);
    if (!pass) fail('cannot parse the CLI test count', 1);
    if (!/^OK all offline checks$/m.test(testLog)) {
        fail('offline checks did not report success', 1);
    }
    testEvidence = {
        command: 'node scripts/verify.mjs',
        exit_code: verify.status,
        passed: Number(pass[1]),
        failed: 0,
        skipped: null,
        ran_by: 'implementer',
        evidence_level: 'offline',
        log_sha256: sha256(`${testStdout}${testStderr}`),
    };
}

const testLog = `${testStdout}${testStderr}`;
const scanHits = new Set();
for (const name of scanText(diffOutput)) scanHits.add(`diff:${name}`);
for (const name of scanText(testLog)) scanHits.add(`test-log:${name}`);
for (const file of files) {
    let buffer;
    try {
        buffer = fs.readFileSync(path.join(ROOT, file));
    } catch {
        continue;
    }
    for (const name of scanBuffer(buffer)) scanHits.add(`${file}:${name}`);
}
if (scanHits.size > 0) {
    fail(`sensitive content detected (${[...scanHits].join(', ')})`);
}
if (jsonMode && outPath && withTests) {
    const logPath = path.resolve(`${outPath}.test.log`);
    try {
        fs.writeFileSync(logPath, testLog, {
            flag: 'wx',
            mode: 0o600,
        });
        fs.chmodSync(logPath, 0o600);
    } catch (error) {
        fail(`cannot write test log: ${error.code || 'write error'}`);
    }
    const relative = path.relative(ROOT, logPath);
    testEvidence.log_path = relative.startsWith('..') || path.isAbsolute(relative)
        ? logPath
        : relative;
}

function slug(value) {
    return value
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
}

const taskId = taskIdArg
    ?? `msc-${new Date().toISOString().slice(0, 10)}-${slug(branch === 'HEAD' ? `detached-${head}` : branch) || head}`;

const createdAt = new Date().toISOString();
const packet = {
    schema: 'review-packet/2',
    project: 'msc',
    task_id: taskId,
    review_kind: reviewKind,
    base_ref: baseRef,
    merge_base: mergeBase,
    base_tree: baseTree,
    head_sha: headSha,
    head_tree: headTree,
    branch,
    freeze_mode: 'branch',
    worktree: worktreeState,
    worktree_hash: worktreeHash,
    diff_sha256: diffSha,
    changed_files: files,
    sensitive_paths: sensitive,
    brief,
    test: testEvidence,
    env_lock: envLock,
    gate: withTests ? {
        name: 'offline-tests',
        sha: testEvidence.log_sha256,
        epoch: createdAt,
        steps: [{
            name: testEvidence.command,
            exit_code: testEvidence.exit_code,
            log_sha256: testEvidence.log_sha256,
        }],
        result: 'PASS',
        expires_at: null,
        acceptance: [],
    } : null,
    evidence: null,
    blind: false,
    created_at: createdAt,
    tool_version: 'msc-review-packet/1',
};
packet.packet_hash = packetHash(packet);

function writeExclusive(file, text) {
    const full = path.resolve(file);
    let existing = null;
    try {
        existing = fs.lstatSync(full);
    } catch (error) {
        if (error.code !== 'ENOENT') fail(`cannot inspect ${full}: ${error.message}`);
    }
    if (existing) fail(`refusing to overwrite existing packet: ${full}`);
    let dirStat;
    try {
        dirStat = fs.statSync(path.dirname(full));
    } catch (error) {
        fail(`cannot inspect output directory: ${error.message}`);
    }
    if (!dirStat.isDirectory()) fail(`output parent is not a directory: ${path.dirname(full)}`);
    const temp = path.join(
        path.dirname(full),
        `.${path.basename(full)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    try {
        fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
        // linkSync is an atomic no-overwrite publish on the same filesystem.
        fs.linkSync(temp, full);
        fs.unlinkSync(temp);
        fs.chmodSync(full, 0o600);
    } catch (error) {
        try {
            fs.unlinkSync(temp);
        } catch {
            // The temp file may not exist.
        }
        fail(`cannot write ${full}: ${error.message}`);
    }
}

if (jsonMode) {
    if (withTests) {
        if (testStdout) process.stderr.write(testStdout);
        if (testStderr) process.stderr.write(testStderr);
    }
    const text = `${JSON.stringify(packet, null, 2)}\n`;
    if (outPath) {
        writeExclusive(outPath, text);
        process.stderr.write(`wrote ${path.resolve(outPath)} packet_hash=${packet.packet_hash.slice(0, 16)}\n`);
    } else {
        process.stdout.write(text);
    }
} else {
    process.stdout.write('review packet\n');
    process.stdout.write(`head: ${head}\n`);
    process.stdout.write(`branch: ${branch}\n`);
    if (baseRef) {
        process.stdout.write(`base: ${baseRef} (${base.slice(0, 7)})\n`);
        process.stdout.write(`merge-base: ${mergeBase.slice(0, 7)}\n`);
        process.stdout.write(`diff-sha256: ${diffSha}\n`);
    }
    process.stdout.write(`worktree: ${worktreeState === 'provisional' ? 'dirty' : worktreeState}\n`);
    process.stdout.write(`worktree-hash: ${worktreeHash === 'refs-frozen' ? 'clean' : worktreeHash}\n`);
    process.stdout.write(`changed files (${files.length}):\n`);
    for (const file of files) process.stdout.write(`  ${file}\n`);
    process.stdout.write(`sensitive paths (${sensitive.length}):\n`);
    for (const file of sensitive) process.stdout.write(`  ${file}\n`);
    process.stdout.write(`review required: ${sensitive.length > 0 ? 'yes' : 'no (path rule)'}\n`);
    if (withTests) {
        process.stdout.write('tests:\n');
        if (testStdout) process.stdout.write(testStdout);
        if (testStderr) process.stderr.write(testStderr);
    } else {
        process.stdout.write('tests: not run (use --with-tests)\n');
    }
}
