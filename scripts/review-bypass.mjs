#!/usr/bin/env node
// Record and acknowledge local --no-verify bypasses. Hooks cannot observe a
// bypassed Git command, so the operator records it after the fact and the next
// review must acknowledge it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sha256 } from './review-packet-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = 'review-bypass/1';
const ACK_SCHEMA = 'review-bypass-ack/1';

function fail(message, code = 2) {
    process.stderr.write(`FAIL review bypass: ${message}\n`);
    process.exit(code);
}

function safeText(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
        fail(`${label} must be a non-empty string`);
    }
    if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(value)) {
        fail(`${label} contains control characters`);
    }
}

function isFullSha(value) {
    return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function isFullHash(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function commonFile(name) {
    const absolute = spawnSync(
        'git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: ROOT, encoding: 'utf8' },
    );
    if (absolute.status === 0 && absolute.stdout.trim()) {
        return path.join(absolute.stdout.trim(), name);
    }
    const relative = spawnSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: ROOT, encoding: 'utf8',
    });
    if (relative.status !== 0 || !relative.stdout.trim()) fail('not a git work tree');
    return path.resolve(ROOT, relative.stdout.trim(), name);
}

function defaultFile() {
    return commonFile('review-bypass.jsonl');
}

function ledgerFile() {
    return commonFile('review-ledger.jsonl');
}

function checkFile(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        fail('cannot inspect bypass ledger');
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        fail('bypass ledger must be a regular file, not a symlink');
    }
    if (stat.uid !== process.getuid()) fail('bypass ledger is not owned by this user');
    if ((stat.mode & 0o077) !== 0) fail('bypass ledger permissions must be 0600');
    return true;
}

function readRows(file) {
    if (!checkFile(file)) return [];
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        fail('cannot read bypass ledger');
    }
    return text.split('\n').filter(Boolean).map((line, index) => {
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            fail(`invalid bypass line ${index + 1}`);
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            fail(`invalid bypass line ${index + 1}`);
        }
        return row;
    });
}

function readLedger() {
    const file = ledgerFile();
    if (!checkFile(file)) fail('review ledger not found');
    return readRows(file);
}

function appendRow(file, row) {
    let line = `${JSON.stringify(row)}\n`;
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
    let fd;
    try {
        fd = fs.openSync(
            file,
            fs.constants.O_APPEND | fs.constants.O_CREAT
                | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
            0o600,
        );
        fs.fchmodSync(fd, 0o600);
        const buffer = Buffer.from(line, 'utf8');
        const written = fs.writeSync(fd, buffer);
        if (written !== buffer.length) fail('short bypass write');
        fs.fsyncSync(fd);
    } catch (error) {
        fail(`cannot write bypass ledger: ${error.code || 'write error'}`);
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

function pendingSet(rows) {
    const acked = new Set(rows
        .filter((row) => row.schema === ACK_SCHEMA && typeof row.id === 'string')
        .map((row) => row.id));
    return rows.filter((row) => row.schema === SCHEMA && !acked.has(row.id));
}

let parsed;
try {
    parsed = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
            action: { type: 'string' },
            commit: { type: 'string' },
            reason: { type: 'string' },
            'approved-by': { type: 'string' },
            id: { type: 'string' },
            'review-task': { type: 'string' },
            'packet-hash': { type: 'string' },
            file: { type: 'string' },
            pending: { type: 'boolean' },
        },
    });
} catch (error) {
    fail(error.message);
}
const command = parsed.positionals[0];
const values = parsed.values;
const file = values.file ? path.resolve(values.file) : defaultFile();

if (command === 'record') {
    if (!['commit', 'push'].includes(values.action)) {
        fail('record requires --action commit|push');
    }
    if (!isFullSha(values.commit)) fail('record requires a full 40-hex --commit');
    const commitObject = spawnSync(
        'git', ['cat-file', '-e', `${values.commit}^{commit}`], { cwd: ROOT },
    );
    if (commitObject.status !== 0) fail('bypass commit not found in this repository');
    safeText(values.reason, 'reason');
    safeText(values['approved-by'], 'approved-by');
    const createdAt = new Date().toISOString();
    const id = sha256(`${values.action}\0${values.commit}\0${createdAt}\0${values.reason}`).slice(0, 16);
    appendRow(file, {
        schema: SCHEMA,
        id,
        action: values.action,
        commit: values.commit,
        reason: values.reason,
        approved_by: values['approved-by'],
        created_at: createdAt,
    });
    process.stdout.write(`recorded bypass ${id}\n`);
} else if (command === 'ack') {
    if (typeof values.id !== 'string' || !values.id) fail('ack requires --id');
    safeText(values['review-task'], 'review-task');
    if (!isFullHash(values['packet-hash'])) fail('ack requires a full 64-hex --packet-hash');
    const rows = readRows(file);
    const record = rows.find((row) => row.schema === SCHEMA && row.id === values.id);
    if (!record) fail(`bypass id not found: ${values.id}`);
    if (!isFullSha(record.commit)) fail('bypass record has no valid commit');
    const review = readLedger().find((row) => (
        row.task_id === values['review-task']
        && row.packet_hash === values['packet-hash']
        && row.verdict === 'PASS'
        && isFullSha(row.head_sha)
    ));
    if (!review) fail('no matching PASS ledger row for the review task/packet');
    const covered = spawnSync(
        'git', ['merge-base', '--is-ancestor', record.commit, review.head_sha],
        { cwd: ROOT, encoding: 'utf8' },
    );
    if (covered.status !== 0) fail('bypass commit is not covered by the review head');
    appendRow(file, {
        schema: ACK_SCHEMA,
        id: values.id,
        review_task: values['review-task'],
        packet_hash: values['packet-hash'],
        acked_at: new Date().toISOString(),
    });
    process.stdout.write(`acked bypass ${values.id}\n`);
} else if (command === 'list') {
    const rows = readRows(file);
    const pending = pendingSet(rows);
    const list = values.pending ? pending : rows.filter((row) => row.schema === SCHEMA);
    for (const row of list) {
        const state = pending.some((item) => item.id === row.id) ? 'pending' : 'acked';
        process.stdout.write(
            `${row.id} ${state} ${row.action} ${row.commit.slice(0, 12)} `
            + `${row.approved_by} ${row.reason}\n`,
        );
    }
    process.stdout.write(`${list.length} bypass${list.length === 1 ? '' : 'es'}\n`);
} else if (command === 'check') {
    const pending = pendingSet(readRows(file));
    for (const row of pending) {
        process.stdout.write(
            `${row.id} ${row.action} ${row.commit.slice(0, 12)} `
            + `${row.approved_by} ${row.reason}\n`,
        );
    }
    process.stdout.write(`${pending.length} pending bypass${pending.length === 1 ? '' : 'es'}\n`);
    if (pending.length > 0) process.exit(1);
} else {
    fail('usage: review-bypass.mjs record --action commit|push --commit <sha> --reason <text> --approved-by <name> | ack --id <id> --review-task <task> --packet-hash <sha256> | list [--pending] | check');
}
