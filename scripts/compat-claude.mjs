#!/usr/bin/env node
// Offline Claude Code capability gate. No session, provider, phone or network.
// The managed entry depends on unofficial background/attach/hook behavior, so a
// version drift fails closed unless the operator explicitly allows it.
import { spawnSync } from 'node:child_process';

const TESTED_VERSION = '2.1.332';
const REQUIRED_COMMANDS = ['attach', 'agents', 'stop', 'logs', 'rm'];

function findClaude() {
    if (process.env.MSC_CLAUDE_PATH) return process.env.MSC_CLAUDE_PATH;
    const result = spawnSync('which', ['claude'], { encoding: 'utf8' });
    if (result.status !== 0) {
        console.error('compat-claude FAIL: claude not found');
        process.exit(2);
    }
    return result.stdout.trim();
}

function run(claudePath, args) {
    const result = spawnSync(claudePath, args, {
        encoding: 'utf8',
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) return { ok: false, error: result.error.message, stdout: '', stderr: '' };
    return {
        ok: result.status === 0,
        status: result.status,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
    };
}

function parseVersion(text) {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        text: match[0],
    };
}

function compare(a, b) {
    for (const key of ['major', 'minor', 'patch']) {
        if (a[key] !== b[key]) return a[key] - b[key];
    }
    return 0;
}

const claudePath = findClaude();
const versionResult = run(claudePath, ['--version']);
if (!versionResult.ok) {
    console.error(`compat-claude FAIL: --version ${versionResult.error || versionResult.status}`);
    process.exit(1);
}
const version = parseVersion(versionResult.stdout || versionResult.stderr);
if (!version) {
    console.error('compat-claude FAIL: version not parsed');
    process.exit(1);
}
const tested = parseVersion(TESTED_VERSION);
if (compare(version, tested) < 0) {
    console.error(`compat-claude FAIL: ${version.text} is older than ${TESTED_VERSION}`);
    process.exit(1);
}
if (version.text !== TESTED_VERSION && process.env.MSC_ALLOW_CLAUDE_DRIFT !== '1') {
    console.error(
        `compat-claude FAIL: version drift ${version.text} != ${TESTED_VERSION}; `
        + 'rerun the managed spike, then set MSC_ALLOW_CLAUDE_DRIFT=1 explicitly',
    );
    process.exit(1);
}

const commands = [];
for (const command of REQUIRED_COMMANDS) {
    const result = run(claudePath, [command, '--help']);
    commands.push({ command, ok: result.ok, status: result.status });
    if (!result.ok) {
        console.error(`compat-claude FAIL: ${command} --help ${result.error || result.status}`);
        process.exit(1);
    }
}

console.log('compat-claude PASS');
console.log(JSON.stringify({
    claudePath,
    version: version.text,
    testedVersion: TESTED_VERSION,
    driftAllowed: version.text !== TESTED_VERSION,
    commands,
}, null, 2));
