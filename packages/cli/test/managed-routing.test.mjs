import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CONTEXT_SUFFIX_RE, normalizeTaskRouting, routingEnv,
} from '../src/managed/routing.mjs';

test('task routing accepts a model or alias and applies one suffix', () => {
    assert.deepEqual(normalizeTaskRouting({ model: 'deepseek-flash[1m]' }), {
        model: 'deepseek-flash[1m]',
        alias: null,
        subagentModel: null,
        contextSuffix: null,
    });
    assert.deepEqual(normalizeTaskRouting({
        alias: 'sonnet',
        subagentModel: 'haiku',
        contextSuffix: '[1m]',
    }), {
        model: 'sonnet[1m]',
        alias: 'sonnet',
        subagentModel: 'haiku',
        contextSuffix: '[1m]',
    });
    assert.equal(normalizeTaskRouting({
        model: 'deepseek-flash[1m]', contextSuffix: '[1m]',
    }).model, 'deepseek-flash[1m]');
});

test('task routing rejects conflicts and unsafe values', () => {
    assert.throws(
        () => normalizeTaskRouting({ model: 'm1', alias: 'm2' }),
        (error) => error.code === 'MSC_ROUTING_CONFLICT',
    );
    assert.throws(
        () => normalizeTaskRouting({}),
        (error) => error.code === 'MSC_MODEL_REQUIRED',
    );
    for (const model of ['', '-bad', 'bad\nmodel', 'x'.repeat(129)]) {
        assert.throws(
            () => normalizeTaskRouting({ model }),
            (error) => error.code === 'MSC_ROUTING_MODEL_INVALID',
        );
    }
    assert.throws(
        () => normalizeTaskRouting({ model: 'm1', subagentModel: 'bad value' }),
        (error) => error.code === 'MSC_ROUTING_SUBAGENT_INVALID',
    );
    assert.throws(
        () => normalizeTaskRouting({ model: 'm1', contextSuffix: '1m' }),
        (error) => error.code === 'MSC_ROUTING_SUFFIX_INVALID',
    );
    assert.throws(
        () => normalizeTaskRouting({ model: 'm1[2m]', contextSuffix: '[1m]' }),
        (error) => error.code === 'MSC_ROUTING_SUFFIX_CONFLICT',
    );
    assert.equal(CONTEXT_SUFFIX_RE.test('[1m]'), true);
    assert.equal(CONTEXT_SUFFIX_RE.test('[]'), false);
});

test('task routing only overrides the subagent model in the task environment', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://example.invalid', HOME: '/tmp/home' };
    assert.deepEqual(routingEnv({ subagentModel: null }, env), env);
    assert.deepEqual(routingEnv({ subagentModel: 'haiku' }, env), {
        ...env,
        CLAUDE_CODE_SUBAGENT_MODEL: 'haiku',
    });
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
});

test('msc start applies task routing before spawning Claude', async (t) => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const { trustCwd } = await import('../src/managed/task-root.mjs');
    const CLI = fileURLToPath(new URL('../src/managed/cli.mjs', import.meta.url));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-routing-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const stateHome = path.join(tmp, 'msc');
    const home = path.join(tmp, 'home');
    const config = path.join(tmp, 'config');
    const cwd = path.join(tmp, 'work');
    for (const dir of [stateHome, home, config, cwd]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const profiles = path.join(tmp, 'profiles.json');
    fs.writeFileSync(profiles, JSON.stringify({
        profiles: [{
            id: 'deepseek', label: 'DeepSeek', configDir: config,
            defaultModel: 'deepseek-flash',
        }],
    }), { mode: 0o600 });
    trustCwd(stateHome, 'deepseek', cwd);
    const fake = path.join(tmp, 'claude');
    fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  --version) echo "2.1.332 (Claude Code)";;
  --help) echo "--bg attach agents logs stop";;
  --bg) echo "backgrounded · deadbeef · msc-test";;
esac
`, { mode: 0o700 });
    const env = {
        ...process.env,
        HOME: home,
        XDG_STATE_HOME: tmp,
        MSC_CLAUDE_PATH: fake,
    };
    const run = (args) => new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { env, cwd });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
    const result = await run([
        'start', '--profiles', profiles, '--profile', 'deepseek',
        '--context-suffix', '[1m]', '--subagent-model', 'deepseek-flash',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const started = JSON.parse(result.stdout);
    assert.equal(started.model, 'deepseek-flash[1m]');
    const task = JSON.parse(fs.readFileSync(
        path.join(stateHome, 'tasks', started.taskId, 'task.json'), 'utf8',
    ));
    assert.equal(task.model, 'deepseek-flash[1m]');
    assert.deepEqual(task.routing, {
        alias: null,
        subagentModel: 'deepseek-flash',
        contextSuffix: '[1m]',
    });

    const aliasResult = await run([
        'start', '--profiles', profiles, '--profile', 'deepseek',
        '--alias', 'sonnet',
    ]);
    assert.equal(aliasResult.status, 0, aliasResult.stderr);
    const aliasStarted = JSON.parse(aliasResult.stdout);
    assert.equal(aliasStarted.model, 'sonnet');
    const aliasTask = JSON.parse(fs.readFileSync(
        path.join(stateHome, 'tasks', aliasStarted.taskId, 'task.json'), 'utf8',
    ));
    assert.deepEqual(aliasTask.routing, {
        alias: 'sonnet',
        subagentModel: null,
        contextSuffix: null,
    });
});
