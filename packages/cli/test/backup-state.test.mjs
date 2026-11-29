import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../scripts/backup-state.mjs', import.meta.url));

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msc-backup-'));
    fs.chmodSync(dir, 0o700);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const state = path.join(dir, 'state');
    fs.mkdirSync(state, { mode: 0o700 });
    fs.writeFileSync(path.join(state, 'state.json'), '{"version":1}\n', { mode: 0o600 });
    const out = path.join(dir, 'backup.tgz');
    return { dir, state, out };
}

test('a failed backup keeps the previous archive intact', (t) => {
    const { dir, state, out } = setup(t);
    fs.writeFileSync(out, 'OLD-ARCHIVE', { mode: 0o600 });
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { mode: 0o700 });
    const fakeTar = path.join(bin, 'tar');
    fs.writeFileSync(
        fakeTar,
        '#!/bin/sh\nstat -c %a "$2" > "$MODE_FILE"\nprintf partial > "$2"\nexit 1\n',
        { mode: 0o700 },
    );
    fs.chmodSync(fakeTar, 0o700);
    const modeFile = path.join(dir, 'mode.txt');
    const result = spawnSync(process.execPath, [
        SCRIPT, '--state-dir', state, '--out', out, '--force',
    ], {
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH || ''}`,
            MODE_FILE: modeFile,
        },
    });
    assert.notEqual(result.status, 0);
    assert.equal(fs.readFileSync(out, 'utf8'), 'OLD-ARCHIVE');
    assert.equal(fs.readFileSync(modeFile, 'utf8').trim(), '600');
    assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp-')), false);
});

test('a successful backup replaces the archive atomically', (t) => {
    const { dir, state, out } = setup(t);
    fs.writeFileSync(out, 'OLD-ARCHIVE', { mode: 0o600 });
    const result = spawnSync(process.execPath, [
        SCRIPT, '--state-dir', state, '--out', out, '--force',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(fs.readFileSync(out).toString('utf8'), 'OLD-ARCHIVE');
    const listed = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' });
    assert.equal(listed.status, 0);
    assert.match(listed.stdout, /state\.json/);
    assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp-')), false);
});
