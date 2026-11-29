#!/usr/bin/env node
// Offline Android unit tests and debug build. No device, ADB, keystore or
// network. Finds a JDK when JAVA_HOME is not exported and uses a local Gradle
// installation instead of a wrapper that may download a distribution.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, 'apps', 'android');

function isJdk(dir) {
    if (!dir) return false;
    const java = path.join(dir, 'bin', 'java');
    try {
        fs.accessSync(java, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function findJdk() {
    const explicit = process.env.JAVA_HOME;
    if (isJdk(explicit)) return explicit;
    const candidates = [];
    const localOpt = path.join(os.homedir(), '.local', 'opt');
    try {
        for (const name of fs.readdirSync(localOpt)) {
            if (/^jdk/i.test(name)) candidates.push(path.join(localOpt, name));
        }
    } catch {}
    for (const base of ['/usr/lib/jvm', '/opt']) {
        try {
            for (const name of fs.readdirSync(base)) {
                if (/jdk|java/i.test(name)) candidates.push(path.join(base, name));
            }
        } catch {}
    }
    candidates.sort().reverse();
    return candidates.find(isJdk) || null;
}

function findSdk() {
    const explicit = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    if (explicit && fs.existsSync(path.join(explicit, 'platform-tools'))) return explicit;
    const candidates = [
        path.join(os.homedir(), '.local', 'opt', 'android-sdk'),
        path.join(os.homedir(), 'Android', 'Sdk'),
        '/opt/android-sdk',
    ];
    return candidates.find((dir) => {
        try {
            return fs.statSync(path.join(dir, 'platform-tools')).isDirectory();
        } catch {
            return false;
        }
    }) || null;
}

function findGradle() {
    if (process.env.MSC_GRADLE_PATH) return process.env.MSC_GRADLE_PATH;
    const localOpt = path.join(os.homedir(), '.local', 'opt');
    const candidates = [];
    try {
        for (const name of fs.readdirSync(localOpt)) {
            if (/^gradle-/i.test(name)) candidates.push(path.join(localOpt, name, 'bin', 'gradle'));
        }
    } catch {}
    candidates.sort().reverse();
    return candidates.find((file) => {
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return true;
        } catch {
            return false;
        }
    }) || null;
}

const javaHome = findJdk();
if (!javaHome) {
    console.error('android-offline FAIL: no JDK found; set JAVA_HOME');
    process.exit(2);
}
const sdk = findSdk();
if (!sdk) {
    console.error('android-offline FAIL: no Android SDK found; set ANDROID_HOME');
    process.exit(2);
}
const gradle = findGradle();
if (!gradle) {
    console.error(
        'android-offline FAIL: no local Gradle found; set MSC_GRADLE_PATH '
        + '(the wrapper may download and is not offline)',
    );
    process.exit(2);
}

const env = {
    ...process.env,
    JAVA_HOME: javaHome,
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    PATH: `${path.join(javaHome, 'bin')}:${process.env.PATH || ''}`,
};
const args = [':app:testDebugUnitTest', ':app:assembleDebug'];
if (process.env.MSC_GRADLE_ONLINE !== '1') args.unshift('--offline');
const result = spawnSync(
    gradle, args,
    { cwd: ANDROID, env, stdio: 'inherit', timeout: 600_000 },
);
if (result.error) {
    console.error(`android-offline FAIL: ${result.error.message}`);
    process.exit(1);
}
if (result.status !== 0) {
    console.error(`android-offline FAIL: gradle exit ${result.status}`);
    process.exit(result.status || 1);
}
console.log(`android-offline PASS: JAVA_HOME=${javaHome} ANDROID_HOME=${sdk} GRADLE=${gradle}`);
