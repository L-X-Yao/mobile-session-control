// Service config for phone task start: default-off whitelist validation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadServiceConfig } from '../src/service.mjs';

const PROVIDER = {
    id: 'fake',
    label: 'Fake',
    model: 'm1-demo',
    effort: 'low',
    transport: 'anthropic-compatible-sse',
};

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-start-config-'));
    fs.chmodSync(dir, 0o700);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const home = path.join(dir, 'home');
    const configDir = path.join(dir, 'claude');
    const project = path.join(dir, 'project');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(configDir, { mode: 0o700 });
    fs.mkdirSync(project, { mode: 0o700 });
    const sdkPath = path.join(dir, 'sdk.mjs');
    fs.writeFileSync(sdkPath, 'export {};\n', { mode: 0o600 });
    const claudePath = path.join(dir, 'claude-bin');
    fs.writeFileSync(claudePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(claudePath, 0o755);
    const phase = path.join(dir, 'phase9.json');
    fs.writeFileSync(phase, '{}\n', { mode: 0o600 });
    const base = {
        mode: 'real',
        port: 0,
        phase9Config: phase,
        stateFile: path.join(dir, 'state.json'),
        native: {
            sdkPath,
            home,
            claudePath,
            profiles: [{
                id: 'desk',
                label: 'Desk',
                configDir,
                defaultModel: 'm1-demo',
            }],
        },
    };
    let index = 0;
    const write = (fields, name = `service-${index += 1}.json`) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `${JSON.stringify({ ...base, ...fields })}\n`, { mode: 0o600 });
        return file;
    };
    return { dir, project, write };
}

test('start-from-phone defaults off and validates its whitelist', (t) => {
    const { project, write } = fixture(t);
    const id = 'proj_main';
    const loaded = loadServiceConfig(write({
        startFromPhone: {
            projects: [{
                id,
                label: 'Main project',
                cwd: project,
                profileId: 'desk',
            }],
        },
    }));
    assert.equal(loaded.startFromPhone.enabled, false);
    assert.equal(loaded.startFromPhone.projects.length, 1);
    assert.equal(loaded.startFromPhone.projects[0].cwd, fs.realpathSync(project));
    assert.equal(loaded.startFromPhone.projects[0].model, 'm1-demo');

    assert.throws(
        () => loadServiceConfig(write({
            startFromPhone: { enabled: true, projects: [] },
        })),
        /SERVICE_START_PROJECTS_EMPTY/,
    );
    assert.throws(
        () => loadServiceConfig(write({
            startFromPhone: {
                projects: [{
                    id, label: 'Main', cwd: project, profileId: 'desk',
                }, {
                    id, label: 'Dup', cwd: project, profileId: 'desk',
                }],
            },
        })),
        /SERVICE_START_PROJECT_INVALID/,
    );
    assert.throws(
        () => loadServiceConfig(write({
            startFromPhone: {
                projects: [{
                    id, label: 'Root', cwd: '/', profileId: 'desk',
                }],
            },
        })),
        /SERVICE_START_CWD_INVALID/,
    );
    assert.throws(
        () => loadServiceConfig(write({
            startFromPhone: {
                projects: [{
                    id, label: 'Main', cwd: project, profileId: 'missing',
                }],
            },
        })),
        /SERVICE_START_PROFILE_INVALID/,
    );
});

test('start-from-phone is rejected in fake mode', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-start-fake-'));
    fs.chmodSync(dir, 0o700);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'service.json');
    fs.writeFileSync(file, `${JSON.stringify({
        mode: 'fake',
        port: 0,
        provider: PROVIDER,
        stateFile: path.join(dir, 'state.json'),
        startFromPhone: { enabled: false, projects: [] },
    })}\n`, { mode: 0o600 });
    assert.throws(() => loadServiceConfig(file), /SERVICE_START_REQUIRES_REAL/);
});
