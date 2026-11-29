#!/usr/bin/env node
// Back up a service state directory without the transient runs/ tree.
// Usage: node scripts/backup-state.mjs --state-dir <abs> --out <abs.tgz> [--force]
//
// The state file is written with an atomic rename and the event log appends,
// so an online copy is usable. Restore steps are in docs/BACKUP.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function usage(message) {
    process.stderr.write(`${message}\n`);
    process.stderr.write('usage: node scripts/backup-state.mjs --state-dir <absolute> --out <absolute.tgz> [--force]\n');
    process.exit(2);
}

const options = { stateDir: null, out: null, force: false };
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--state-dir') options.stateDir = args[index += 1];
    else if (arg === '--out') options.out = args[index += 1];
    else if (arg === '--force') options.force = true;
    else usage(`unknown argument: ${arg}`);
}

if (typeof options.stateDir !== 'string' || !path.isAbsolute(options.stateDir)) {
    usage('--state-dir must be an absolute path');
}
if (typeof options.out !== 'string' || !path.isAbsolute(options.out)) {
    usage('--out must be an absolute path');
}
const stateDir = path.resolve(options.stateDir);
if (stateDir === path.parse(stateDir).root) usage('refusing to archive a filesystem root');
let stat;
try {
    stat = fs.statSync(stateDir);
} catch {
    usage(`state directory does not exist: ${stateDir}`);
}
if (!stat.isDirectory()) usage(`not a directory: ${stateDir}`);
const entries = fs.readdirSync(stateDir).filter((name) => name !== 'runs');
if (entries.length === 0) usage(`state directory has no files outside runs/: ${stateDir}`);

const out = path.resolve(options.out);
if (out === stateDir || out.startsWith(`${stateDir}${path.sep}`)) {
    usage('--out must be outside the state directory');
}
fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
if (fs.existsSync(out) && !options.force) usage(`output exists (use --force): ${out}`);

// Write a unique sibling first, verify it, then rename over the old archive.
// A killed or failed run leaves the previous good archive untouched.
const temp = `${out}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
function cleanup() {
    try { fs.unlinkSync(temp); } catch { /* absent */ }
}
function failBackup(message) {
    cleanup();
    process.stderr.write(`${message}\n`);
    process.exit(1);
}
try {
    // Create the archive inode as owner-only before tar opens it. A SIGKILL
    // can then leave a 0600 temporary file, never a 0644 one.
    fs.writeFileSync(temp, '', { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
} catch (error) {
    failBackup(`temp create failed: ${error.message}`);
}
const tar = spawnSync('tar', ['-czf', temp, '--exclude=./runs', '-C', stateDir, '.'], {
    encoding: 'utf8',
});
if (tar.error) failBackup(`tar failed: ${tar.error.message}`);
if (tar.status !== 0) failBackup(tar.stderr || 'tar failed');
fs.chmodSync(temp, 0o600);

const list = spawnSync('tar', ['-tzf', temp], { encoding: 'utf8' });
if (list.error) failBackup(`tar verify failed: ${list.error.message}`);
if (list.status !== 0) failBackup(list.stderr || 'tar verify failed');
const files = list.stdout.split('\n').filter((line) => line && !line.endsWith('/')).length;
try {
    fs.renameSync(temp, out);
} catch (error) {
    failBackup(`replace failed: ${error.message}`);
}
process.stdout.write(`${JSON.stringify({
    out,
    bytes: fs.statSync(out).size,
    files,
    excluded: 'runs/',
})}\n`);
