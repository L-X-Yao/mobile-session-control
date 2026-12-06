#!/usr/bin/env node
// Append or query the private review ledger. The ledger is local machine
// state, owner-only, append-only, and never committed.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { canonical, loadJson, packetHash, sha256 } from './review-packet-lib.mjs';
import { blockedStagedFile, isSensitive } from './workflow-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_VERDICTS = new Set(['PASS', 'WARN', 'FAIL', 'NO_GO', 'NO_DATA', 'STALE']);
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 60000;

function fail(message, code = 2) {
    process.stderr.write(`FAIL review ledger: ${message}\n`);
    process.exit(code);
}

function git(gitArgs) {
    return spawnSync('git', gitArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
    });
}

function gitText(gitArgs, label) {
    const result = git(gitArgs);
    if (result.status !== 0) fail(`${label} could not be resolved`);
    return result.stdout.trim();
}

function isFullSha(value) {
    return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function isFullHash(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function safeText(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
        fail(`${label} must be a non-empty string`);
    }
    if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(value)) {
        fail(`${label} contains control characters`);
    }
}

function requireObject(sha, type, label) {
    if (!isFullSha(sha)) fail(`${label} is not a full 40-hex SHA`);
    const object = git(['cat-file', '-e', `${sha}^{${type}}`]);
    if (object.status !== 0) fail(`${label} not found in this repository: ${sha}`);
}

