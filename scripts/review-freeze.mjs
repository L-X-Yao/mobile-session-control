#!/usr/bin/env node
// Freeze a candidate during review and gate commits/pushes against the ledger.
// Local process only; --no-verify bypasses it and is not user approval.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { canonical, loadJson, packetHash, sha256 } from './review-packet-lib.mjs';
import { blockedStagedFile, isSensitive } from './workflow-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FREEZE_SCHEMA = 'review-freeze/1';

function fail(message, code = 2) {
    process.stderr.write(`FAIL review freeze: ${message}\n`);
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
    if (typeof value !== 'string' || value.length === 0) fail(`${label} must be a non-empty string`);
    if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(value)) {
        fail(`${label} contains control characters`);
    }
}

function commonFile(name) {
    const absolute = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (absolute.status === 0 && absolute.stdout.trim()) {
        return path.join(absolute.stdout.trim(), name);
    }
    const relative = git(['rev-parse', '--git-common-dir']);
    if (relative.status !== 0 || !relative.stdout.trim()) fail('not a git work tree');
    return path.resolve(ROOT, relative.stdout.trim(), name);
}

function freezeFile() {
    return commonFile('review-freeze.json');
}

function ledgerFile() {
    return commonFile('review-ledger.jsonl');
}

function historyFile() {
    return commonFile('review-freeze-history.jsonl');
}

function appendHistory(event) {
    let fd;
    try {
        fd = fs.openSync(
            historyFile(),
            fs.constants.O_APPEND | fs.constants.O_CREAT
                | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
            0o600,
        );
        fs.fchmodSync(fd, 0o600);
        const buffer = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
        const written = fs.writeSync(fd, buffer);
        if (written !== buffer.length) fail('short freeze history write');
        fs.fsyncSync(fd);
    } catch (error) {
        fail(`cannot write freeze history: ${error.code || 'write error'}`);
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // Best effort.
            }
        }
    }
}

function checkPrivateFile(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        fail('cannot inspect private state');
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        fail('private state must be a regular file, not a symlink');
    }
    if (stat.uid !== process.getuid()) fail('private state is not owned by this user');
    if ((stat.mode & 0o077) !== 0) fail('private state permissions must be 0600');
    return true;
}

function writePrivate(file, value) {
    const full = path.resolve(file);
    let existing = null;
    try {
        existing = fs.lstatSync(full);
    } catch (error) {
        if (error.code !== 'ENOENT') fail('cannot inspect private state');
    }
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
        fail('private state must be a regular file, not a symlink');
    }
    const dir = path.dirname(full);
    let dirStat;
    try {
        dirStat = fs.statSync(dir);
    } catch {
        fail('private state directory is unavailable');
    }
    if (!dirStat.isDirectory()) fail('private state parent is not a directory');
    const temp = path.join(
        dir,
        `.${path.basename(full)}.tmp-${process.pid}-${Date.now()}`,
    );
    try {
        fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
            flag: 'wx',
            mode: 0o600,
        });
        fs.renameSync(temp, full);
        fs.chmodSync(full, 0o600);
    } catch (error) {
        try {
            fs.unlinkSync(temp);
        } catch {
            // Temp may not exist.
        }
        fail(`cannot write private state: ${error.code || 'write error'}`);
    }
}

function readFreeze() {
    const file = freezeFile();
    if (!checkPrivateFile(file)) return null;
    let freeze;
    try {
        freeze = loadJson(file, 'freeze');
    } catch (error) {
        fail(error.message);
    }
    if (freeze.schema !== FREEZE_SCHEMA) fail('unsupported freeze schema');
    return freeze;
}

function readLedgerRows() {
    const file = ledgerFile();
    if (!checkPrivateFile(file)) return [];
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        fail('cannot read review ledger');
    }
    return text.split('\n').filter(Boolean).map((line, index) => {
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            fail(`invalid ledger line ${index + 1}`);
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            fail(`invalid ledger line ${index + 1}`);
        }
        return row;
    });
}

