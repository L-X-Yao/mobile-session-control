// Managed input bridge: writes phone messages into a native `claude attach`
// PTY and executes Stop. It never handles provider credentials.
import { spawn } from 'node:child_process';
import { stopManagedTask } from './native-bg.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ptyText(value) {
    // Do not let a message drive the attach TUI with ESC/C0/C1 sequences.
    return String(value)
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export class ManagedInputBridge {
    constructor({
        relay,
        claudePath,
        readyMs = 1500,
        onLog = () => {},
        stopTask = stopManagedTask,
        spawnImpl = spawn,
    }) {
        if (!relay || typeof relay.readManagedInput !== 'function'
            || typeof relay.ackManagedInput !== 'function') {
            throw new Error('MANAGED_INPUT_RELAY_REQUIRED');
        }
        if (typeof claudePath !== 'string' || !claudePath.startsWith('/')) {
            throw new Error('MANAGED_INPUT_CLAUDE_REQUIRED');
        }
        this.relay = relay;
        this.claudePath = claudePath;
        this.readyMs = readyMs;
        this.onLog = onLog;
        this.stopTask = stopTask;
        this.spawnImpl = spawnImpl;
        this.ptys = new Map();
    }

    ensure(task, env) {
        const existing = this.ptys.get(task.taskId);
        if (existing && existing.child.exitCode === null) return existing;
        if (existing) this.ptys.delete(task.taskId);
        const shortId = task.native?.shortId;
        if (!shortId) return null;
        const child = this.spawnImpl('script', ['-qefc', `claude attach ${shortId}`, '/dev/null'], {
            env,
            cwd: task.cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdout.resume();
        child.stderr.resume();
        const entry = {
            child,
            ready: sleep(this.readyMs).then(() => child.exitCode === null),
        };
        child.once('exit', () => {
            const current = this.ptys.get(task.taskId);
            if (current?.child === child) this.ptys.delete(task.taskId);
        });
        this.ptys.set(task.taskId, entry);
        return entry;
    }

    async notify(task, env, text) {
        if (!task?.native?.shortId) return false;
        const pty = this.ensure(task, env);
        if (!pty) return false;
        const ready = await pty.ready;
        if (!ready) return false;
        const cleaned = ptyText(text);
        if (!cleaned) return false;
        pty.child.stdin.write(`${cleaned}\r`);
        return true;
    }

    async pump(task, env) {
        const sessionId = task.relay?.sessionId;
        if (!sessionId) return;
        const input = this.relay.readManagedInput(sessionId);
        if (!input) return;
        const hasCommands = input.commands.some(
            (command) => command.type === 'stop' || command.type === 'question-answer',
        );
        if (input.messages.length === 0 && !hasCommands) return;

        const stop = input.commands.find((command) => command.type === 'stop');
        if (stop) {
            this.kill(task.taskId);
            try {
                this.stopTask({
                    claudePath: this.claudePath,
                    env,
                    cwd: task.cwd,
                    shortId: task.native?.shortId,
                });
            } catch (error) {
                // Do not acknowledge a Stop that did not happen; the command
                // stays pending and is retried on the next scan.
                this.onLog(`managed input stop failed: ${error.code || error.message}`);
                this.relay.failManagedCommand?.(
                    sessionId, stop.seq, error.code || 'STOP_FAILED',
                );
                return;
            }
            this.relay.ackManagedInput(sessionId, {
                messageSeq: input.messageSeq,
                commandSeq: input.commandSeq,
            });
            return;
        }

        const pty = this.ensure(task, env);
        if (!pty) return;
        const ready = await pty.ready;
        if (!ready) {
            this.onLog(`managed input attach not ready: ${task.taskId}`);
            return;
        }
        let messageSeq = input.messages.at(-1)?.seq ?? 0;
        let commandSeq = input.commands.at(-1)?.seq ?? 0;
        for (const message of input.messages) {
            const text = ptyText(message.content);
            if (text) pty.child.stdin.write(`${text}\r`);
        }
        for (const command of input.commands) {
            if (command.type !== 'question-answer') continue;
            const values = Object.values(command.answers || {}).flat();
            for (const value of values) {
                if (typeof value !== 'string') continue;
                const text = ptyText(value);
                if (text) pty.child.stdin.write(`${text}\r`);
            }
        }
        this.relay.ackManagedInput(sessionId, { messageSeq, commandSeq });
    }

    kill(taskId) {
        const entry = this.ptys.get(taskId);
        if (!entry) return;
        this.ptys.delete(taskId);
        try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
    }

    close() {
        for (const taskId of [...this.ptys.keys()]) this.kill(taskId);
    }
}
