#!/usr/bin/env node
// Freeze a candidate during review and gate commits/pushes against the ledger.
// Local process only; --no-verify bypasses it and is not user approval.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { canonical, loadJson, packetHash, sha256 } from './review-packet-lib.mjs';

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
    if (/[\u0000-\u001f\u007f]/.test(value)) fail(`${label} contains control characters`);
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
        try {
            return JSON.parse(line);
        } catch {
            fail(`invalid ledger line ${index + 1}`);
        }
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
    return packet;
}

function openFreeze(file, supersede) {
    const packet = readPacket(file);
    const existing = readFreeze();
    if (existing?.active) {
        if (existing.packet_hash === packet.packet_hash) {
            process.stdout.write('already frozen\n');
            return;
        }
        if (!supersede) fail('an active freeze already exists; close or --supersede first');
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
    };
    writePrivate(freezeFile(), freeze);
    process.stdout.write(`frozen ${freeze.task_id} ${freeze.head_sha.slice(0, 7)}\n`);
}

function closeFreeze(reason, supersede) {
    const freeze = readFreeze();
    if (!freeze || !freeze.active) {
        process.stdout.write('no active freeze\n');
        return;
    }
    freeze.active = false;
    freeze.closed_at = new Date().toISOString();
    freeze.close_reason = reason || (supersede ? 'superseded' : 'closed');
    writePrivate(freezeFile(), freeze);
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

function gateOk(row) {
    if (row.verdict !== 'PASS' || row.project !== 'msc') return false;
    if (row.open_high !== 0 || row.open_medium !== 0) return false;
    if (!row.gate || row.gate.result !== 'PASS') return false;
    if (!Array.isArray(row.gate.steps)) return false;
    if (row.gate.steps.some((step) => step.exit_code !== 0)) return false;
    if (row.gate_sha !== sha256(canonical(row.gate))) return false;
    return isFullSha(row.merge_base)
        && isFullSha(row.head_sha)
        && isFullHash(row.diff_sha256);
}

function pushAllowed(tip) {
    const rows = readLedgerRows();
    for (const row of rows) {
        if (!gateOk(row)) continue;
        if (!isAncestor(row.head_sha, tip)) continue;
        const diff = git(['diff', '--binary', '--full-index', row.merge_base, tip]);
        if (diff.status !== 0) continue;
        if (sha256(diff.stdout) === row.diff_sha256) return true;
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
        if (/^0+$/.test(localSha)) continue;
        if (remoteRef.startsWith('refs/tags/')) {
            fail('tag push requires explicit release approval; the review hook does not authorize tags');
        }
        if (!pushAllowed(localSha)) {
            fail(`push blocked: no PASS+gate ledger row matches ${remoteRef}`);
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
    openFreeze(values.packet, Boolean(values.supersede));
} else if (command === 'close') {
    closeFreeze(values.reason, Boolean(values.supersede));
} else if (command === 'status') {
    statusFreeze();
} else if (command === 'check-commit') {
    checkCommit();
} else if (command === 'check-push') {
    checkPush();
} else {
    fail('usage: review-freeze.mjs open --packet <file> [--supersede] | close [--reason <text>] [--supersede] | status | check-commit | check-push');
}