function requireObject(sha, type, label) {
    if (!isFullSha(sha)) fail(`${label} is not a full 40-hex SHA`);
    const object = git(['cat-file', '-e', `${sha}^{${type}}`]);
    if (object.status !== 0) fail(`${label} not found in this repository`);
}

function isAncestor(ancestor, descendant) {
    return git(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

function changedFilesFor(base, head) {
    const names = git([
        'diff', '--name-only', '--no-renames', '-z',
        base, head,
    ]);
    if (names.status !== 0) fail('packet changed files could not be recomputed');
    return names.stdout.split('\0').filter(Boolean).sort();
}

function changedFilesFromGit(packet) {
    return changedFilesFor(packet.merge_base, packet.head_sha);
}

function readPacket(file) {
    let packet;
    try {
        packet = loadJson(file, 'packet');
    } catch (error) {
        fail(error.message);
    }
    if (packet.schema !== 'review-packet/2') fail('unsupported packet schema');
    if (packet.project !== 'msc') fail('packet project must be msc');
    safeText(packet.task_id, 'packet.task_id');
    if (!isFullHash(packet.packet_hash) || packetHash(packet) !== packet.packet_hash) {
        fail('packet_hash does not match packet content');
    }
    if (packet.worktree !== 'clean') fail('only a clean committed packet can be frozen');
    if (packet.merge_base === null) fail('a no-base packet cannot be frozen');
    requireObject(packet.head_sha, 'commit', 'packet head_sha');
    requireObject(packet.head_tree, 'tree', 'packet head_tree');
    requireObject(packet.merge_base, 'commit', 'packet merge_base');
    requireObject(packet.base_tree, 'tree', 'packet base_tree');
    if (!isAncestor(packet.merge_base, packet.head_sha)) {
        fail('packet merge_base is not an ancestor of head_sha');
    }
    if (gitText(['rev-parse', `${packet.head_sha}^{tree}`], 'head tree')
        !== packet.head_tree) {
        fail('packet head_tree does not match head_sha');
    }
    if (gitText(['rev-parse', `${packet.merge_base}^{tree}`], 'base tree')
        !== packet.base_tree) {
        fail('packet base_tree does not match merge_base');
    }
    const diff = git(['diff', '--binary', '--full-index', packet.merge_base, packet.head_sha]);
    if (diff.status !== 0) fail('packet diff could not be recomputed');
    if (!isFullHash(packet.diff_sha256) || sha256(diff.stdout) !== packet.diff_sha256) {
        fail('packet diff_sha256 does not match the git diff');
    }
    const expectedFiles = changedFilesFromGit(packet);
    if (!Array.isArray(packet.changed_files)) fail('packet changed_files must be an array');
    if (JSON.stringify([...packet.changed_files].sort()) !== JSON.stringify(expectedFiles)) {
        fail('packet changed_files does not match git');
    }
    if (!Array.isArray(packet.sensitive_paths)) fail('packet sensitive_paths must be an array');
    const expectedSensitive = expectedFiles.filter(isSensitive).sort();
    if (JSON.stringify([...packet.sensitive_paths].sort())
        !== JSON.stringify(expectedSensitive)) {
        fail('packet sensitive_paths does not match the path rule');
    }
    if (expectedFiles.some((file) => blockedStagedFile(file))) {
        fail('packet contains a private or runtime path');
    }
    return packet;
}

function requireSupersedeApproval(approvedBy, reason) {
    safeText(approvedBy, 'approved-by');
    safeText(reason, 'reason');
}

function openFreeze(file, supersede, approvedBy, reason) {
    const packet = readPacket(file);
    const currentHead = gitText(['rev-parse', 'HEAD'], 'HEAD');
    if (currentHead !== packet.head_sha) {
        fail('packet head_sha is not the current HEAD');
    }
    const branchResult = git(['symbolic-ref', '--short', 'HEAD']);
    const currentBranch = branchResult.status === 0 ? branchResult.stdout.trim() : 'HEAD';
    if (currentBranch !== packet.branch) {
        fail('packet branch is not the current branch');
    }
    const existing = readFreeze();
    const wasActive = existing?.active === true;
    if (wasActive) {
        if (existing.packet_hash === packet.packet_hash) {
            process.stdout.write('already frozen\n');
            return;
        }
        if (!supersede) fail('an active freeze already exists; close or --supersede first');
        requireSupersedeApproval(approvedBy, reason);
    }
    const freeze = {
        schema: FREEZE_SCHEMA,
        task_id: packet.task_id,
        packet_hash: packet.packet_hash,
        head_sha: packet.head_sha,
        merge_base: packet.merge_base,
        branch: packet.branch,
        active: true,
        created_at: new Date().toISOString(),
        closed_at: null,
        close_reason: null,
        superseded_from: wasActive ? existing.packet_hash : null,
        approved_by: wasActive ? approvedBy : null,
        approval_reason: wasActive ? reason : null,
    };
    writePrivate(freezeFile(), freeze);
    appendHistory({
        schema: 'review-freeze-history/1',
        at: freeze.created_at,
        action: wasActive ? 'supersede' : 'open',
        task_id: freeze.task_id,
        packet_hash: freeze.packet_hash,
        superseded_from: freeze.superseded_from,
        approved_by: freeze.approved_by,
        reason: freeze.approval_reason,
    });
    process.stdout.write(`frozen ${freeze.task_id} ${freeze.head_sha.slice(0, 7)}\n`);
}

function hasConclusiveVerdict(packetHash) {
    return readLedgerRows().some((row) => (
        row.packet_hash === packetHash
        && ['PASS', 'WARN', 'FAIL', 'NO_GO', 'STALE'].includes(row.verdict)
    ));
}

function closeFreeze(reason, supersede, approvedBy) {
    const freeze = readFreeze();
    if (!freeze || !freeze.active) {
        process.stdout.write('no active freeze\n');
        return;
    }
    if (!supersede && !hasConclusiveVerdict(freeze.packet_hash)) {
        fail('active freeze requires a recorded verdict or --supersede approval');
    }
    if (supersede) requireSupersedeApproval(approvedBy, reason);
    freeze.active = false;
    freeze.closed_at = new Date().toISOString();
    freeze.close_reason = reason || (supersede ? 'superseded' : 'closed');
    if (supersede) {
        freeze.approved_by = approvedBy;
        freeze.approval_reason = reason;
    }
    writePrivate(freezeFile(), freeze);
    appendHistory({
        schema: 'review-freeze-history/1',
        at: freeze.closed_at,
        action: supersede ? 'supersede-close' : 'close',
        task_id: freeze.task_id,
        packet_hash: freeze.packet_hash,
        superseded_from: freeze.superseded_from ?? null,
        approved_by: freeze.approved_by ?? null,
        reason: freeze.close_reason,
    });
    process.stdout.write(`closed ${freeze.task_id} (${freeze.close_reason})\n`);
}

function statusFreeze() {
    const freeze = readFreeze();
    if (!freeze) {
        process.stdout.write('no freeze\n');
        return;
    }
    process.stdout.write(`${JSON.stringify(freeze, null, 2)}\n`);
}

function checkCommit() {
    const freeze = readFreeze();
    if (!freeze?.active) return;
    const branchResult = git(['symbolic-ref', '--short', 'HEAD']);
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : 'HEAD';
    const head = gitText(['rev-parse', 'HEAD'], 'HEAD');
    if (freeze.branch === 'HEAD') {
        if (branch !== 'HEAD') return;
    } else if (branch !== freeze.branch) {
        return;
    }
    if (head !== freeze.head_sha) {
        fail('frozen candidate moved; close --supersede before committing');
    }
    fail(`commit blocked: review frozen for ${freeze.task_id}; close --supersede before committing`);
}

function readRowJson(file) {
    if (typeof file !== 'string' || !file) return null;
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch {
        return null;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

function testLogOk(row) {
    if (typeof row.test_log_path !== 'string' || !row.test_log_path) return false;
    const full = path.isAbsolute(row.test_log_path)
        ? row.test_log_path
        : path.resolve(ROOT, row.test_log_path);
    let stat;
    try {
        stat = fs.lstatSync(full);
    } catch {
        return false;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (stat.uid !== process.getuid()) return false;
    if ((stat.mode & 0o077) !== 0) return false;
    let content;
    try {
        content = fs.readFileSync(full);
    } catch {
        return false;
    }
    const hash = sha256(content);
    if (hash !== row.test_log_sha256 || hash !== row.gate?.sha) return false;
    const text = content.toString('utf8');
    const pass = text.match(/^OK cli tests \((\d+)\)$/m);
    if (!pass) return false;
    if (Number(pass[1]) !== row.test_passed) return false;
    return /^OK all offline checks$/m.test(text);
}

const verifyCache = new Map();
function verifyLogFor(sha) {
    if (verifyCache.has(sha)) return verifyCache.get(sha);
    if (!isFullSha(sha) || git(['cat-file', '-e', `${sha}^{commit}`]).status !== 0) {
        const missing = { status: 1, log: '' };
        verifyCache.set(sha, missing);
        return missing;
    }
    let dir;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-review-verify-'));
        fs.rmdirSync(dir);
    } catch {
        const failed = { status: 1, log: '' };
        verifyCache.set(sha, failed);
        return failed;
    }
    const added = git(['worktree', 'add', '--detach', dir, sha]);
    if (added.status !== 0) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch {
            // The worktree was not created.
        }
        const failed = { status: 1, log: '' };
        verifyCache.set(sha, failed);
        return failed;
    }
    try {
        const local = path.join(ROOT, '.local');
        if (fs.existsSync(local)) {
            try {
                fs.symlinkSync(local, path.join(dir, '.local'), 'dir');
            } catch {
                // The test tree may already contain .local.
            }
        }
        const result = spawnSync(process.execPath, [path.join(dir, 'scripts/verify.mjs')], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 600000,
            maxBuffer: 50 * 1024 * 1024,
        });
        const entry = {
            status: result.status ?? 1,
            log: `${result.stdout || ''}${result.stderr || ''}`,
        };
        verifyCache.set(sha, entry);
        return entry;
    } finally {
        const removed = git(['worktree', 'remove', '--force', dir]);
        if (removed.status !== 0) {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Best effort cleanup.
            }
            git(['worktree', 'prune']);
        }
    }
}

function gateOk(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (row.project !== 'msc' || row.verdict !== 'PASS') return false;
    if (typeof row.task_id !== 'string' || !row.task_id) return false;
    if (typeof row.model !== 'string' || !row.model) return false;
    if (typeof row.session !== 'string' || !row.session) return false;
    if (![row.packet_hash, row.verdict_hash, row.diff_sha256,
        row.gate_sha, row.test_log_sha256].every(isFullHash)) return false;
    if (![row.merge_base, row.head_sha, row.head_tree].every(isFullSha)) return false;
    if (row.open_high !== 0 || row.open_medium !== 0) return false;
    if (row.test_exit_code !== 0) return false;
    if (!Number.isInteger(row.test_passed) || row.test_passed < 0) return false;
    const gate = row.gate;
    if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return false;
    if (gate.result !== 'PASS' || !isFullHash(gate.sha)) return false;
    if (!Array.isArray(gate.steps) || gate.steps.length === 0) return false;
    let bound = false;
    for (const step of gate.steps) {
        if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
        if (typeof step.name !== 'string' || !step.name) return false;
        if (step.exit_code !== 0 || !isFullHash(step.log_sha256)) return false;
        if (step.log_sha256 === gate.sha) bound = true;
    }
    if (!bound) return false;
    if (gate.expires_at !== null) {
        const expiry = Date.parse(gate.expires_at);
        if (!Number.isFinite(expiry) || expiry <= Date.now()) return false;
    }
    if (row.gate_sha !== sha256(canonical(gate))) return false;
    if (row.test_log_sha256 !== gate.sha) return false;
    const packet = readRowJson(row.packet_path);
    if (!packet
        || packet.packet_hash !== row.packet_hash
        || packetHash(packet) !== row.packet_hash
        || packet.project !== row.project
        || packet.task_id !== row.task_id
        || packet.head_sha !== row.head_sha
        || packet.head_tree !== row.head_tree
        || packet.merge_base !== row.merge_base
        || packet.diff_sha256 !== row.diff_sha256
        || !packet.gate
        || sha256(canonical(packet.gate)) !== row.gate_sha
        || packet.gate.sha !== row.test_log_sha256
        || packet.test?.log_path !== row.test_log_path) {
        return false;
    }
    const files = changedFilesFor(row.merge_base, row.head_sha);
    if (!Array.isArray(packet.changed_files)
        || JSON.stringify([...packet.changed_files].sort()) !== JSON.stringify(files)) {
        return false;
    }
    const sensitive = files.filter(isSensitive).sort();
    if (!Array.isArray(packet.sensitive_paths)
        || JSON.stringify([...packet.sensitive_paths].sort()) !== JSON.stringify(sensitive)) {
        return false;
    }
    if (files.some((file) => blockedStagedFile(file))) return false;
    const verdict = readRowJson(row.verdict_path);
    if (!verdict
        || verdict.schema !== 'review-verdict/2'
        || !Array.isArray(verdict.findings)
        || verdict.packet_hash !== row.packet_hash
        || verdict.task_id !== row.task_id
        || verdict.model !== row.model
        || verdict.session !== row.session
        || verdict.verdict !== row.verdict
        || verdict.review_kind !== row.review_kind
        || sha256(canonical(verdict)) !== row.verdict_hash) {
        return false;
    }
    let openHigh = 0;
    let openMedium = 0;
    let openLow = 0;
    for (const finding of verdict.findings) {
        if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return false;
        if (typeof finding.id !== 'string' || !finding.id
            || typeof finding.file !== 'string' || !finding.file
            || typeof finding.evidence !== 'string' || !finding.evidence) return false;
        if (!['high', 'medium', 'low'].includes(finding.severity)) return false;
        if (!['open', 'fixed', 'declined'].includes(finding.status)) return false;
        if (finding.status === 'open') {
            if (finding.severity === 'high') openHigh += 1;
            if (finding.severity === 'medium') openMedium += 1;
            if (finding.severity === 'low') openLow += 1;
        }
        if (finding.status === 'fixed'
            && (!isFullSha(finding.fixed) || !isFullSha(finding.fail_first_commit))) {
            return false;
        }
    }
    if (row.findings !== verdict.findings.length) return false;
    if (row.open_high !== openHigh || row.open_medium !== openMedium) return false;
    if (row.open_low !== openLow) return false;
    if (row.false_positives !== (verdict.false_positives ?? 0)) return false;
    if (Boolean(row.rework) !== Boolean(verdict.rework)) return false;
    if (verdict.verdict === 'PASS' && (openHigh > 0 || openMedium > 0)) return false;
    if (treeOf(row.head_sha) !== row.head_tree) return false;
    const reviewedDiff = git(['diff', '--binary', '--full-index', row.merge_base, row.head_sha]);
    if (reviewedDiff.status !== 0 || sha256(reviewedDiff.stdout) !== row.diff_sha256) {
        return false;
    }
    const verified = verifyLogFor(row.head_sha);
    if (verified.status !== 0) return false;
    const pass = verified.log.match(/^OK cli tests \((\d+)\)$/m);
    if (!pass) return false;
    if (Number(pass[1]) !== row.test_passed) return false;
    if (!/^OK all offline checks$/m.test(verified.log)) return false;
    return testLogOk(row);
}

function latestRows(rows) {
    const latest = new Map();
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const key = `${row.task_id}\0${row.head_sha}\0${row.session}\0${row.model}`;
        latest.set(key, row);
    }
    return [...latest.values()];
}

