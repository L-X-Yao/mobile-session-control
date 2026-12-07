// Native Claude Code background-session adapter for managed tasks.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const BACKGROUND_LINE = /backgrounded\s+·\s+([0-9a-f]{8})\s+·\s+(.+)/;
const SHORT_ID_RE = /^[0-9a-f]{8}$/;

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

export function assertClaudePath(claudePath) {
    if (typeof claudePath !== 'string' || !path.isAbsolute(claudePath)) {
        fail('CLAUDE_PATH_NOT_ABSOLUTE');
    }
    try {
        const stat = fs.statSync(claudePath);
        if (!stat.isFile()) fail('CLAUDE_PATH_NOT_FILE');
        fs.accessSync(claudePath, fs.constants.X_OK);
    } catch (error) {
        if (error.code && error.code.startsWith('CLAUDE_')) throw error;
        fail('CLAUDE_PATH_NOT_EXECUTABLE');
    }
    return claudePath;
}

export function parseBackgroundStart(stdout) {
    const match = BACKGROUND_LINE.exec(String(stdout || ''));
    if (!match) fail('BACKGROUND_START_INVALID');
    return { shortId: match[1], name: match[2].trim() };
}

export function parseAgents(stdout) {
    let parsed;
    try {
        parsed = JSON.parse(String(stdout || ''));
    } catch {
        fail('AGENTS_JSON_INVALID');
    }
    if (!Array.isArray(parsed)) fail('AGENTS_JSON_INVALID');
    return parsed.filter((item) => item && typeof item === 'object');
}

export function selectAgent(agents, { name, shortId } = {}) {
    if (!Array.isArray(agents)) fail('AGENTS_INVALID');
    return agents.find((item) => {
        if (item.kind !== 'background') return false;
        if (shortId !== undefined && item.id !== shortId) return false;
        if (name !== undefined && item.name !== name) return false;
        return true;
    }) || null;
}