function isAncestor(ancestor, descendant) {
    return git(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

function changedFilesFromGit(packet) {
    if (packet.merge_base !== null) {
        const names = git([
            'diff', '--name-only', '--no-renames', '-z',
            packet.merge_base, packet.head_sha,
        ]);
        if (names.status !== 0) fail('packet changed files could not be recomputed');
        return names.stdout.split('\0').filter(Boolean).sort();
    }
    const tracked = git(['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
    if (tracked.status !== 0) fail('packet changed files could not be recomputed');
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.status !== 0) fail('packet untracked files could not be recomputed');
    return [...new Set([
        ...tracked.stdout.split('\0').filter(Boolean),
        ...untracked.stdout.split('\0').filter(Boolean),
    ])].sort();
}

function defaultLedgerFile() {
    const absolute = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (absolute.status === 0 && absolute.stdout.trim()) {
        return path.join(absolute.stdout.trim(), 'review-ledger.jsonl');
    }
    const relative = git(['rev-parse', '--git-common-dir']);
    if (relative.status !== 0 || !relative.stdout.trim()) {
        fail('not a git work tree');
    }
    return path.resolve(ROOT, relative.stdout.trim(), 'review-ledger.jsonl');
}

function readRows(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        fail(`cannot read ledger: ${error.message}`);
    }
    return text.split('\n').filter(Boolean).map((line, index) => {
        try {
            return JSON.parse(line);
        } catch {
            fail(`invalid ledger line ${index + 1}`);
        }
    });
}

function checkLedgerFile(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        fail(`cannot inspect ledger: ${error.message}`);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        fail('ledger must be a regular file, not a symlink');
    }
    if (stat.uid !== process.getuid()) {
        fail('ledger is not owned by this user');
    }
    if ((stat.mode & 0o077) !== 0) {
        fail('ledger permissions must be 0600');
    }
    return true;
}

let heldLock = null;
process.on('exit', () => {
    if (!heldLock) return;
    try {
        fs.unlinkSync(heldLock);
    } catch {
        // The lock may already be gone.
    }
});

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function withLedgerLock(file, callback) {
    const lock = `${file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd;
    while (fd === undefined) {
        try {
            fd = fs.openSync(lock, 'wx', 0o600);
            heldLock = lock;
        } catch (error) {
            if (error.code !== 'EEXIST') fail(`cannot lock ledger: ${error.message}`);
            try {
                const stat = fs.lstatSync(lock);
                if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
                    fs.unlinkSync(lock);
                    continue;
                }
            } catch {
                // The lock disappeared; retry immediately.
            }
            if (Date.now() > deadline) fail(`ledger lock timeout: ${lock}`);
            Atomics.wait(sleeper, 0, 0, 20);
        }
    }
    try {
        return callback();
    } finally {
        try {
            fs.closeSync(fd);
        } catch {
            // The descriptor may already be closed.
        }
        try {
            fs.unlinkSync(lock);
        } catch {
            // The lock may already be gone.
        }
        heldLock = null;
    }
}

function appendEntry(file, entry) {
    checkLedgerFile(file);
    withLedgerLock(file, () => {
        checkLedgerFile(file);
        if (fs.existsSync(file)) {
            const duplicate = readRows(file).some((row) => (
                row.packet_hash === entry.packet_hash
                && row.model === entry.model
                && row.session === entry.session
                && row.verdict === entry.verdict
                && row.verdict_hash === entry.verdict_hash
            ));
            if (duplicate) {
                process.stdout.write('already recorded\n');
                return;
            }
        }
        let line = `${canonical(entry)}\n`;
        if (fs.existsSync(file) && fs.statSync(file).size > 0) {
            const readFd = fs.openSync(file, 'r');
            const last = Buffer.alloc(1);
            try {
                const size = fs.fstatSync(readFd).size;
                fs.readSync(readFd, last, 0, 1, size - 1);
            } finally {
                fs.closeSync(readFd);
            }
            if (last[0] !== 0x0a) line = `\n${line}`;
        }
        const buffer = Buffer.from(line, 'utf8');
        let fd;
        try {
            fd = fs.openSync(
                file,
                fs.constants.O_APPEND | fs.constants.O_CREAT
                    | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
                0o600,
            );
            fs.fchmodSync(fd, 0o600);
            const written = fs.writeSync(fd, buffer);
            if (written !== buffer.length) fail('short ledger write');
            fs.fsyncSync(fd);
        } catch (error) {
            fail(`cannot append ledger: ${error.message}`);
        } finally {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // Closing after a failed write must not mask the original error.
                }
            }
        }
        process.stdout.write(
            `appended ${entry.project} ${entry.verdict} `
            + `diff=${entry.diff_sha256.slice(0, 16)} model=${entry.model}\n`,
        );
    });
}

function checkTestLog(packet) {
    const test = packet.test;
    if (!test || typeof test.log_path !== 'string' || !test.log_path) {
        fail('test log path is missing');
    }
    const full = path.isAbsolute(test.log_path)
        ? test.log_path
        : path.resolve(ROOT, test.log_path);
    let stat;
    try {
        stat = fs.lstatSync(full);
    } catch {
        fail('test log is missing');
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        fail('test log must be a regular file');
    }
    if (stat.uid !== process.getuid()) fail('test log is not owned by this user');
    if ((stat.mode & 0o077) !== 0) fail('test log permissions must be 0600');
    let content;
    try {
        content = fs.readFileSync(full);
    } catch {
        fail('test log cannot be read');
    }
    const hash = sha256(content);
    if (hash !== test.log_sha256) fail('test log hash does not match');
    if (hash !== packet.gate.sha) fail('test log does not match the gate sha');
    const text = content.toString('utf8');
    const pass = text.match(/^OK cli tests \((\d+)\)$/m);
    if (!pass) fail('test log is missing the CLI test count');
    if (Number(pass[1]) !== test.passed) fail('test log count does not match');
    if (!/^OK all offline checks$/m.test(text)) {
        fail('test log is missing the offline success marker');
    }
}

function validateGate(packet) {
    const gate = packet.gate;
    if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
        fail('PASS requires a gate record');
    }
    if (gate.result !== 'PASS') fail('PASS requires a green gate');
    if (!isFullHash(gate.sha)) fail('gate sha is not a full sha256');
    if (!Array.isArray(gate.steps) || gate.steps.length === 0) {
        fail('gate steps must be non-empty');
    }
    let bound = false;
    for (let index = 0; index < gate.steps.length; index += 1) {
        const step = gate.steps[index];
        if (!step || typeof step !== 'object' || Array.isArray(step)) {
            fail(`gate step ${index} must be an object`);
        }
        if (typeof step.name !== 'string' || !step.name) {
            fail(`gate step ${index} name must be a non-empty string`);
        }
        if (step.exit_code !== 0) fail(`gate step ${index} did not pass`);
        if (!isFullHash(step.log_sha256)) fail(`gate step ${index} log hash is invalid`);
        if (step.log_sha256 === gate.sha) bound = true;
    }
    if (!bound) fail('gate sha does not bind a step log');
    if (gate.expires_at !== null) {
        const expiry = Date.parse(gate.expires_at);
        if (!Number.isFinite(expiry) || expiry <= Date.now()) fail('gate is expired');
    }
    const test = packet.test;
    if (!test || test.exit_code !== 0) fail('PASS requires green test evidence');
    if (!Number.isInteger(test.passed) || test.passed < 0) {
        fail('test passed count is invalid');
    }
    if (!isFullHash(test.log_sha256)) fail('test log hash is invalid');
    if (test.log_sha256 !== gate.sha) fail('gate sha does not match the test log');
    checkTestLog(packet);
}

function validateCore(packet, verdict, storedHash) {
    if (packet.schema !== 'review-packet/2') {
        fail(`unsupported packet schema: ${String(packet.schema)}`);
    }
    if (packet.project !== 'msc') fail('packet project must be msc');
    safeText(packet.project, 'packet.project');
    safeText(packet.task_id, 'packet.task_id');
    if (!isFullHash(storedHash) || packetHash(packet) !== storedHash) {
        fail('packet_hash does not match packet content');
    }
    if (!isFullHash(packet.diff_sha256)) fail('packet diff_sha256 is not a full sha256');
    if (!['code', 'evidence'].includes(packet.review_kind)) {
        fail(`unsupported packet review_kind: ${String(packet.review_kind)}`);
    }
    if (verdict.schema !== 'review-verdict/2') {
        fail(`unsupported verdict schema: ${String(verdict.schema)}`);
    }
    const required = [
        'task_id', 'packet_hash', 'diff_sha256', 'model', 'session',
        'review_kind', 'verdict', 'findings',
    ];
    const missing = required.filter((key) => !(key in verdict));
    if (missing.length > 0) fail(`verdict missing fields: ${missing.join(', ')}`);
    safeText(verdict.task_id, 'verdict.task_id');
    safeText(verdict.model, 'verdict.model');
    safeText(verdict.session, 'verdict.session');
    if (verdict.signed_at !== undefined && verdict.signed_at !== null) {
        safeText(verdict.signed_at, 'verdict.signed_at');
    }
    if (verdict.packet_hash !== storedHash) fail('verdict packet_hash does not match packet');
    if (verdict.task_id !== packet.task_id) fail('verdict task_id does not match packet');
    if (!isFullHash(verdict.diff_sha256)) fail('verdict diff_sha256 is not a full sha256');
    if (verdict.diff_sha256 !== packet.diff_sha256) fail('verdict diff_sha256 does not match packet');
    if (verdict.review_kind !== packet.review_kind) fail('verdict review_kind does not match packet');
    if (!ALLOWED_VERDICTS.has(verdict.verdict)) {
        fail(`verdict '${verdict.verdict}' is not allowed`);
    }
    if (!Array.isArray(verdict.findings)) fail('verdict findings must be an array');
    if (verdict.verdict === 'PASS' && packet.worktree === 'provisional') {
        fail('PASS is not allowed for a provisional packet');
    }
    for (let index = 0; index < verdict.findings.length; index += 1) {
        const finding = verdict.findings[index];
        if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
            fail(`finding[${index}] must be an object`);
        }
        for (const key of ['id', 'severity', 'file', 'evidence']) {
            if (!finding[key]) fail(`finding[${index}] missing ${key}`);
        }
        safeText(finding.id, `finding[${index}].id`);
        safeText(finding.file, `finding[${index}].file`);
        if (!['high', 'medium', 'low'].includes(finding.severity)) {
            fail(`finding[${index}] bad severity: ${finding.severity}`);
        }
        if (!finding.status) fail(`finding[${index}] missing status`);
        if (!['open', 'fixed', 'declined'].includes(finding.status)) {
            fail(`finding[${index}] bad status: ${finding.status}`);
        }
        if (finding.status === 'fixed') {
            if (!finding.fail_first_commit) {
                fail(`finding[${index}] fixed without fail_first_commit`);
            }
            if (!isFullSha(finding.fail_first_commit)) {
                fail(`finding[${index}] fail_first_commit is not a full 40-hex SHA`);
            }
        }
    }
    if (verdict.verdict === 'PASS') {
        const blocking = verdict.findings.filter((finding) => (
            finding.status === 'open'
            && (finding.severity === 'high' || finding.severity === 'medium')
        ));
        if (blocking.length > 0) {
            fail(`PASS with ${blocking.length} open high/medium finding(s)`);
        }
    }
}

function validate(packet, verdict, storedHash) {
    if (packet.schema !== 'review-packet/2') {
        fail(`unsupported packet schema: ${String(packet.schema)}`);
    }
    if (packet.project !== 'msc') fail('packet project must be msc');
    safeText(packet.project, 'packet.project');
    safeText(packet.task_id, 'packet.task_id');
    if (!isFullHash(storedHash) || packetHash(packet) !== storedHash) {
        fail('packet_hash does not match packet content');
    }
    if (!isFullHash(packet.diff_sha256)) fail('packet diff_sha256 is not a full sha256');
    requireObject(packet.head_sha, 'commit', 'packet head_sha');
    requireObject(packet.head_tree, 'tree', 'packet head_tree');
    if (gitText(['rev-parse', `${packet.head_sha}^{tree}`], 'packet head tree')
        !== packet.head_tree) {
        fail('packet head_tree does not match head_sha');
    }
    if (packet.merge_base !== null) {
        requireObject(packet.merge_base, 'commit', 'packet merge_base');
        if (!isAncestor(packet.merge_base, packet.head_sha)) {
            fail('packet merge_base is not an ancestor of head_sha');
        }
        if (gitText(['rev-parse', `${packet.merge_base}^{tree}`], 'packet base tree')
            !== packet.base_tree) {
            fail('packet base_tree does not match merge_base');
        }
        const diff = git(['diff', '--binary', '--full-index', packet.merge_base, packet.head_sha]);
        if (diff.status !== 0) fail('packet diff could not be recomputed');
        if (sha256(diff.stdout) !== packet.diff_sha256) {
            fail('packet diff_sha256 does not match the git diff');
        }
    } else {
        const diff = git(['diff', '--binary', '--full-index', 'HEAD']);
        if (diff.status !== 0) fail('packet worktree diff could not be recomputed');
        if (sha256(diff.stdout) !== packet.diff_sha256) {
            fail('packet diff_sha256 does not match the worktree diff');
        }
    }
    if (packet.base_tree !== null) {
        requireObject(packet.base_tree, 'tree', 'packet base_tree');
    }
    if (!['code', 'evidence'].includes(packet.review_kind)) {
        fail(`unsupported packet review_kind: ${String(packet.review_kind)}`);
    }
    const expectedFiles = changedFilesFromGit(packet);
    if (!Array.isArray(packet.changed_files)) fail('packet changed_files must be an array');
    const actualFiles = [...packet.changed_files].sort();
    if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
        fail('packet changed_files does not match git');
    }
    if (!Array.isArray(packet.sensitive_paths)) fail('packet sensitive_paths must be an array');
    const expectedSensitive = expectedFiles.filter(isSensitive).sort();
    const actualSensitive = [...packet.sensitive_paths].sort();
    if (JSON.stringify(actualSensitive) !== JSON.stringify(expectedSensitive)) {
        fail('packet sensitive_paths does not match the path rule');
    }
    if (expectedFiles.some((file) => blockedStagedFile(file))) {
        fail('packet contains a private or runtime path');
    }

    if (verdict.schema !== 'review-verdict/2') {
        fail(`unsupported verdict schema: ${String(verdict.schema)}`);
    }
    const required = [
        'task_id', 'packet_hash', 'diff_sha256', 'model', 'session',
        'review_kind', 'verdict', 'findings',
    ];
    const missing = required.filter((key) => !(key in verdict));
    if (missing.length > 0) fail(`verdict missing fields: ${missing.join(', ')}`);
    safeText(verdict.task_id, 'verdict.task_id');
    safeText(verdict.model, 'verdict.model');
    safeText(verdict.session, 'verdict.session');
    if (verdict.signed_at !== undefined && verdict.signed_at !== null) {
        safeText(verdict.signed_at, 'verdict.signed_at');
    }
    if (verdict.packet_hash !== storedHash) fail('verdict packet_hash does not match packet');
    if (verdict.task_id !== packet.task_id) fail('verdict task_id does not match packet');
    if (!isFullHash(verdict.diff_sha256)) fail('verdict diff_sha256 is not a full sha256');
    if (verdict.diff_sha256 !== packet.diff_sha256) fail('verdict diff_sha256 does not match packet');
    if (verdict.review_kind !== packet.review_kind) fail('verdict review_kind does not match packet');
    if (!ALLOWED_VERDICTS.has(verdict.verdict)) {
        fail(`verdict '${verdict.verdict}' is not allowed`);
    }
    if (!Array.isArray(verdict.findings)) fail('verdict findings must be an array');
    const status = git(['status', '--porcelain']);
    if (status.status !== 0) fail('packet worktree state could not be read');
    const dirty = status.stdout.trim().length > 0;
    if (packet.merge_base === null) {
        if (packet.worktree !== (dirty ? 'provisional' : 'clean')) {
            fail('packet worktree does not match git status');
        }
        if (verdict.verdict === 'PASS') fail('PASS requires a committed base range');
    } else if (packet.worktree !== 'clean') {
        fail('committed packet must be clean');
    }
    if (verdict.verdict === 'PASS' && packet.worktree === 'provisional') {
        fail('PASS is not allowed for a provisional packet');
    }
    if (verdict.verdict === 'PASS' && packet.gate !== null) {
        validateGate(packet);
    }
    for (let index = 0; index < verdict.findings.length; index += 1) {
        const finding = verdict.findings[index];
        if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
            fail(`finding[${index}] must be an object`);
        }
        for (const key of ['id', 'severity', 'file', 'evidence']) {
            if (!finding[key]) fail(`finding[${index}] missing ${key}`);
        }
        safeText(finding.id, `finding[${index}].id`);
        safeText(finding.file, `finding[${index}].file`);
        if (!['high', 'medium', 'low'].includes(finding.severity)) {
            fail(`finding[${index}] bad severity: ${finding.severity}`);
        }
        if (!finding.status) fail(`finding[${index}] missing status`);
        if (!['open', 'fixed', 'declined'].includes(finding.status)) {
            fail(`finding[${index}] bad status: ${finding.status}`);
        }
        if (finding.status === 'fixed') {
            if (!finding.fail_first_commit) {
                fail(`finding[${index}] fixed without fail_first_commit`);
            }
            if (!isFullSha(finding.fail_first_commit)) {
                fail(`finding[${index}] fail_first_commit is not a full 40-hex SHA`);
            }
            if (!finding.fixed) fail(`finding[${index}] fixed without a fix commit`);
            if (!isFullSha(finding.fixed)) {
                fail(`finding[${index}] fixed is not a full 40-hex SHA`);
            }
            requireObject(finding.fixed, 'commit', `finding[${index}] fixed`);
            requireObject(
                finding.fail_first_commit, 'commit', `finding[${index}] fail_first_commit`,
            );
            if (finding.fail_first_commit === finding.fixed) {
                fail(`finding[${index}] fail_first_commit must precede fixed`);
            }
            if (packet.merge_base && finding.fail_first_commit === packet.merge_base) {
                fail(`finding[${index}] fail_first_commit must be after the merge base`);
            }
            if (packet.merge_base && finding.fixed === packet.merge_base) {
                fail(`finding[${index}] fixed must be after the merge base`);
            }
            if (!isAncestor(finding.fail_first_commit, finding.fixed)) {
                fail(`finding[${index}] fail_first_commit is not an ancestor of fixed`);
            }
            if (!isAncestor(finding.fixed, packet.head_sha)) {
                fail(`finding[${index}] fixed is not an ancestor of packet head`);
            }
            if (packet.merge_base && !isAncestor(packet.merge_base, finding.fixed)) {
                fail(`finding[${index}] fixed is outside the candidate range`);
            }
            if (packet.merge_base && !isAncestor(packet.merge_base, finding.fail_first_commit)) {
                fail(`finding[${index}] fail_first_commit is outside the candidate range`);
            }
        }
    }
    if (verdict.verdict === 'PASS') {
        const blocking = verdict.findings.filter((finding) => (
            finding.status === 'open'
            && (finding.severity === 'high' || finding.severity === 'medium')
        ));
        if (blocking.length > 0) {
            fail(`PASS with ${blocking.length} open high/medium finding(s)`);
        }
    }
}

function makeEntry(packet, verdict, storedHash, paths) {
    const env = packet.env_lock || {};
    const toolchainLock = env.toolchain ?? null;
    const findingDetails = verdict.findings.map((finding) => ({
        id: finding.id,
        severity: finding.severity,
        status: finding.status,
        file: finding.file,
        line: finding.line ?? 0,
        evidence: finding.evidence,
        fixed: finding.fixed ?? null,
        fail_first_commit: finding.fail_first_commit ?? null,
    }));
    const countOpen = (severity) => verdict.findings.filter((finding) => (
        finding.status === 'open' && finding.severity === severity
    )).length;
    return {
        project: packet.project,
        task_id: packet.task_id,
        packet_path: paths.packet,
        verdict_path: paths.verdict,
        diff_sha256: packet.diff_sha256,
        base_tree: packet.base_tree ?? null,
        merge_base: packet.merge_base ?? null,
        head_sha: packet.head_sha ?? null,
        head_tree: packet.head_tree ?? null,
        model: verdict.model,
        model_version: verdict.model_version ?? env.model_version ?? null,
        session: verdict.session,
        review_kind: verdict.review_kind,
        verdict: verdict.verdict,
        packet_hash: storedHash,
        verdict_hash: sha256(canonical(verdict)),
        findings: findingDetails.length,
        finding_details: findingDetails,
        open_high: countOpen('high'),
        open_medium: countOpen('medium'),
        open_low: countOpen('low'),
        false_positives: verdict.false_positives ?? 0,
        rework: Boolean(verdict.rework),
        toolchain_lock: toolchainLock,
        toolchain_lock_sha: toolchainLock ? sha256(canonical(toolchainLock)) : null,
        package_lock_sha: env.package_lock_sha ?? null,
        corpus_version: env.corpus_version ?? null,
        brief_sha: packet.brief?.sha256 ?? null,
        gate: packet.gate ?? null,
        gate_sha: packet.gate ? sha256(canonical(packet.gate)) : null,
        gate_result: packet.gate?.result ?? null,
        test_exit_code: packet.test?.exit_code ?? null,
        test_passed: packet.test?.passed ?? null,
        test_log_sha256: packet.test?.log_sha256 ?? null,
        test_log_path: packet.test?.log_path ?? null,
        freeze_mode: packet.freeze_mode ?? null,
        signed_at: verdict.signed_at || new Date().toISOString(),
    };
}

let parsed;
try {
    parsed = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
            packet: { type: 'string' },
            verdict: { type: 'string' },
            file: { type: 'string' },
            'diff-sha': { type: 'string' },
            model: { type: 'string' },
            'task-id': { type: 'string' },
            repo: { type: 'boolean' },
        },
    });
} catch (error) {
    fail(error.message);
}
const command = parsed.positionals[0];
const values = parsed.values;

if (command === 'append') {
    if (!values.packet || !values.verdict) {
        fail('append requires --packet <file> and --verdict <file>');
    }
    let packet;
    let verdict;
    try {
        packet = loadJson(values.packet, 'packet');
        verdict = loadJson(values.verdict, 'verdict');
    } catch (error) {
        fail(error.message);
    }
    const storedHash = packet.packet_hash;
    if (!storedHash) fail('packet has no packet_hash');
    if (packetHash(packet) !== storedHash) fail('packet_hash does not match packet content');
    validate(packet, verdict, storedHash);
    const entry = makeEntry(packet, verdict, storedHash, {
        packet: path.resolve(values.packet),
        verdict: path.resolve(values.verdict),
    });
    const file = values.file ? path.resolve(values.file) : defaultLedgerFile();
    appendEntry(file, entry);
} else if (command === 'verify') {
    if (!values.packet || !values.verdict) {
        fail('verify requires --packet <file> and --verdict <file>');
    }
    let packet;
    let verdict;
    try {
        packet = loadJson(values.packet, 'packet');
        verdict = loadJson(values.verdict, 'verdict');
    } catch (error) {
        fail(error.message);
    }
    const storedHash = packet.packet_hash;
    if (!storedHash) fail('packet has no packet_hash');
    if (values.repo) {
        validate(packet, verdict, storedHash);
    } else {
        validateCore(packet, verdict, storedHash);
    }
    process.stdout.write(
        `OK ${values.repo ? 'repo-bound' : 'spec-only'} `
        + `packet_hash=${storedHash.slice(0, 16)} verdict=${verdict.verdict}\n`,
    );
} else if (command === 'query') {
    const file = values.file ? path.resolve(values.file) : defaultLedgerFile();
    if (!checkLedgerFile(file)) fail(`ledger not found: ${file}`);
    let rows = readRows(file);
    if (values['diff-sha']) {
        rows = rows.filter((row) => String(row.diff_sha256).startsWith(values['diff-sha']));
    }
    if (values.model) {
        rows = rows.filter((row) => String(row.model).includes(values.model));
    }
    if (values['task-id']) {
        rows = rows.filter((row) => row.task_id === values['task-id']);
    }
    for (const row of rows) {
        safeText(row.signed_at, 'row.signed_at');
        safeText(row.project, 'row.project');
        safeText(row.model, 'row.model');
        safeText(row.task_id, 'row.task_id');
        if (!ALLOWED_VERDICTS.has(row.verdict)) fail('ledger row has an invalid verdict');
        if (!isFullHash(row.diff_sha256)) fail('ledger row has an invalid diff_sha256');
        process.stdout.write(
            `${row.signed_at} ${row.project} ${row.verdict} `
            + `${row.model} ${row.task_id} ${row.diff_sha256.slice(0, 16)}\n`,
        );
    }
    process.stdout.write(`${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}\n`);
} else {
    fail('usage: review-ledger.mjs append|verify --packet <file> --verdict <file> [--repo] | query [--diff-sha <prefix>]');
}