function treeOf(sha) {
    const result = git(['rev-parse', `${sha}^{tree}`]);
    return result.status === 0 ? result.stdout.trim() : null;
}

function tipMatches(row, tip) {
    if (treeOf(tip) !== row.head_tree) return false;
    if (tip === row.head_sha) return true;
    const parents = git(['rev-list', '--parents', '-n', '1', tip]);
    if (parents.status !== 0) return false;
    const parts = parents.stdout.trim().split(/\s+/);
    // The only accepted merge is the reviewed head plus the reviewed base.
    if (parts.length !== 3) return false;
    const expected = [row.merge_base, row.head_sha].sort();
    const actual = [parts[1], parts[2]].sort();
    return JSON.stringify(actual) === JSON.stringify(expected);
}

function pushAllowed(tip) {
    const rows = latestRows(readLedgerRows());
    const candidates = new Map();
    for (const row of rows) {
        if (typeof row.task_id !== 'string' || !row.task_id || !isFullSha(row.head_sha)) continue;
        const key = `${row.task_id}\0${row.head_sha}`;
        if (!candidates.has(key)) candidates.set(key, []);
        candidates.get(key).push(row);
    }
    for (const candidateRows of candidates.values()) {
        // A later FAIL/NO_GO/STALE on any regenerated packet blocks this head.
        if (candidateRows.some((row) => !gateOk(row))) continue;
        if (candidateRows.some((row) => tipMatches(row, tip))) return true;
    }
    return false;
}