export function defaultRun(claudePath, args, { env, cwd, timeout = 30000 } = {}) {
    return spawnSync(claudePath, args, {
        env,
        cwd,
        encoding: 'utf8',
        timeout,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

export function getClaudeVersion({ claudePath, env, cwd, run = defaultRun }) {
    assertClaudePath(claudePath);
    const result = run(claudePath, ['--version'], { env, cwd, timeout: 10000 });
    if (result.status !== 0) fail('CLAUDE_VERSION_FAILED');
    const text = String(result.stdout || result.stderr || '').trim();
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
    if (!match) fail('CLAUDE_VERSION_INVALID');
    return { text, major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function assertClaudeCapabilities({
    claudePath,
    env,
    cwd,
    run = defaultRun,
    extraCapabilities = [],
}) {
    assertClaudePath(claudePath);
    const version = getClaudeVersion({ claudePath, env, cwd, run });
    const tooOld = version.major < 2
        || (version.major === 2 && (version.minor < 1
            || (version.minor === 1 && version.patch < 332)));
    if (tooOld) fail('unsupported_claude_version');
    const help = run(claudePath, ['--help'], { env, cwd, timeout: 10000 });
    if (help.status !== 0) fail('unsupported_claude_version');
    const text = `${help.stdout || ''}\n${help.stderr || ''}`;
    for (const capability of ['--bg', 'attach', 'agents', 'logs', 'stop', ...extraCapabilities]) {
        if (!text.includes(capability)) fail('unsupported_claude_version');
    }
    return version;
}

function startArgs({
    name,
    model,
    settingsPath,
    prompt,
    resumeSessionId,
    forkSession = false,
}) {
    if (typeof name !== 'string' || name.length === 0) fail('TASK_NAME_INVALID');
    if (typeof model !== 'string' || model.length === 0) fail('MODEL_INVALID');
    if (typeof settingsPath !== 'string' || !path.isAbsolute(settingsPath)) {
        fail('SETTINGS_PATH_NOT_ABSOLUTE');
    }
    if (forkSession && (resumeSessionId === null || resumeSessionId === undefined)) {
        fail('FORK_REQUIRES_RESUME');
    }
    const args = [
        '--bg',
        '--name', name,
        '--model', model,
        '--permission-mode', 'manual',
        '--settings', settingsPath,
    ];
    if (resumeSessionId !== null && resumeSessionId !== undefined) {
        if (typeof resumeSessionId !== 'string' || resumeSessionId.length === 0) {
            fail('RESUME_SESSION_INVALID');
        }
        args.push('--resume', resumeSessionId);
    }
    if (forkSession) args.push('--fork-session');
    if (typeof prompt === 'string' && prompt.length > 0) args.push(prompt);
    return args;
}

export function startManagedTask({
    claudePath,
    env,
    cwd,
    name,
    model,
    settingsPath,
    prompt,
    resumeSessionId = null,
    forkSession = false,
    run = defaultRun,
    timeout = 45000,
}) {
    assertClaudePath(claudePath);
    const args = startArgs({
        name, model, settingsPath, prompt, resumeSessionId, forkSession,
    });
    const result = run(claudePath, args, { env, cwd, timeout });
    if (result.status !== 0) {
        const error = new Error('BACKGROUND_START_FAILED');
        error.code = 'BACKGROUND_START_FAILED';
        error.stdout = result.stdout;
        error.stderr = result.stderr;
        throw error;
    }
    return { ...parseBackgroundStart(result.stdout), stdout: result.stdout, stderr: result.stderr };
}

// Async start for the relay/service event loop. The synchronous variant above
// stays for the CLI, where blocking the process is acceptable.
export function startManagedTaskAsync({
    claudePath,
    env,
    cwd,
    name,
    model,
    settingsPath,
    prompt,
    resumeSessionId = null,
    forkSession = false,
    timeout = 45000,
    spawnImpl = spawn,
}) {
    assertClaudePath(claudePath);
    const args = startArgs({
        name, model, settingsPath, prompt, resumeSessionId, forkSession,
    });
    return new Promise((resolve, reject) => {
        const child = spawnImpl(claudePath, args, {
            env, cwd, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(result);
        };
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            const error = new Error('BACKGROUND_START_FAILED');
            error.code = 'BACKGROUND_START_FAILED';
            finish(error);
        }, timeout);
        child.stdout?.on('data', (chunk) => {
            if (stdout.length < 1024 * 1024) stdout += chunk;
        });
        child.stderr?.on('data', (chunk) => {
            if (stderr.length < 1024 * 1024) stderr += chunk;
        });
        child.on('error', (cause) => {
            const error = new Error('BACKGROUND_START_FAILED');
            error.code = 'BACKGROUND_START_FAILED';
            error.cause = cause;
            finish(error);
        });
        child.on('close', (code) => {
            if (code !== 0) {
                const error = new Error('BACKGROUND_START_FAILED');
                error.code = 'BACKGROUND_START_FAILED';
                error.stdout = stdout;
                error.stderr = stderr;
                finish(error);
                return;
            }
            let result;
            try {
                result = { ...parseBackgroundStart(stdout), stdout, stderr };
            } catch (error) {
                finish(error);
                return;
            }
            finish(null, result);
        });
    });
}

export function stopManagedTaskAsync({
    claudePath,
    env,
    cwd,
    shortId,
    timeout = 15000,
    spawnImpl = spawn,
}) {
    assertClaudePath(claudePath);
    if (typeof shortId !== 'string' || !SHORT_ID_RE.test(shortId)) {
        fail('SHORT_ID_INVALID');
    }
    return new Promise((resolve, reject) => {
        const child = spawnImpl(claudePath, ['stop', shortId], {
            env, cwd, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
        };
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            const error = new Error('STOP_FAILED');
            error.code = 'STOP_FAILED';
            finish(error);
        }, timeout);
        child.on('error', () => {
            const error = new Error('STOP_FAILED');
            error.code = 'STOP_FAILED';
            finish(error);
        });
        child.on('close', (code) => {
            if (code !== 0) {
                const error = new Error('STOP_FAILED');
                error.code = 'STOP_FAILED';
                finish(error);
                return;
            }
            finish(null);
        });
    });
}

export function listBackgroundAgents({ claudePath, env, cwd, run = defaultRun }) {
    assertClaudePath(claudePath);
    const result = run(claudePath, ['agents', '--json'], { env, cwd, timeout: 10000 });
    if (result.status !== 0) fail('AGENTS_FAILED');
    return parseAgents(result.stdout);
}

export function waitForAgent({
    claudePath,
    env,
    cwd,
    name,
    shortId,
    run = defaultRun,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs = 15000,
    intervalMs = 100,
}) {
    const deadline = Date.now() + timeoutMs;
    return (async () => {
        while (Date.now() < deadline) {
            const agents = listBackgroundAgents({ claudePath, env, cwd, run });
            const agent = selectAgent(agents, { name, shortId });
            if (agent) return agent;
            await sleep(intervalMs);
        }
        fail('AGENT_NOT_OBSERVED');
    })();
}

export function stopManagedTask({ claudePath, env, cwd, shortId, run = defaultRun }) {
    if (typeof shortId !== 'string' || !SHORT_ID_RE.test(shortId)) fail('SHORT_ID_INVALID');
    const result = run(claudePath, ['stop', shortId], { env, cwd, timeout: 15000 });
    if (result.status !== 0) fail('STOP_FAILED');
    return { stdout: result.stdout, stderr: result.stderr };
}

export function attachArgs(shortId) {
    if (typeof shortId !== 'string' || !SHORT_ID_RE.test(shortId)) fail('SHORT_ID_INVALID');
    return ['attach', shortId];
}
