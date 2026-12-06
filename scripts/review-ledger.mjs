#!/usr/bin/env node
// Append or query the private review ledger. The ledger is local machine
// state, owner-only, append-only, and never committed.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { canonical, loadJson, packetHash, sha256 } from './review-packet-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_VERDICTS = new Set(['PASS', 'WARN', 'FAIL', 'NO_GO', 'NO_DATA', 'STALE']);

function fail(message, code = 2) {
    process.stderr.write(`FAIL review ledger: ${message}\n`);
    process.exit(code);
}

function git(gitArgs) {
    return spawnSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8' });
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
        } catch (error) {
            fail(`invalid ledger line ${index + 1}: ${error.message}`);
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

function appendEntry(file, entry) {
    checkLedgerFile(file);
    if (fs.existsSync(file)) {
        const duplicate = readRows(file).some((row) => (
            row.packet_hash === entry.packet_hash
            && row.model === entry.model
            && row.session === entry.session
            && row.verdict === entry.verdict
        ));
        if (duplicate) {
            process.stdout.write('already recorded\n');
            return;
        }
    }
    const line = `${canonical(entry)}\n`;
    const buffer = Buffer.from(line, 'utf8');
    let fd;
    try {
        fd = fs.openSync(
            file,
            fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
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
}

function validate(packet, verdict, storedHash) {
    if (verdict.schema !== 'review-verdict/2') {
        fail(`unsupported verdict schema: ${String(verdict.schema)}`);
    }
    const required = [
        'task_id', 'packet_hash', 'diff_sha256', 'model', 'review_kind',
        'verdict', 'findings',
    ];
    const missing = required.filter((key) => !(key in verdict));
    if (missing.length > 0) fail(`verdict missing fields: ${missing.join(', ')}`);
    if (verdict.packet_hash !== storedHash) fail('verdict packet_hash does not match packet');
    if (verdict.task_id !== packet.task_id) fail('verdict task_id does not match packet');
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
        for (const key of ['id', 'severity', 'file', 'evidence']) {
            if (!finding[key]) fail(`finding[${index}] missing ${key}`);
        }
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
            const commit = git(['cat-file', '-e', `${finding.fail_first_commit}^{commit}`]);
            if (commit.status !== 0) {
                fail(`finding[${index}] fail_first_commit not found: ${finding.fail_first_commit}`);
            }
        }
    }
}

function makeEntry(packet, verdict, storedHash) {
    const env = packet.env_lock || {};
    const toolchainLock = env.toolchain ?? null;
    return {
        project: packet.project,
        task_id: packet.task_id,
        diff_sha256: packet.diff_sha256,
        base_tree: packet.base_tree ?? null,
        head_sha: packet.head_sha ?? null,
        head_tree: packet.head_tree ?? null,
        model: verdict.model,
        model_version: verdict.model_version ?? env.model_version ?? null,
        session: verdict.session ?? null,
        review_kind: verdict.review_kind,
        verdict: verdict.verdict,
        packet_hash: storedHash,
        findings: verdict.findings.length,
        false_positives: verdict.false_positives ?? 0,
        rework: Boolean(verdict.rework),
        toolchain_lock: toolchainLock,
        toolchain_lock_sha: toolchainLock ? sha256(canonical(toolchainLock)) : null,
        package_lock_sha: env.package_lock_sha ?? null,
        corpus_version: env.corpus_version ?? null,
        brief_sha: packet.brief?.sha256 ?? null,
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
    const packet = loadJson(values.packet, 'packet');
    const verdict = loadJson(values.verdict, 'verdict');
    const storedHash = packet.packet_hash;
    if (!storedHash) fail('packet has no packet_hash');
    if (packetHash(packet) !== storedHash) fail('packet_hash does not match packet content');
    validate(packet, verdict, storedHash);
    const entry = makeEntry(packet, verdict, storedHash);
    const file = values.file ? path.resolve(values.file) : defaultLedgerFile();
    appendEntry(file, entry);
} else if (command === 'query') {
    const file = values.file ? path.resolve(values.file) : defaultLedgerFile();
    if (!fs.existsSync(file)) fail(`ledger not found: ${file}`);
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
        process.stdout.write(
            `${row.signed_at} ${row.project} ${row.verdict} `
            + `${row.model} ${row.task_id} ${String(row.diff_sha256).slice(0, 16)}\n`,
        );
    }
    process.stdout.write(`${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}\n`);
} else {
    fail('usage: review-ledger.mjs append --packet <file> --verdict <file> | query [--diff-sha <prefix>]');
}