function checkPush() {
    let input;
    try {
        input = fs.readFileSync(0, 'utf8').trim();
    } catch {
        fail('cannot read pre-push input');
    }
    if (!input) return;
    for (const line of input.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) fail('malformed pre-push input');
        const localSha = parts[1];
        const remoteRef = parts[2];
        const remoteSha = parts[3];
        if (remoteRef.startsWith('refs/tags/')) {
            fail('tag push requires explicit release approval; the review hook does not authorize tags');
        }
        if (/^0+$/.test(localSha)) {
            fail('branch or tag deletion requires explicit user approval');
        }
        if (!/^0+$/.test(remoteSha) && !isAncestor(remoteSha, localSha)) {
            fail('non-fast-forward push requires explicit user approval');
        }
        if (!pushAllowed(localSha)) {
            fail(`push blocked: no current PASS+gate ledger row matches ${remoteRef}`);
        }
    }
}

let parsed;
try {
    parsed = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
            packet: { type: 'string' },
            reason: { type: 'string' },
            'approved-by': { type: 'string' },
            supersede: { type: 'boolean' },
        },
    });
} catch (error) {
    fail(error.message);
}
const command = parsed.positionals[0];
const values = parsed.values;

if (command === 'open') {
    if (!values.packet) fail('open requires --packet <file>');
    openFreeze(
        values.packet,
        Boolean(values.supersede),
        values['approved-by'],
        values.reason,
    );
} else if (command === 'close') {
    closeFreeze(values.reason, Boolean(values.supersede), values['approved-by']);
} else if (command === 'status') {
    statusFreeze();
} else if (command === 'check-commit') {
    checkCommit();
} else if (command === 'check-push') {
    checkPush();
} else {
    fail('usage: review-freeze.mjs open --packet <file> [--supersede] | close [--reason <text>] [--supersede] | status | check-commit | check-push');
}
