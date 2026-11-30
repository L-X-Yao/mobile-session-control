// Loopback relay: pairing, sessions, events, approvals and optional state.
//
// HTTP JSON, loopback-only. This is not the Happy wire protocol and not
// production authentication. The caller supplies the web client directory;
// the relay has no knowledge of the repository layout.
import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import {
    EFFORTS, EVENT_TYPES, LOOPBACK_HOSTS, MAX_ANSWER_CHARS, MAX_PERMISSION_DETAIL_CHARS,
    MAX_RATE_BUCKETS, STATIC_FILES, STATIC_SECURITY_HEADERS, TRANSPORTS, TURN_STATUSES,
} from './relay/constants.mjs';
import {
    bearerToken, isText, parseAfter, parseLimit, readBodyOrRespond, safeEqual, sendJson,
} from './relay/http.mjs';
import {
    STATE_VERSION, encryptState, hydrateSession, loadStateFile, loadStateKeyFile,
    serializeSession,
} from './relay/state.mjs';
import { HookStore, realPath } from './relay/hooks.mjs';
import {
    GroupStore, normalizeGroupTiming, groupPayloadHash, TASK_ID_RE, GROUP_TOKEN_RE,
} from './relay/groups.mjs';


function privatePushHost(host) {
    const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (name === 'localhost' || name.endsWith('.localhost')) return true;
    const version = net.isIP(name);
    if (version === 4) {
        const octets = name.split('.').map(Number);
        return octets[0] === 0 || octets[0] === 10 || octets[0] === 127
            || (octets[0] === 169 && octets[1] === 254)
            || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
            || (octets[0] === 192 && octets[1] === 168);
    }
    if (version === 6) {
        if (name === '::1' || name === '::') return true;
        if (name.startsWith('fc') || name.startsWith('fd')) return true;
        if (name.startsWith('fe8') || name.startsWith('fe9')
            || name.startsWith('fea') || name.startsWith('feb')) return true;
        const mapped = name.startsWith('::ffff:')
            ? name.slice('::ffff:'.length)
            : (name.startsWith('64:ff9b:') ? name.slice('64:ff9b:'.length) : null);
        if (mapped !== null) {
            if (net.isIP(mapped) === 4) return privatePushHost(mapped);
            const groups = mapped.split(':').filter(Boolean);
            if (groups.length >= 2 && groups.slice(-2)
                .every((part) => /^[0-9a-f]{1,4}$/.test(part))) {
                const value = (parseInt(groups.at(-2), 16) * 65536)
                    + parseInt(groups.at(-1), 16);
                return privatePushHost([
                    (value >>> 24) & 255, (value >>> 16) & 255,
                    (value >>> 8) & 255, value & 255,
                ].join('.'));
            }
        }
    }
    return false;
}

function validPushEndpoint(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
    let url;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    if (url.username || url.password) return false;
    const testLoopback = process.env.MSC_PUSH_TEST_LOOPBACK === '1'
        && url.protocol === 'http:'
        && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    if (url.protocol !== 'https:' && !testLoopback) return false;
    if (!testLoopback && privatePushHost(url.hostname)) return false;
    return true;
}

async function resolveSafePushEndpoint(value) {
    if (!validPushEndpoint(value)) return false;
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) return true;
    let addresses;
    try {
        addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
        return false;
    }
    if (addresses.length === 0) return false;
    return addresses.every((entry) => !privatePushHost(entry.address));
}

function validateProvider(provider) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
        return 'provider_required';
    }
    if (!isText(provider.id, 64)) return 'invalid_provider_id';
    if (!isText(provider.model, 128)) return 'invalid_provider_model';
    if (!EFFORTS.has(provider.effort)) return 'invalid_provider_effort';
    if (!TRANSPORTS.has(provider.transport)) return 'invalid_provider_transport';
    return null;
}

function validQuestions(questions) {
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4) return false;
    const seen = new Set();
    for (const question of questions) {
        if (!question || typeof question !== 'object' || Array.isArray(question)) return false;
        if (!isText(question.question, 500)) return false;
        if (seen.has(question.question)) return false;
        seen.add(question.question);
        if (typeof question.header !== 'string' || question.header.length > 12) return false;
        if (typeof question.multiSelect !== 'boolean') return false;
        if (question.allowText !== undefined && typeof question.allowText !== 'boolean') {
            return false;
        }
        if (!Array.isArray(question.options) || question.options.length < 2
            || question.options.length > 4) return false;
        for (const option of question.options) {
            if (!option || typeof option !== 'object' || Array.isArray(option)) return false;
            if (!isText(option.label, 100)) return false;
            if (option.description !== undefined
                && (typeof option.description !== 'string'
                    || option.description.length > 500)) return false;
        }
    }
    return true;
}

const MAX_USAGE_TOKENS = 1_000_000_000_000;
const MAX_HISTORY_QUERY_CHARS = 128;
const MAX_HISTORY_ITEMS = 100;
const MAX_HISTORY_MATCHES = 5;
const MAX_HISTORY_SCAN_SESSIONS = 200;
const MAX_HISTORY_QUERY_SESSIONS = 1000;
const MAX_HISTORY_SCAN_RECORDS = 2000;
const MAX_HISTORY_DETAIL_RECORDS = 200;
const MAX_HISTORY_TEXT_CHARS = 2000;
const START_PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const MAX_START_PROJECTS = 32;
const MAX_START_GOAL_CHARS = 2000;

function normalizeTaskStart(taskStart) {
    if (taskStart === null || taskStart === undefined) {
        return { enabled: false, projects: [], start: null };
    }
    if (typeof taskStart !== 'object' || Array.isArray(taskStart)
        || typeof taskStart.enabled !== 'boolean'
        || !Array.isArray(taskStart.projects)
        || taskStart.projects.length > MAX_START_PROJECTS) {
        throw new Error('INVALID_TASK_START');
    }
    const projects = [];
    const ids = new Set();
    for (const project of taskStart.projects) {
        if (!project || typeof project !== 'object' || Array.isArray(project)
            || typeof project.id !== 'string' || !START_PROJECT_ID_RE.test(project.id)
            || typeof project.label !== 'string' || project.label.length === 0
            || project.label.length > 64 || ids.has(project.id)) {
            throw new Error('INVALID_TASK_START');
        }
        ids.add(project.id);
        projects.push({ id: project.id, label: project.label });
    }
    if (taskStart.enabled && typeof taskStart.start !== 'function') {
        throw new Error('INVALID_TASK_START');
    }
    return {
        enabled: taskStart.enabled,
        projects,
        start: typeof taskStart.start === 'function' ? taskStart.start : null,
    };
}

function validStartGoal(value) {
    if (typeof value !== 'string') return null;
    const goal = value.trim();
    if (goal.length === 0 || goal.length > MAX_START_GOAL_CHARS) return null;
    if (goal.startsWith('-')) return null;
    for (const ch of goal) {
        if (ch === '\n' || ch === '\t') continue;
        if (ch.codePointAt(0) < 0x20 || ch.codePointAt(0) === 0x7f) return null;
    }
    return goal;
}
const USAGE_FIELDS = [
    'inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens',
];

function validUsage(usage) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
    const keys = Object.keys(usage);
    if (keys.length === 0 || keys.length > USAGE_FIELDS.length) return false;
    for (const key of keys) {
        if (!USAGE_FIELDS.includes(key)) return false;
        if (!Number.isSafeInteger(usage[key]) || usage[key] < 0
            || usage[key] > MAX_USAGE_TOKENS) return false;
    }
    return true;
}

function emptyUsage() {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        calls: 0,
    };
}

function safeAdd(a, b) {
    const sum = (a || 0) + (b || 0);
    return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function addUsage(target, usage) {
    for (const field of USAGE_FIELDS) {
        target[field] = safeAdd(target[field], usage[field]);
    }
    target.calls = safeAdd(target.calls, 1);
    return target;
}

function usageCost(usage, price) {
    const perMillion = (usage.inputTokens || 0) * (price.inputPerMTok || 0)
        + (usage.outputTokens || 0) * (price.outputPerMTok || 0)
        + (usage.cacheReadInputTokens || 0) * (price.cacheReadPerMTok || 0)
        + (usage.cacheCreationInputTokens || 0) * (price.cacheWritePerMTok || 0);
    return perMillion / 1_000_000;
}

function normalizePricing(pricing) {
    if (pricing === null || pricing === undefined) return null;
    if (typeof pricing !== 'object' || Array.isArray(pricing)) throw new Error('INVALID_PRICING');
    const normalized = Object.create(null);
    for (const [model, price] of Object.entries(pricing)) {
        if (!isText(model, 128) || !price || typeof price !== 'object'
            || Array.isArray(price)) {
            throw new Error('INVALID_PRICING');
        }
        const entry = {};
        let any = false;
        for (const field of ['inputPerMTok', 'outputPerMTok',
            'cacheReadPerMTok', 'cacheWritePerMTok']) {
            if (price[field] === undefined) continue;
            if (typeof price[field] !== 'number' || !Number.isFinite(price[field])
                || price[field] < 0 || price[field] > 1_000_000) {
                throw new Error('INVALID_PRICING');
            }
            entry[field] = price[field];
            any = true;
        }
        if (!any) throw new Error('INVALID_PRICING');
        normalized[model] = entry;
    }
    return normalized;
}

function validateEvent(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'event_required';
    if (!EVENT_TYPES.has(body.type)) return 'invalid_event_type';
    if (body.eventId !== undefined && !isText(body.eventId, 128)) return 'invalid_event_id';
    if (body.type === 'question-request') {
        if (!isText(body.requestId, 128) || !validQuestions(body.questions)) {
            return 'invalid_question_request';
        }
    }
    if (body.type === 'permission-request') {
        if (!isText(body.requestId, 128) || !isText(body.tool, 64)) {
            return 'invalid_permission_request';
        }
        if (body.detail !== undefined) {
            if (typeof body.detail !== 'string' || body.detail.length === 0
                || body.detail.length > MAX_PERMISSION_DETAIL_CHARS) {
                return 'invalid_permission_request';
            }
        }
        if (body.detailTruncated !== undefined && typeof body.detailTruncated !== 'boolean') {
            return 'invalid_permission_request';
        }
        if (body.detailRedacted !== undefined && typeof body.detailRedacted !== 'boolean') {
            return 'invalid_permission_request';
        }
    }
    if (body.type === 'assistant-message') {
        if (typeof body.content !== 'string' || body.content.length === 0
            || body.content.length > 100000) {
            return 'invalid_event_content';
        }
        if (body.model !== undefined && !isText(body.model, 128)) return 'invalid_event_model';
        if (body.usage !== undefined && !validUsage(body.usage)) {
            return 'invalid_event_usage';
        }
    }
    if (body.type === 'assistant-usage') {
        if (body.usage === undefined || !validUsage(body.usage)) {
            return 'invalid_event_usage';
        }
        if (body.model !== undefined && !isText(body.model, 128)) return 'invalid_event_model';
        if (body.content !== undefined) return 'invalid_event_content';
    }
    if (body.type === 'turn-end') {
        if (!TURN_STATUSES.has(body.status)) return 'invalid_turn_status';
        if (body.error !== undefined
            && (typeof body.error !== 'string' || body.error.length > 200)) {
            return 'invalid_turn_error';
        }
        if (body.model !== undefined && !isText(body.model, 128)) return 'invalid_event_model';
        if (body.usage !== undefined && !validUsage(body.usage)) {
            return 'invalid_event_usage';
        }
    }
    return null;
}

function validAnswerValue(value, question) {
    if (typeof value !== 'string' || value.length === 0) return false;
    if (question.options.some((option) => option.label === value)) return true;
    // AskUserQuestion always offers a free-text "Other" choice upstream. The
    // relay accepts typed text only when the worker marked the question with
    // allowText, and bounds it like any other user message.
    return question.allowText === true && value.trim().length > 0
        && value.length <= MAX_ANSWER_CHARS;
}

function answersMatchQuestions(answers, questions) {
    if (!Array.isArray(questions)) return false;
    const keys = Object.keys(answers);
    if (keys.length !== questions.length) return false;
    for (const question of questions) {
        const value = answers[question.question];
        const values = Array.isArray(value) ? value : [value];
        if (values.length === 0) return false;
        if (!question.multiSelect && values.length !== 1) return false;
        if (!values.every((candidate) => validAnswerValue(candidate, question))) {
            return false;
        }
    }
    return true;
}

function validateCommand(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'command_required';
    if (body.type === 'permission-decision') {
        if (!isText(body.requestId, 128)) return 'invalid_command_request_id';
        if (body.decision !== 'allow' && body.decision !== 'allow_once'
            && body.decision !== 'deny') {
            return 'invalid_command_decision';
        }
        if (body.nonce !== undefined && !isText(body.nonce, 128)) {
            return 'invalid_command_decision';
        }
        if (body.actionFingerprint !== undefined && !isText(body.actionFingerprint, 200)) {
            return 'invalid_command_decision';
        }
        if (body.reason !== undefined && !isText(body.reason, 500)) {
            return 'invalid_command_decision';
        }
        return null;
    }
    if (body.type === 'question-answer') {
        if (!isText(body.requestId, 128)) return 'invalid_command_request_id';
        if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) {
            return 'invalid_command_answers';
        }
        const entries = Object.entries(body.answers);
        if (entries.length < 1 || entries.length > 4) return 'invalid_command_answers';
        for (const [question, value] of entries) {
            if (typeof question !== 'string' || question.length === 0
                || question.length > 500) return 'invalid_command_answers';
            const values = Array.isArray(value) ? value : [value];
            if (values.length < 1 || values.length > 4) return 'invalid_command_answers';
            if (!values.every((label) => typeof label === 'string'
                && label.length > 0 && label.length <= MAX_ANSWER_CHARS)) {
                return 'invalid_command_answers';
            }
        }
        return null;
    }
    if (body.type === 'handoff') {
        if (!isText(body.requestId, 128)) return 'invalid_command_request_id';
        return null;
    }
    if (body.type === 'stop') return null;
    return 'invalid_command_type';
}

function stableString(value) {
    if (Array.isArray(value)) return `[${value.map(stableString).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .map((key) => `${JSON.stringify(key)}:${stableString(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function bodyHash(body) {
    const copy = { ...body };
    delete copy.commandId;
    return crypto.createHash('sha256').update(stableString(copy), 'utf8').digest('hex');
}

const MANAGED_ENVELOPE_TYPES = new Set([
    'message', 'permission-decision', 'question-answer', 'stop', 'control', 'handoff',
]);

function parseManagedEnvelope(body, allowedTypes) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { error: 'invalid_command_envelope' };
    }
    if (!isText(body.commandId, 128)) return { error: 'invalid_command_id' };
    if (!isText(body.relaySessionId, 128)) return { error: 'invalid_relay_session_id' };
    if (!MANAGED_ENVELOPE_TYPES.has(body.type) || !allowedTypes.includes(body.type)) {
        return { error: 'invalid_command_type' };
    }
    if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
        return { error: 'invalid_command_payload' };
    }
    if (body.expectedRevision !== undefined && !Number.isSafeInteger(body.expectedRevision)) {
        return { error: 'invalid_control_revision' };
    }
    if (body.clientSentAt !== undefined && !isText(body.clientSentAt, 64)) {
        return { error: 'invalid_client_sent_at' };
    }
    return {
        envelope: body,
        flat: {
            ...body.payload,
            type: body.type,
            commandId: body.commandId,
            expectedRevision: body.expectedRevision,
        },
    };
}

function routeParts(pathname) {
    return pathname.split('/').filter(Boolean);
}

function normalizeProviderCatalog(providers) {
    if (!Array.isArray(providers)) throw new Error('INVALID_PROVIDER_CATALOG');
    return providers.map((provider) => {
        if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
            throw new Error('INVALID_PROVIDER_CATALOG_ENTRY');
        }
        if (!isText(provider.id, 64) || !isText(provider.label, 64)
            || !isText(provider.model, 128) || !isText(provider.effort, 16)
            || !isText(provider.transport, 64)) {
            throw new Error('INVALID_PROVIDER_CATALOG_ENTRY');
        }
        return {
            id: provider.id,
            label: provider.label,
            model: provider.model,
            effort: provider.effort,
            transport: provider.transport,
            enabled: provider.enabled !== false,
        };
    });
}


export async function createRelay({
    port = 0,
    host = '127.0.0.1',
    pairingCode = null,
    pairToken = null,
    managerToken = null,
    providers = [],
    maxClosedSessions = 100,
    maxEventsPerSession = 5000,
    persistDelayMs = 0,
    webDir = null,
    stateFile = null,
    stateKeyFile = null,
    onPairingChanged = null,
    tokenTtlMs = 0,
    hookTtlMs = 15 * 60 * 1000,
    groupParentWindowMs = 90_000,
    groupUserWindowMs = 900_000,
    groupTotalTtlMs = 990_000,
    groupBurstLimit = 20,
    groupBurstWindowMs = 10 * 60 * 1000,
    groupQuietMs = 10 * 60 * 1000,
    onGroupParentPending = null,
    pushQuietHours = null,
    pushPerTaskIntervalMs = 0,
    pushEndpointTtlMs = 30 * 24 * 60 * 60 * 1000,
    taskStart = null,
    pricing = null,
    rateLimit = 0,
    rateLimitWindowMs = 1000,
} = {}) {
    if (!LOOPBACK_HOSTS.has(host)) throw new Error('LOOPBACK_ONLY');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('INVALID_PORT');
    if (stateFile !== null && (typeof stateFile !== 'string' || !path.isAbsolute(stateFile))) {
        throw new Error('INVALID_STATE_FILE');
    }
    if (stateKeyFile !== null
        && (typeof stateKeyFile !== 'string' || !path.isAbsolute(stateKeyFile))) {
        throw new Error('INVALID_STATE_KEY_FILE');
    }
    if (stateKeyFile !== null && stateFile === null) throw new Error('STATE_KEY_WITHOUT_STATE');
    if (onPairingChanged !== null && typeof onPairingChanged !== 'function') {
        throw new Error('INVALID_ON_PAIRING_CHANGED');
    }
    if (!Number.isInteger(tokenTtlMs) || tokenTtlMs < 0) throw new Error('INVALID_TOKEN_TTL');
    if (!Number.isInteger(hookTtlMs) || hookTtlMs <= 0) throw new Error('INVALID_HOOK_TTL');
    for (const [value, name] of [
        [groupParentWindowMs, 'INVALID_GROUP_PARENT_WINDOW'],
        [groupUserWindowMs, 'INVALID_GROUP_USER_WINDOW'],
        [groupTotalTtlMs, 'INVALID_GROUP_TTL'],
        [groupBurstLimit, 'INVALID_GROUP_BURST_LIMIT'],
        [groupBurstWindowMs, 'INVALID_GROUP_BURST_WINDOW'],
        [groupQuietMs, 'INVALID_GROUP_QUIET_WINDOW'],
    ]) {
        if (!Number.isSafeInteger(value) || value <= 0) throw new Error(name);
    }
    if (groupParentWindowMs + groupUserWindowMs !== groupTotalTtlMs) {
        throw new Error('INVALID_GROUP_TIMING');
    }
    if (onGroupParentPending !== null && typeof onGroupParentPending !== 'function') {
        throw new Error('INVALID_GROUP_PARENT_CALLBACK');
    }
    if (pushQuietHours !== null) {
        if (typeof pushQuietHours !== 'object' || Array.isArray(pushQuietHours)
            || !Number.isInteger(pushQuietHours.startHour)
            || !Number.isInteger(pushQuietHours.endHour)
            || pushQuietHours.startHour < 0 || pushQuietHours.startHour > 23
            || pushQuietHours.endHour < 0 || pushQuietHours.endHour > 23
            || pushQuietHours.startHour === pushQuietHours.endHour) {
            throw new Error('INVALID_PUSH_QUIET_HOURS');
        }
    }
    if (!Number.isSafeInteger(pushPerTaskIntervalMs) || pushPerTaskIntervalMs < 0) {
        throw new Error('INVALID_PUSH_INTERVAL');
    }
    if (!Number.isSafeInteger(pushEndpointTtlMs) || pushEndpointTtlMs < 0
        || pushEndpointTtlMs > 365 * 24 * 60 * 60 * 1000) {
        throw new Error('INVALID_PUSH_ENDPOINT_TTL');
    }
    const startConfig = normalizeTaskStart(taskStart);
    const priceTable = normalizePricing(pricing);
    if (!Number.isInteger(rateLimit) || rateLimit < 0) throw new Error('INVALID_RATE_LIMIT');
    if (!Number.isInteger(rateLimitWindowMs) || rateLimitWindowMs < 1) {
        throw new Error('INVALID_RATE_LIMIT_WINDOW');
    }
    const stateKey = stateKeyFile ? loadStateKeyFile(stateKeyFile) : null;
    const state = stateFile ? loadStateFile(stateFile, stateKey) : null;
    if (state) {
        if ((pairingCode !== null && pairingCode !== state.pairingCode)
            || (pairToken !== null && pairToken !== state.pairToken)
            || (managerToken !== null && managerToken !== state.managerToken)) {
            throw new Error('STATE_TOKEN_CONFLICT');
        }
    }
    let code = state?.pairingCode ?? pairingCode ?? crypto.randomBytes(4).toString('hex');
    let pair = state?.pairToken ?? pairToken ?? crypto.randomBytes(24).toString('hex');
    const manager = state?.managerToken ?? managerToken ?? crypto.randomBytes(24).toString('hex');
    const startedAt = Date.now();
    const startedMono = performance.now();
    let pairIssuedAt = Number.isFinite(state?.pairIssuedAt) ? state.pairIssuedAt : startedAt;
    const managerIssuedAt = Number.isFinite(state?.managerIssuedAt)
        ? state.managerIssuedAt : startedAt;
    if (typeof code !== 'string' || code.length < 4) throw new Error('INVALID_PAIRING_CODE');
    if (typeof pair !== 'string' || pair.length < 16) throw new Error('INVALID_PAIR_TOKEN');
    if (typeof manager !== 'string' || manager.length < 16) {
        throw new Error('INVALID_MANAGER_TOKEN');
    }
    if (safeEqual(pair, manager)) throw new Error('PAIR_MANAGER_TOKEN_COLLISION');
    if (!Number.isInteger(maxClosedSessions) || maxClosedSessions < 0
        || maxClosedSessions > 1000) throw new Error('INVALID_MAX_CLOSED_SESSIONS');
    if (!Number.isInteger(maxEventsPerSession) || maxEventsPerSession < 0
        || maxEventsPerSession > 1000000) throw new Error('INVALID_MAX_EVENTS');
    if (!Number.isInteger(persistDelayMs) || persistDelayMs < 0
        || persistDelayMs > 5000) throw new Error('INVALID_PERSIST_DELAY');
    if (webDir !== null && (typeof webDir !== 'string' || !path.isAbsolute(webDir))) {
        throw new Error('INVALID_WEB_DIR');
    }
    // A function lets the durable service expose a native catalog that changes
    // without restarting the relay. An array keeps the fixed-catalog behavior.
    const providerSource = typeof providers === 'function' ? providers : () => providers;
    // Validate the initial catalog before listening.
    normalizeProviderCatalog(providerSource());
    const sessions = new Map();
    const tokens = new Map();
    const hookStore = new HookStore({ ttlMs: hookTtlMs });
    if (state?.hooks) hookStore.load(state.hooks);
    const groupStore = new GroupStore({
        timing: {
            hookTimeoutMs: groupTotalTtlMs + 210_000,
            parentWindowMs: groupParentWindowMs,
            userWindowMs: groupUserWindowMs,
            totalTtlMs: groupTotalTtlMs,
        },
        burstLimit: groupBurstLimit,
        burstWindowMs: groupBurstWindowMs,
        quietMs: groupQuietMs,
    });
    if (state?.groups) groupStore.load(state.groups);
    let groupTimer = null;
    const groupUserTimeouts = [];
    for (const entry of Array.isArray(state?.groupUserTimeouts)
        ? state.groupUserTimeouts : []) {
        if (entry && typeof entry.sessionId === 'string'
            && typeof entry.taskId === 'string' && typeof entry.requestId === 'string') {
            groupUserTimeouts.push({
                sessionId: entry.sessionId,
                taskId: entry.taskId,
                requestId: entry.requestId,
            });
        }
    }
    const pendingGroupExecutions = new Map();
    hookStore.setGroupHooks({
        groupForSession: (sessionId) => {
            const group = groupStore.findByChildSession(sessionId);
            if (!group) return null;
            const child = sessions.get(sessionId);
            const parent = sessions.get(group.parentSessionId);
            const parentReal = parent && typeof parent.managedCwd === 'string'
                ? groupReal(parent.managedCwd) : null;
            const rootReal = groupReal(group.projectRoot);
            const parentRootOk = Boolean(parentReal && rootReal && parentReal === rootReal);
            const invalid = !child || child.kind !== 'managed' || child.closedAt
                || typeof child.managedCwd !== 'string'
                || !groupPathInside(group.projectRoot, child.managedCwd)
                || !parent || parent.kind !== 'managed'
                || !parentRootOk;
            const parentAvailable = Boolean(parent && !parent.closedAt
                && parent.managedState !== 'stopped' && parent.managedState !== 'failed');
            return {
                groupId: group.groupId,
                state: group.state,
                invalid,
                timing: group.timing,
                parentTaskId: group.parentTaskId,
                parentSessionId: group.parentSessionId,
                parentAvailable,
            };
        },
        noteGroupRequest: (groupId) => groupStore.noteRequest(groupId),
        clearGroupBurst: (groupId) => groupStore.clearBurst(groupId),
        onTransition: handleGroupTransition,
    });
    const rateBuckets = new Map();
    let pairingConsumed = Boolean(state?.pairingConsumed);
    // endpoint -> last registration time. Older snapshots stored a plain
    // string array; treat those as registered at startup so they age out.
    const pushEndpoints = new Map();
    for (const entry of Array.isArray(state?.pushEndpoints) ? state.pushEndpoints : []) {
        if (typeof entry === 'string' && validPushEndpoint(entry)) {
            pushEndpoints.set(entry, startedAt);
        } else if (entry && typeof entry === 'object' && validPushEndpoint(entry.endpoint)
            && Number.isFinite(entry.at)) {
            pushEndpoints.set(entry.endpoint, entry.at);
        }
    }

    function prunePushEndpoints(now = Date.now()) {
        if (pushEndpointTtlMs <= 0) return false;
        let changed = false;
        for (const [endpoint, at] of pushEndpoints) {
            if (now - at > pushEndpointTtlMs) {
                pushEndpoints.delete(endpoint);
                changed = true;
            }
        }
        return changed;
    }
    prunePushEndpoints(startedAt);
    tokens.set(pair, { role: 'pair', issuedAt: pairIssuedAt });
    tokens.set(manager, { role: 'manager', issuedAt: managerIssuedAt });

    function tokenEntry(token) {
        if (typeof token !== 'string') return null;
        const entry = tokens.get(token);
        if (!entry) return null;
        // The manager token is an internal daemon credential, not a browser
        // token. It has no renewal path, so a TTL would break the service at
        // the first expiry. Device and session tokens keep the TTL.
        if (tokenTtlMs > 0 && entry.role !== 'manager'
            && Date.now() - entry.issuedAt > tokenTtlMs) {
            return { ...entry, expired: true };
        }
        return entry;
    }

    function sendAuthError(res, entry, roles) {
        if (!entry) {
            sendJson(res, 401, { error: 'unauthorized' });
            return false;
        }
        if (entry.expired) {
            sendJson(res, 401, { error: 'token_expired' });
            return false;
        }
        if (roles && !roles.includes(entry.role)) {
            sendJson(res, 403, { error: 'forbidden' });
            return false;
        }
        return true;
    }

    function rateLimited(req, token) {
        if (rateLimit <= 0) return false;
        // Only a known token gets its own bucket. An arbitrary Authorization
        // string must not create a fresh bucket, or rotating headers would
        // bypass the address limit.
        const key = typeof token === 'string' && tokens.has(token)
            ? token : (req.socket.remoteAddress || 'unknown');
        // Rate windows are in-memory only; a monotonic clock keeps them stable
        // when the host wall clock is stepped (as WSL2 does on this machine).
        const at = performance.now();
        let bucket = rateBuckets.get(key);
        if (!bucket || at - bucket.start >= rateLimitWindowMs) {
            bucket = { start: at, count: 0 };
            rateBuckets.set(key, bucket);
        }
        bucket.count += 1;
        if (rateBuckets.size > MAX_RATE_BUCKETS) {
            for (const [candidate, value] of rateBuckets) {
                if (at - value.start >= rateLimitWindowMs) rateBuckets.delete(candidate);
            }
            // Still over the cap: drop the oldest live buckets so the map
            // stays bounded even under a burst of valid tokens.
            while (rateBuckets.size > MAX_RATE_BUCKETS) {
                const oldest = rateBuckets.keys().next().value;
                rateBuckets.delete(oldest);
            }
        }
        return bucket.count > rateLimit;
    }

    // Streamed events arrive in bursts; debounce their snapshot writes while
    // keeping infrequent security-relevant changes synchronous. close()
    // flushes any pending write.
    let persistTimer = null;
    let lastPersistError = null;
    let persistErrors = 0;
    function flushPersist() {
        persistTimer = null;
        try {
            persist();
            lastPersistError = null;
        } catch (error) {
            // A failed background write must not crash the relay. Keep the
            // state dirty; the next change or close() retries the snapshot.
            lastPersistError = error;
            persistErrors += 1;
        }
    }

    function schedulePersist() {
        if (!stateFile) return;
        if (persistDelayMs === 0) {
            persist();
            return;
        }
        if (persistTimer) return;
        persistTimer = setTimeout(flushPersist, persistDelayMs);
        persistTimer.unref?.();
    }

    function persist() {
        if (!stateFile) return;
        const data = {
            version: STATE_VERSION,
            pairingCode: code,
            pairingConsumed,
            pairToken: pair,
            managerToken: manager,
            pairIssuedAt,
            managerIssuedAt,
            pushEndpoints: [...pushEndpoints.entries()].map(([endpoint, at]) => ({
                endpoint, at,
            })),
            sessions: [...sessions.values()].map(serializeSession),
            hooks: hookStore.serialize(),
            groups: groupStore.serialize(),
            groupUserTimeouts: groupUserTimeouts.map((entry) => ({ ...entry })),
        };
        const serialized = stateKey ? encryptState(data, stateKey) : data;
        fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
        const tmp = `${stateFile}.tmp`;
        try { fs.unlinkSync(tmp); } catch { /* absent */ }
        fs.writeFileSync(tmp, `${JSON.stringify(serialized)}\n`, { mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, stateFile);
    }

    function evictClosedSessions() {
        const closed = [...sessions.entries()].filter(([, session]) => session.closedAt);
        const excess = closed.length - maxClosedSessions;
        let evicted = false;
        for (const [id, session] of closed.slice(0, Math.max(0, excess))) {
            sessions.delete(id);
            tokens.delete(session.clientToken);
            tokens.delete(session.workerToken);
            evicted = true;
        }
        return evicted;
    }

    for (const raw of state?.sessions ?? []) {
        const session = hydrateSession(raw);
        sessions.set(session.id, session);
        const legacyIssuedAt = Number.isFinite(session.tokenIssuedAt)
            ? session.tokenIssuedAt : startedAt;
        session.clientTokenIssuedAt = Number.isFinite(session.clientTokenIssuedAt)
            ? session.clientTokenIssuedAt : legacyIssuedAt;
        session.workerTokenIssuedAt = Number.isFinite(session.workerTokenIssuedAt)
            ? session.workerTokenIssuedAt : legacyIssuedAt;
        if (session.clientToken) {
            tokens.set(session.clientToken, {
                role: 'client', sessionId: session.id, issuedAt: session.clientTokenIssuedAt,
            });
        }
        if (session.workerToken) {
            tokens.set(session.workerToken, {
                role: 'worker', sessionId: session.id, issuedAt: session.workerTokenIssuedAt,
            });
        }
    }
    if (evictClosedSessions()) persist();

    function inQuietHours(now = new Date()) {
        if (pushQuietHours === null) return false;
        const hour = now.getHours();
        const { startHour, endHour } = pushQuietHours;
        if (startHour < endHour) return hour >= startHour && hour < endHour;
        return hour >= startHour || hour < endHour;
    }

    const lastPushBySession = new Map();

    function notifyPush(payload) {
        if (prunePushEndpoints()) schedulePersist();
        if (pushEndpoints.size === 0) return;
        // Quiet hours and the per-task floor suppress pushes only; the card
        // stays in the inbox and is visible on the next refresh.
        if (inQuietHours()) return;
        if (payload.type === 'approval' && pushPerTaskIntervalMs > 0
            && typeof payload.sessionId === 'string') {
            const last = lastPushBySession.get(payload.sessionId) || 0;
            if (Date.now() - last < pushPerTaskIntervalMs) return;
            lastPushBySession.set(payload.sessionId, Date.now());
            if (lastPushBySession.size > 500) {
                lastPushBySession.delete(lastPushBySession.keys().next().value);
            }
        }
        const body = JSON.stringify(payload);
        for (const endpoint of pushEndpoints.keys()) {
            void resolveSafePushEndpoint(endpoint).then((safe) => {
                if (!safe) return;
                return fetch(endpoint, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body,
                    redirect: 'error',
                    signal: AbortSignal.timeout(5000),
                }).catch(() => {
                    // Push delivery is best effort and must not fail the turn.
                });
            }).catch(() => {});
        }
    }

    async function handle(req, res) {
        const url = new URL(req.url, 'http://127.0.0.1');
        const parts = routeParts(url.pathname);

        if (webDir !== null && req.method === 'GET' && STATIC_FILES.has(url.pathname)) {
            const entry = STATIC_FILES.get(url.pathname);
            try {
                const body = fs.readFileSync(path.join(webDir, entry.file));
                res.writeHead(200, {
                    'content-type': entry.type,
                    'content-length': body.length,
                    'cache-control': 'no-store',
                    ...STATIC_SECURITY_HEADERS,
                });
                res.end(body);
            } catch {
                sendJson(res, 404, { error: 'not_found' });
            }
            return;
        }

        if (req.method === 'GET' && parts.length === 2
            && parts[0] === 'v1' && parts[1] === 'health') {
            sendJson(res, 200, { status: 'ok', loopback: true });
            return;
        }

        if (req.method === 'GET' && parts.length === 2
            && parts[0] === 'v1' && parts[1] === 'metrics') {
            // Loopback monitoring only; counts and uptime, never tokens or
            // message content. Like /v1/health, it bypasses token auth.
            const open = [...sessions.values()].filter((session) => !session.closedAt).length;
            const eventCount = [...sessions.values()]
                .reduce((sum, session) => sum + session.events.length, 0);
            const now = Date.now();
            const activeTokens = [...tokens.values()].filter((entry) => tokenTtlMs === 0
                || now - entry.issuedAt <= tokenTtlMs).length;
            const lines = [
                '# HELP msc_up Relay process is up.',
                '# TYPE msc_up gauge',
                'msc_up 1',
                '# HELP msc_uptime_seconds Relay uptime in seconds.',
                '# TYPE msc_uptime_seconds gauge',
                `msc_uptime_seconds ${((performance.now() - startedMono) / 1000).toFixed(3)}`,
                '# HELP msc_sessions_open Open sessions.',
                '# TYPE msc_sessions_open gauge',
                `msc_sessions_open ${open}`,
                '# HELP msc_sessions_closed Closed sessions retained in memory.',
                '# TYPE msc_sessions_closed gauge',
                `msc_sessions_closed ${sessions.size - open}`,
                '# HELP msc_events_total Events retained in memory.',
                '# TYPE msc_events_total gauge',
                `msc_events_total ${eventCount}`,
                '# HELP msc_tokens_active Active tokens, including the manager token.',
                '# TYPE msc_tokens_active gauge',
                `msc_tokens_active ${activeTokens}`,
                '# HELP msc_persist_errors_total Failed background state writes.',
                '# TYPE msc_persist_errors_total counter',
                `msc_persist_errors_total ${persistErrors}`,
                '# HELP msc_persist_last_error Whether the last background write failed.',
                '# TYPE msc_persist_last_error gauge',
                `msc_persist_last_error ${lastPersistError ? 1 : 0}`,
                '',
            ];
            res.writeHead(200, {
                'content-type': 'text/plain; version=0.0.4; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(lines.join('\n'));
            return;
        }

        if (url.pathname.startsWith('/v1/') && rateLimited(req, bearerToken(req))) {
            const retryAfter = Math.max(1, Math.ceil(rateLimitWindowMs / 1000));
            sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(retryAfter) });
            return;
        }

        if (req.method === 'POST' && parts.length === 2
            && parts[0] === 'v1' && parts[1] === 'pair') {
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (pairingConsumed || !safeEqual(body.code, code)) {
                sendJson(res, 401, { error: 'invalid_pairing_code' });
                return;
            }
            pairingConsumed = true;
            persist();
            try {
                if (typeof onPairingChanged === 'function') onPairingChanged();
            } catch {
                // Refreshing a local pairing file must not fail a consumed code.
            }
            sendJson(res, 200, { token: pair, tokenTtlMs });
            return;
        }

        if (req.method === 'POST' && parts.length === 3
            && parts[0] === 'v1' && parts[1] === 'tokens' && parts[2] === 'renew') {
            const oldToken = bearerToken(req);
            const entry = tokenEntry(oldToken);
            if (!sendAuthError(res, entry, null)) return;
            if (entry.role !== 'pair' && entry.role !== 'client') {
                sendJson(res, 403, { error: 'forbidden' });
                return;
            }
            const issuedAt = Date.now();
            const token = crypto.randomBytes(24).toString('hex');
            const migrateBucket = () => {
                // Renewal must not reset the rate window; carry the old bucket
                // so a rotating token cannot bypass the configured limit.
                const bucket = rateBuckets.get(oldToken);
                if (!bucket) return;
                rateBuckets.delete(oldToken);
                rateBuckets.set(token, bucket);
            };
            if (entry.role === 'pair') {
                tokens.delete(oldToken);
                tokens.set(token, { role: 'pair', issuedAt });
                pair = token;
                pairIssuedAt = issuedAt;
                migrateBucket();
            } else {
                const session = sessions.get(entry.sessionId);
                if (!session || session.clientToken !== oldToken) {
                    sendJson(res, 401, { error: 'unauthorized' });
                    return;
                }
                tokens.delete(oldToken);
                tokens.set(token, { role: 'client', sessionId: session.id, issuedAt });
                session.clientToken = token;
                session.clientTokenIssuedAt = issuedAt;
                migrateBucket();
            }
            persist();
            sendJson(res, 200, { token, role: entry.role, tokenTtlMs });
            return;
        }

        if (req.method === 'POST' && parts.length === 3
            && parts[0] === 'v1' && parts[1] === 'device' && parts[2] === 'revoke') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair'])) return;
            // A standard live session still blocks revocation; managed tasks
            // keep running locally and only lose phone access.
            const active = [...sessions.values()].filter((session) => !session.closedAt);
            if (active.some((session) => session.kind !== 'managed')) {
                sendJson(res, 409, { error: 'sessions_active' });
                return;
            }
            // Keep a full snapshot so a failed snapshot write cannot leave
            // memory revoked while disk keeps the old tokens.
            const previous = {
                sessions: new Map([...sessions.entries()].map(([id, session]) => [id, {
                    ...session,
                    seenPermissions: new Set(session.seenPermissions),
                    eventsById: new Map(session.eventsById),
                }])),
                tokens: new Map(tokens),
                rateBuckets: new Map(rateBuckets),
                pushEndpoints: new Map(pushEndpoints),
                hooks: hookStore.serialize(),
                pair,
                pairIssuedAt,
                code,
                pairingConsumed,
            };
            if (active.length === 0) {
                sessions.clear();
            } else {
                for (const session of sessions.values()) {
                    if (session.closedAt) {
                        // Closed-session history must not keep a device or
                        // worker token that hydration would restore.
                        session.clientToken = '';
                        session.workerToken = '';
                        session.mintedClientTokens = [];
                        continue;
                    }
                    hookStore.revokePending(session.id);
                    session.pendingPermission = null;
                    session.pendingKind = null;
                    session.localPresent = false;
                    const binding = hookStore.setOwner(session.id, 'none');
                    session.controlOwner = 'none';
                    session.controlRevision = binding.revision;
                    session.clientToken = '';
                    session.mintedClientTokens = [];
                }
            }
            tokens.clear();
            rateBuckets.clear();
            pushEndpoints.clear();
            pair = crypto.randomBytes(24).toString('hex');
            pairIssuedAt = Date.now();
            tokens.set(pair, { role: 'pair', issuedAt: pairIssuedAt });
            tokens.set(manager, { role: 'manager', issuedAt: managerIssuedAt });
            code = crypto.randomBytes(4).toString('hex');
            pairingConsumed = false;
            try {
                persist();
            } catch {
                sessions.clear();
                tokens.clear();
                rateBuckets.clear();
                for (const [id, session] of previous.sessions) sessions.set(id, session);
                for (const [token, entry] of previous.tokens) tokens.set(token, entry);
                for (const [key, entry] of previous.rateBuckets) rateBuckets.set(key, entry);
                pushEndpoints.clear();
                for (const [endpoint, at] of previous.pushEndpoints) {
                    pushEndpoints.set(endpoint, at);
                }
                hookStore.load(previous.hooks);
                pair = previous.pair;
                pairIssuedAt = previous.pairIssuedAt;
                code = previous.code;
                pairingConsumed = previous.pairingConsumed;
                sendJson(res, 500, { error: 'persist_failed' });
                return;
            }
            try {
                if (typeof onPairingChanged === 'function') onPairingChanged();
            } catch {
                // The operator can still read the code from a fresh start.
            }
            sendJson(res, 200, { ok: true });
            return;
        }

        if (req.method === 'POST' && parts.length === 3
            && parts[0] === 'v1' && parts[1] === 'push' && parts[2] === 'register') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair'])) return;
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (!(await resolveSafePushEndpoint(body.endpoint))) {
                sendJson(res, 400, { error: 'invalid_push_endpoint' });
                return;
            }
            prunePushEndpoints();
            if (!pushEndpoints.has(body.endpoint) && pushEndpoints.size >= 8) {
                sendJson(res, 409, { error: 'push_endpoint_limit' });
                return;
            }
            pushEndpoints.set(body.endpoint, Date.now());
            persist();
            sendJson(res, 201, { ok: true });
            return;
        }

        if (req.method === 'POST' && parts.length === 3
            && parts[0] === 'v1' && parts[1] === 'push' && parts[2] === 'unregister') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair'])) return;
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (typeof body.endpoint !== 'string') {
                sendJson(res, 400, { error: 'invalid_push_endpoint' });
                return;
            }
            pushEndpoints.delete(body.endpoint);
            persist();
            sendJson(res, 200, { ok: true });
            return;
        }

        if (parts.length === 2 && parts[0] === 'v1' && parts[1] === 'providers'
            && req.method === 'GET') {
            if (!sendAuthError(res, tokenEntry(bearerToken(req)), ['pair', 'manager'])) return;
            sendJson(res, 200, {
                providers: normalizeProviderCatalog(providerSource()), tokenTtlMs,
            });
            return;
        }

        if (parts.length === 2 && parts[0] === 'v1' && parts[1] === 'inbox'
            && req.method === 'GET') {
            if (!sendAuthError(res, tokenEntry(bearerToken(req)), ['pair', 'manager'])) return;
            sendJson(res, 200, { items: buildInbox(), tokenTtlMs });
            return;
        }

        if (parts.length === 2 && parts[0] === 'v1' && parts[1] === 'usage'
            && req.method === 'GET') {
            if (!sendAuthError(res, tokenEntry(bearerToken(req)), ['pair', 'manager'])) return;
            const usage = emptyUsage();
            const byModel = Object.create(null);
            for (const session of sessions.values()) {
                if (session.usage) {
                    for (const field of USAGE_FIELDS) {
                        usage[field] = safeAdd(usage[field], session.usage[field]);
                    }
                    usage.calls = safeAdd(usage.calls, session.usage.calls);
                }
                for (const [model, entry] of Object.entries(session.usageByModel || {})) {
                    byModel[model] ||= emptyUsage();
                    for (const field of USAGE_FIELDS) {
                        byModel[model][field] = safeAdd(byModel[model][field], entry[field]);
                    }
                    byModel[model].calls = safeAdd(byModel[model].calls, entry.calls);
                }
            }
            const models = Object.create(null);
            for (const [model, entry] of Object.entries(byModel)) {
                const price = priceTable?.[model];
                models[model] = {
                    ...entry,
                    estimatedCostUsd: price
                        ? Math.round(usageCost(entry, price) * 1e6) / 1e6 : null,
                };
            }
            const unpriced = priceTable
                ? Object.keys(byModel).filter((model) => !priceTable[model]) : [];
            let estimatedCostUsd = null;
            if (priceTable && Object.keys(byModel).length > 0 && unpriced.length === 0) {
                estimatedCostUsd = Object.values(models).reduce(
                    (sum, entry) => sum + (entry.estimatedCostUsd || 0), 0,
                );
                estimatedCostUsd = Math.round(estimatedCostUsd * 1e6) / 1e6;
            }
            sendJson(res, 200, {
                usage: { ...usage, estimatedCostUsd },
                byModel: models,
                pricingConfigured: priceTable !== null,
                unpricedModels: unpriced,
                tokenTtlMs,
            });
            return;
        }

        if (parts.length === 3 && parts[0] === 'v1' && parts[1] === 'start'
            && parts[2] === 'projects' && req.method === 'GET') {
            if (!sendAuthError(res, tokenEntry(bearerToken(req)), ['pair'])) return;
            sendJson(res, 200, {
                enabled: startConfig.enabled,
                projects: startConfig.projects,
                tokenTtlMs,
            });
            return;
        }

        if (parts.length === 2 && parts[0] === 'v1' && parts[1] === 'start'
            && req.method === 'POST') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair'])) return;
            if (!startConfig.enabled || !startConfig.start) {
                sendJson(res, 403, { error: 'start_disabled' });
                return;
            }
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            const keys = Object.keys(body);
            if (keys.some((key) => key !== 'projectId' && key !== 'goal')) {
                // In particular, cwd, permission mode and CLI arguments are
                // never accepted from the phone.
                sendJson(res, 400, { error: 'invalid_start_request' });
                return;
            }
            const project = startConfig.projects.find((item) => item.id === body.projectId);
            if (!project) {
                sendJson(res, 400, { error: 'unknown_project' });
                return;
            }
            const goal = validStartGoal(body.goal);
            if (goal === null) {
                sendJson(res, 400, { error: 'invalid_start_goal' });
                return;
            }
            try {
                const started = await startConfig.start({
                    projectId: project.id,
                    goal,
                });
                sendJson(res, 201, {
                    taskId: started?.taskId ?? null,
                    name: started?.name ?? null,
                    projectId: project.id,
                    state: started?.state ?? 'starting',
                });
            } catch (error) {
                const code = error?.code || 'start_failed';
                const status = code === 'START_PROJECT_UNKNOWN' ? 400
                    : code === 'START_CWD_CHANGED' ? 409
                        : code.startsWith('START_') ? 400 : 500;
                sendJson(res, status, { error: status === 500 ? 'start_failed' : code });
            }
            return;
        }

        if (parts[0] === 'v1' && parts[1] === 'history' && req.method === 'GET') {
            if (!sendAuthError(res, tokenEntry(bearerToken(req)), ['pair', 'manager'])) return;
            if (parts.length === 2) {
                const query = (url.searchParams.get('q') || '').trim();
                if (query.length > MAX_HISTORY_QUERY_CHARS) {
                    sendJson(res, 400, { error: 'invalid_query' });
                    return;
                }
                let limit = 20;
                const rawLimit = url.searchParams.get('limit');
                if (rawLimit !== null) {
                    if (!/^[0-9]+$/.test(rawLimit)) {
                        sendJson(res, 400, { error: 'invalid_limit' });
                        return;
                    }
                    limit = Number(rawLimit);
                    if (limit < 1 || limit > MAX_HISTORY_ITEMS) {
                        sendJson(res, 400, { error: 'invalid_limit' });
                        return;
                    }
                }
                let beforeMs = null;
                const before = url.searchParams.get('before');
                if (before !== null) {
                    beforeMs = Date.parse(before);
                    if (!Number.isFinite(beforeMs)) {
                        sendJson(res, 400, { error: 'invalid_before' });
                        return;
                    }
                }
                let offset = 0;
                const rawOffset = url.searchParams.get('offset');
                if (rawOffset !== null) {
                    if (!/^[0-9]+$/.test(rawOffset)) {
                        sendJson(res, 400, { error: 'invalid_offset' });
                        return;
                    }
                    offset = Number(rawOffset);
                    if (offset > 1_000_000) {
                        sendJson(res, 400, { error: 'invalid_offset' });
                        return;
                    }
                }
                const needle = query.toLowerCase();
                const source = [...sessions.values()]
                    .filter((session) => beforeMs === null
                        || Date.parse(sessionUpdatedAt(session)) < beforeMs)
                    .sort((a, b) => {
                        const byTime = sessionUpdatedAt(b).localeCompare(sessionUpdatedAt(a));
                        return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
                    });
                // A search must be able to reach any retained session, so it
                // scans a wider page than the unfiltered recent list. offset
                // gives the caller a usable next page when the page is capped.
                const windowSize = needle
                    ? MAX_HISTORY_QUERY_SESSIONS : MAX_HISTORY_SCAN_SESSIONS;
                const candidates = source.slice(offset, offset + windowSize);
                const items = [];
                let consumed = 0;
                let hasMore = false;
                let nextOffset = null;
                for (const session of candidates) {
                    consumed += 1;
                    const item = historyItem(session, needle || null);
                    if (needle && item.matchCount === 0) continue;
                    items.push(item);
                    if (items.length > limit) {
                        // The extra item belongs to the next page.
                        hasMore = true;
                        nextOffset = offset + consumed - 1;
                        break;
                    }
                }
                if (!hasMore && source.length > offset + candidates.length) {
                    hasMore = true;
                    nextOffset = offset + candidates.length;
                }
                sendJson(res, 200, {
                    items: items.slice(0, limit), hasMore, nextOffset, tokenTtlMs,
                });
                return;
            }
            if (parts.length === 3) {
                const session = sessions.get(parts[2]);
                if (!session) {
                    sendJson(res, 404, { error: 'not_found' });
                    return;
                }
                sendJson(res, 200, { ...historyDetail(session), tokenTtlMs });
                return;
            }
        }

        if (parts.length === 3 && parts[0] === 'v1' && parts[1] === 'hooks'
            && parts[2] === 'inbox' && req.method === 'GET') {
            try {
                const task = hookStore.authenticate(bearerToken(req));
                const requests = hookStore.listForSession(task.sessionId)
                    .filter((request) => request.status === 'pending');
                sendJson(res, 200, { requests });
            } catch (error) {
                sendHookFailure(res, error);
            }
            return;
        }

        if (parts[0] === 'v1' && parts[1] === 'hooks' && parts[2] === 'requests') {
            const hookToken = bearerToken(req);
            if (parts.length === 3 && req.method === 'POST') {
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                try {
                    const task = hookStore.authenticate(hookToken);
                    const session = sessions.get(task.sessionId);
                    if (!session) {
                        sendJson(res, 404, { error: 'session_not_found' });
                        return;
                    }
                    if (session.closedAt) {
                        sendJson(res, 409, { error: 'session_closed' });
                        return;
                    }
                    // A paused group blocks new approvals before the
                    // single-pending check; existing cards stay pending.
                    if (groupStore.findByChildSession(session.id)?.state === 'paused') {
                        sendJson(res, 409, { error: 'group_paused' });
                        return;
                    }
                    if (session.pendingPermission !== null) {
                        sendJson(res, 409, { error: 'permission_already_pending' });
                        return;
                    }
                    const request = hookStore.createRequest({ token: hookToken, ...body });
                    appendManagedApproval(request, {
                        silent: request.status === 'pending_parent',
                    });
                    sendJson(res, 201, request);
                } catch (error) {
                    sendHookFailure(res, error);
                }
                return;
            }
            if (parts.length === 4 && req.method === 'GET') {
                const nonce = url.searchParams.get('nonce') || '';
                try {
                    hookStore.authenticate(hookToken);
                    const request = hookStore.getRequest(parts[3]);
                    const result = hookStore.poll({
                        token: hookToken, requestId: request.requestId, nonce,
                    });
                    if (result.status === 'pending') {
                        sendJson(res, 202, result);
                        return;
                    }
                    appendRequestStatus(
                        request,
                        result.status,
                        request.actor || 'system',
                        result.decision || null,
                    );
                    if (result.status === 'consumed' && request.groupId
                        && request.decidedCommandId) {
                        groupStore.setCommandStatus(
                            request.groupId, request.decidedCommandId, 'consumed',
                        );
                        const queued = pendingGroupExecutions.get(request.sessionId) || [];
                        queued.push({
                            groupId: request.groupId,
                            commandId: request.decidedCommandId,
                        });
                        pendingGroupExecutions.set(request.sessionId, queued.slice(-50));
                    }
                    if (result.status === 'revoked' && result.transitioned === true
                        && request.groupId && request.decidedCommandId) {
                        groupStore.setCommandStatus(
                            request.groupId,
                            request.decidedCommandId,
                            'failed',
                            'group_child_mismatch',
                        );
                    }
                    const session = sessions.get(request.sessionId);
                    if (session?.kind === 'managed') {
                        const command = session.commands.find(
                            (item) => item.requestId === request.requestId && item.commandId,
                        );
                        if (command) {
                            appendCommandStatus(
                                session,
                                command.commandId,
                                result.status === 'consumed' ? 'consumed' : result.status,
                                request.decision || null,
                            );
                        }
                    }
                    clearManagedApproval(request.requestId);
                    sendJson(res, 200, result);
                } catch (error) {
                    sendHookFailure(res, error);
                }
                return;
            }
            if (parts.length === 5 && parts[4] === 'decision' && req.method === 'POST') {
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                try {
                    const request = hookStore.decideLocal({
                        token: hookToken,
                        requestId: parts[3],
                        ...body,
                    });
                    appendRequestStatus(request, 'decided', 'computer', request.decision);
                    sendJson(res, 200, request);
                } catch (error) {
                    sendHookFailure(res, error);
                }
                return;
            }
            sendJson(res, 404, { error: 'not_found' });
            return;
        }

        if (parts[0] === 'v1' && parts[1] === 'groups') {
            if (parts.length === 2 && req.method === 'POST') {
                const entry = tokenEntry(bearerToken(req));
                if (!sendAuthError(res, entry, ['manager'])) return;
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                let group;
                try {
                    group = registerGroup(body);
                } catch (error) {
                    sendGroupFailure(res, error);
                    return;
                }
                sendJson(res, 201, groupSummary(group));
                return;
            }
            if (parts.length < 3) {
                sendJson(res, 404, { error: 'not_found' });
                return;
            }
            let group;
            try {
                group = authenticateGroup(bearerToken(req));
            } catch (error) {
                sendGroupFailure(res, error);
                return;
            }
            if (group.groupId !== parts[2]) {
                sendGroupFailure(res, groupError('group_auth_failed', 401));
                return;
            }
            if (parts.length === 3 && req.method === 'GET') {
                if (group.state === 'closed') {
                    sendGroupFailure(res, groupError('group_closed', 409));
                    return;
                }
                if (groupParentUnavailable(group)) {
                    sendGroupFailure(res, groupError('parent_unavailable', 409));
                    return;
                }
                sendJson(res, 200, groupSummary(group));
                return;
            }
            if (parts.length === 4 && parts[3] === 'inbox' && req.method === 'GET') {
                if (group.state === 'closed') {
                    sendGroupFailure(res, groupError('group_closed', 409));
                    return;
                }
                if (groupParentUnavailable(group)) {
                    sendGroupFailure(res, groupError('parent_unavailable', 409));
                    return;
                }
                const requests = hookStore
                    .listGroupRequests(group.groupId, ['pending_parent'])
                    .map((request) => {
                        const child = sessions.get(request.sessionId);
                        return {
                            requestId: request.requestId,
                            childTaskId: request.taskId,
                            childSessionId: request.sessionId,
                            childName: child?.managedName || request.taskId,
                            profileId: child?.managedProfileId || null,
                            model: child?.managedModel || null,
                            tool: request.tool,
                            command: request.action?.command || null,
                            action: request.action,
                            risk: request.risk,
                            kind: request.kind,
                            nonce: request.nonce,
                            actionFingerprint: request.actionFingerprint,
                            createdAt: request.createdAt,
                            deadline: request.parentDeadline,
                            allowedActions: request.parentAllowedActions || [],
                        };
                    });
                sendJson(res, 200, {
                    groupId: group.groupId,
                    revision: group.revision,
                    state: group.state,
                    timing: group.timing,
                    burst: groupStore.burstState(group.groupId),
                    requests,
                });
                return;
            }
            if (parts.length === 6 && parts[3] === 'requests'
                && parts[5] === 'decision' && req.method === 'POST') {
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                if (!isText(body.commandId, 128)
                    || !['allow', 'deny', 'escalate', 'answer'].includes(body.decision)
                    || !isText(body.nonce, 128)
                    || !isText(body.actionFingerprint, 200)
                    || !Number.isSafeInteger(body.expectedRevision)
                    || (body.reason !== undefined && !isText(body.reason, 500))
                    || (body.answers !== undefined
                        && (typeof body.answers !== 'object' || Array.isArray(body.answers)))) {
                    sendJson(res, 400, { error: 'invalid_group_decision' });
                    return;
                }
                const commandHash = groupPayloadHash(body);
                const existing = groupStore.command(group.groupId, body.commandId);
                if (existing) {
                    if (existing.hash === commandHash) {
                        const result = existing.result && typeof existing.result === 'object'
                            && !Array.isArray(existing.result)
                            ? existing.result : { error: existing.result || 'failed' };
                        sendJson(
                            res,
                            existing.status === 'failed' ? 409 : 200,
                            { ...result, duplicate: true },
                        );
                    } else {
                        sendGroupFailure(res, groupError('command_id_conflict', 409));
                    }
                    return;
                }
                if (group.state === 'closed') {
                    sendGroupFailure(res, groupError('group_closed', 409));
                    return;
                }
                if (group.state === 'paused') {
                    sendGroupFailure(res, groupError('group_paused', 409));
                    return;
                }
                if (groupParentUnavailable(group)) {
                    sendGroupFailure(res, groupError('parent_unavailable', 409));
                    return;
                }
                if (body.expectedRevision !== group.revision) {
                    groupStore.beginCommand(group.groupId, body.commandId, commandHash);
                    groupStore.setCommandStatus(
                        group.groupId, body.commandId, 'failed', 'group_revision_stale',
                    );
                    sendGroupFailure(res, groupError('group_revision_stale', 409));
                    return;
                }
                const requestId = parts[4];
                let request;
                try {
                    request = hookStore.getRequest(requestId);
                } catch {
                    sendGroupFailure(res, groupError('request_not_child', 404));
                    return;
                }
                if (request.groupId !== group.groupId || request.parentSessionId
                    !== group.parentSessionId) {
                    sendGroupFailure(res, groupError('request_not_child', 404));
                    return;
                }
                hookStore.sweep();
                if (request.status !== 'pending_parent') {
                    sendGroupFailure(res, groupError(
                        request.status === 'user_pending'
                            && request.trigger === 'parent_timeout'
                            ? 'parent_timeout' : 'request_not_pending', 409,
                    ));
                    return;
                }
                if (body.decision === 'answer'
                    && (!body.answers || !answersMatchQuestions(body.answers, request.questions))) {
                    sendGroupFailure(res, groupError('invalid_answers', 400));
                    return;
                }
                groupStore.beginCommand(group.groupId, body.commandId, commandHash);
                let decided;
                try {
                    decided = hookStore.decideParent({
                        requestId,
                        groupId: group.groupId,
                        parentSessionId: group.parentSessionId,
                        nonce: body.nonce,
                        actionFingerprint: body.actionFingerprint,
                        decision: body.decision === 'allow' ? 'allow_once' : body.decision,
                        answers: body.answers ?? null,
                        reason: body.reason ?? null,
                        commandId: body.commandId,
                    });
                } catch (error) {
                    groupStore.setCommandStatus(
                        group.groupId, body.commandId, 'failed', error.code || 'failed',
                    );
                    sendGroupFailure(res, error);
                    return;
                }
                const commandStatus = decided.status === 'user_pending'
                    ? 'executed' : 'accepted';
                groupStore.setCommandStatus(group.groupId, body.commandId, commandStatus, {
                    requestId,
                    status: decided.status,
                    decision: decided.decision,
                    revision: group.revision,
                });
                persist();
                sendJson(res, 202, {
                    requestId,
                    status: decided.status,
                    decision: decided.decision,
                    revision: group.revision,
                    commandId: body.commandId,
                    commandStatus,
                });
                return;
            }
            if (parts.length === 6 && parts[3] === 'children'
                && parts[5] === 'stop' && req.method === 'POST') {
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                if (group.state === 'closed') {
                    sendGroupFailure(res, groupError('group_closed', 409));
                    return;
                }
                if (groupParentUnavailable(group)) {
                    sendGroupFailure(res, groupError('parent_unavailable', 409));
                    return;
                }
                const child = group.children.find((entryChild) => entryChild.taskId === parts[4]);
                if (!child) {
                    sendGroupFailure(res, groupError('group_child_mismatch', 404));
                    return;
                }
                if (body.commandId !== undefined && !isText(body.commandId, 128)) {
                    sendJson(res, 400, { error: 'invalid_command_id' });
                    return;
                }
                const commandHash = body.commandId ? groupPayloadHash(body) : null;
                if (body.commandId) {
                    const existing = groupStore.command(group.groupId, body.commandId);
                    if (existing) {
                        if (existing.hash === commandHash) {
                            const result = existing.result && typeof existing.result === 'object'
                                && !Array.isArray(existing.result)
                                ? existing.result : { error: existing.result || 'failed' };
                            sendJson(res, existing.status === 'failed' ? 409 : 200,
                                { ...result, duplicate: true });
                        } else {
                            sendGroupFailure(res, groupError('command_id_conflict', 409));
                        }
                        return;
                    }
                }
                const childSession = sessions.get(child.sessionId);
                if (!childSession || childSession.closedAt) {
                    sendGroupFailure(res, groupError('session_closed', 409));
                    return;
                }
                const seq = childSession.nextCommandSeq;
                childSession.nextCommandSeq += 1;
                const internalCommandId = `cmd_${crypto.randomBytes(16).toString('hex')}`;
                childSession.commands.push({
                    seq,
                    at: new Date().toISOString(),
                    type: 'stop',
                    source: 'parent',
                    groupId: group.groupId,
                    groupCommandId: body.commandId ?? null,
                    commandId: internalCommandId,
                });
                groupStore.audit(group.groupId, {
                    type: 'child-stopped',
                    actor: 'parent',
                    taskId: child.taskId,
                    result: 'accepted',
                });
                if (body.commandId) {
                    groupStore.beginCommand(group.groupId, body.commandId, commandHash);
                    groupStore.setCommandStatus(group.groupId, body.commandId, 'accepted', {
                        childTaskId: child.taskId,
                        commandSeq: seq,
                    });
                }
                persist();
                sendJson(res, 202, {
                    childTaskId: child.taskId,
                    commandSeq: seq,
                    commandStatus: 'accepted',
                });
                return;
            }
            sendJson(res, 404, { error: 'not_found' });
            return;
        }

        if (parts[0] !== 'v1' || parts[1] !== 'sessions') {
            sendJson(res, 404, { error: 'not_found' });
            return;
        }

        if (parts.length === 2 && req.method === 'GET') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair', 'manager'])) return;
            const isManager = entry.role === 'manager';
            const list = [...sessions.values()]
                .sort((a, b) => String(b.managedUpdatedAt || b.createdAt)
                    .localeCompare(String(a.managedUpdatedAt || a.createdAt)))
                .map((session) => {
                const body = {
                    sessionId: session.id,
                    provider: session.provider,
                    createdAt: session.createdAt,
                    closed: Boolean(session.closedAt),
                    closedAt: session.closedAt,
                    pendingPermission: session.pendingPermission,
                    pendingKind: session.pendingKind,
                    kind: session.kind,
                    taskId: session.taskId,
                    name: session.managedName,
                    profileId: session.managedProfileId,
                    model: session.managedModel,
                    state: session.managedState,
                    reasonCode: session.managedReasonCode,
                    reasonMessage: session.managedReasonMessage,
                    messageCount: session.messages.length,
                    eventCount: session.events.length,
                    lastMessageSeq: session.messages.at(-1)?.seq ?? 0,
                    lastEventSeq: session.events.at(-1)?.seq ?? 0,
                    usage: usageSummary(session),
                    ...taskSummary(session),
                };
                if (isManager) {
                    body.workerToken = session.workerToken;
                    body.nativeSessionId = session.nativeSessionId ?? null;
                }
                return body;
            });
            sendJson(res, 200, { sessions: list, tokenTtlMs });
            return;
        }

        if (parts.length === 2 && req.method === 'POST') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair', 'manager'])) return;
            const isManager = entry.role === 'manager';
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            const invalid = validateProvider(body.provider);
            if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
            }
            const tokenIssuedAt = Date.now();
            const session = {
                id: `sess_${crypto.randomBytes(8).toString('hex')}`,
                clientToken: crypto.randomBytes(24).toString('hex'),
                workerToken: crypto.randomBytes(24).toString('hex'),
                tokenIssuedAt,
                clientTokenIssuedAt: tokenIssuedAt,
                workerTokenIssuedAt: tokenIssuedAt,
                provider: {
                    id: body.provider.id,
                    model: body.provider.model,
                    effort: body.provider.effort,
                    transport: body.provider.transport,
                },
                createdAt: new Date().toISOString(),
                closedAt: null,
                kind: 'standard',
                taskId: null,
                managedCwd: null,
                managedName: null,
                managedProfileId: null,
                managedModel: null,
                controlOwner: null,
                controlRevision: 1,
                localPresent: false,
                managedState: 'starting',
                managedReasonCode: null,
                managedReasonMessage: null,
                managedUpdatedAt: null,
                messages: [],
                messageIds: [],
                events: [],
                commands: [],
                commandIds: [],
                usage: emptyUsage(),
                usageByModel: Object.create(null),
                pendingPermission: null,
                pendingKind: null,
                seenPermissions: new Set(),
                eventsById: new Map(),
                nextMessageSeq: 1,
                nextEventSeq: 1,
                nextCommandSeq: 1,
                workerMessageSeq: 0,
                workerCommandSeq: 0,
                nativeSessionId: null,
            };
            sessions.set(session.id, session);
            tokens.set(session.clientToken, {
                role: 'client', sessionId: session.id, issuedAt: tokenIssuedAt,
            });
            tokens.set(session.workerToken, {
                role: 'worker', sessionId: session.id, issuedAt: tokenIssuedAt,
            });
            evictClosedSessions();
            persist();
            const response = {
                sessionId: session.id,
                clientToken: session.clientToken,
                createdAt: session.createdAt,
            };
            // Only the local manager/daemon receives the worker token.
            if (isManager) response.workerToken = session.workerToken;
            response.tokenTtlMs = tokenTtlMs;
            sendJson(res, 201, response);
            return;
        }

        if (parts.length < 3) {
            sendJson(res, 404, { error: 'not_found' });
            return;
        }

        if (parts.length === 4 && parts[3] === 'client-token' && req.method === 'POST') {
            const entry = tokenEntry(bearerToken(req));
            if (!sendAuthError(res, entry, ['pair'])) return;
            const session = sessions.get(parts[2]);
            if (!session) {
                sendJson(res, 404, { error: 'session_not_found' });
                return;
            }
            if (session.kind !== 'managed') {
                sendJson(res, 403, { error: 'task_not_managed' });
                return;
            }
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            const issuedAt = tokenTtlMs > 0 ? entry.issuedAt : Date.now();
            const token = crypto.randomBytes(24).toString('hex');
            tokens.set(token, { role: 'client', sessionId: session.id, issuedAt });
            if (!Array.isArray(session.mintedClientTokens)) session.mintedClientTokens = [];
            session.mintedClientTokens.push(token);
            persist();
            sendJson(res, 200, {
                relaySessionId: session.id,
                clientToken: token,
                tokenTtlMs,
                expiresAt: tokenTtlMs > 0
                    ? new Date(issuedAt + tokenTtlMs).toISOString() : null,
            });
            return;
        }

        // Authenticate before the session lookup so an unauthenticated caller
        // cannot use 404-vs-403 to probe for session existence.
        const authEntry = tokenEntry(bearerToken(req));
        if (!sendAuthError(res, authEntry, null)) return;
        const session = sessions.get(parts[2]);
        if (!session) {
            sendJson(res, 404, { error: 'session_not_found' });
            return;
        }

        const authorizeSession = (role) => {
            const roles = Array.isArray(role) ? role : [role];
            if (!roles.includes(authEntry.role) || authEntry.sessionId !== session.id) {
                sendJson(res, 403, { error: 'forbidden' });
                return false;
            }
            return true;
        };

        if (parts.length === 4 && parts[3] === 'control' && req.method === 'POST') {
            if (!authorizeSession('client')) return;
            if (session.kind !== 'managed') {
                sendJson(res, 403, { error: 'task_not_managed' });
                return;
            }
            let body = await readBodyOrRespond(req, res);
            if (!body) return;
            const parsed = parseManagedEnvelope(body, ['control']);
            if (parsed.error) {
                sendJson(res, 400, { error: parsed.error });
                return;
            }
            if (parsed.envelope.relaySessionId !== session.id) {
                sendJson(res, 400, { error: 'invalid_relay_session_id' });
                return;
            }
            body = parsed.flat;
            const owner = body.owner;
            const expectedRevision = body.expectedRevision;
            const failControl = (status, error) => {
                appendCommandStatus(session, body.commandId, status, error);
                persist();
                sendJson(res, status === 'failed' && error === 'control_denied' ? 403
                    : error === 'control_revision_stale' ? 409 : 400, { error });
            };
            if (owner !== 'computer' && owner !== 'phone' && owner !== 'none') {
                failControl('failed', 'invalid_control_owner');
                return;
            }
            if (!Number.isSafeInteger(expectedRevision)) {
                failControl('failed', 'invalid_control_revision');
                return;
            }
            const commandHash = bodyHash(body);
            const seen = session.commandIds.find((entry) => entry.id === body.commandId);
            if (seen) {
                if (seen.hash === commandHash) {
                    sendJson(res, 200, { commandSeq: seen.seq, duplicate: true });
                } else {
                    sendJson(res, 409, { error: 'command_id_conflict' });
                }
                return;
            }
            if (owner === 'phone' && session.localPresent) {
                failControl('failed', 'control_denied');
                return;
            }
            if (expectedRevision !== session.controlRevision) {
                failControl('failed', 'control_revision_stale');
                return;
            }
            appendCommandStatus(session, body.commandId, 'accepted');
            let binding;
            try {
                binding = hookStore.setOwner(session.id, owner);
            } catch (error) {
                appendCommandStatus(
                    session, body.commandId, 'failed', error.code || 'control_failed',
                );
                sendHookFailure(res, error);
                return;
            }
            session.controlOwner = owner;
            session.controlRevision = binding.revision;
            const seq = session.nextCommandSeq;
            session.nextCommandSeq += 1;
            session.commands.push({
                seq,
                at: new Date().toISOString(),
                type: 'control',
                commandId: body.commandId,
                owner,
            });
            session.commandIds.push({ id: body.commandId, hash: commandHash, seq });
            appendControlEvent(session);
            appendCommandStatus(session, body.commandId, 'executed');
            persist();
            sendJson(res, 202, {
                commandSeq: seq,
                owner: session.controlOwner,
                revision: session.controlRevision,
                localPresent: session.localPresent,
            });
            return;
        }

        if (parts.length === 3 && req.method === 'GET') {
            if (!authorizeSession('client')) return;
            sendJson(res, 200, {
                sessionId: session.id,
                provider: session.provider,
                createdAt: session.createdAt,
                closed: Boolean(session.closedAt),
                closedAt: session.closedAt,
                pendingPermission: session.pendingPermission,
                pendingKind: session.pendingKind,
                kind: session.kind,
                taskId: session.taskId,
                name: session.managedName,
                profileId: session.managedProfileId,
                model: session.managedModel,
                state: session.managedState,
                reasonCode: session.managedReasonCode,
                reasonMessage: session.managedReasonMessage,
                messageCount: session.messages.length,
                eventCount: session.events.length,
                commandCount: session.commands.length,
                ...taskSummary(session),
            });
            return;
        }

        if (parts.length === 4 && parts[3] === 'cursor') {
            if (!authorizeSession('worker')) return;
            if (req.method === 'GET') {
                sendJson(res, 200, {
                    messageSeq: session.workerMessageSeq,
                    commandSeq: session.workerCommandSeq,
                });
                return;
            }
            if (req.method === 'POST') {
                const body = await readBodyOrRespond(req, res);
                if (!body) return;
                const maxMessage = session.nextMessageSeq - 1;
                const maxCommand = session.nextCommandSeq - 1;
                if (!Number.isSafeInteger(body.messageSeq) || body.messageSeq < 0
                    || body.messageSeq > maxMessage
                    || !Number.isSafeInteger(body.commandSeq) || body.commandSeq < 0
                    || body.commandSeq > maxCommand) {
                    sendJson(res, 400, { error: 'invalid_cursor' });
                    return;
                }
                if (body.messageSeq < session.workerMessageSeq
                    || body.commandSeq < session.workerCommandSeq) {
                    sendJson(res, 409, { error: 'cursor_regressed' });
                    return;
                }
                session.workerMessageSeq = body.messageSeq;
                session.workerCommandSeq = body.commandSeq;
                persist();
                sendJson(res, 200, {
                    messageSeq: session.workerMessageSeq,
                    commandSeq: session.workerCommandSeq,
                });
                return;
            }
        }

        if (parts.length === 4 && parts[3] === 'native-session' && req.method === 'POST') {
            if (!authorizeSession('worker')) return;
            if (typeof session.provider?.id !== 'string'
                || !session.provider.id.startsWith('native-')) {
                sendJson(res, 400, { error: 'not_native' });
                return;
            }
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (!isText(body.sessionId, 200)) {
                sendJson(res, 400, { error: 'invalid_native_session' });
                return;
            }
            if (session.nativeSessionId && session.nativeSessionId !== body.sessionId) {
                sendJson(res, 409, { error: 'native_session_locked' });
                return;
            }
            session.nativeSessionId = body.sessionId;
            persist();
            sendJson(res, 200, { nativeSessionId: session.nativeSessionId });
            return;
        }

        if (parts.length === 4 && parts[3] === 'close' && req.method === 'POST') {
            if (!authorizeSession('client')) return;
            if (!session.closedAt) session.closedAt = new Date().toISOString();
            session.pendingPermission = null;
            session.pendingKind = null;
            evictClosedSessions();
            persist();
            sendJson(res, 200, {
                sessionId: session.id,
                closed: true,
                closedAt: session.closedAt,
            });
            return;
        }

        if (parts.length === 4 && parts[3] === 'commands' && req.method === 'POST') {
            if (!authorizeSession('client')) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            let body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            if (session.kind === 'managed') {
                const parsed = parseManagedEnvelope(
                    body, ['permission-decision', 'question-answer', 'stop', 'handoff'],
                );
                if (parsed.error) {
                    sendJson(res, 400, { error: parsed.error });
                    return;
                }
                if (parsed.envelope.relaySessionId !== session.id) {
                    sendJson(res, 400, { error: 'invalid_relay_session_id' });
                    return;
                }
                body = parsed.flat;
            }
            let commandHash = null;
            if (body.commandId !== undefined) {
                if (!isText(body.commandId, 128)) {
                    sendJson(res, 400, { error: 'invalid_command_id' });
                    return;
                }
                commandHash = bodyHash(body);
                const seen = session.commandIds.find((entry) => entry.id === body.commandId);
                if (seen) {
                    if (seen.hash === commandHash) {
                        sendJson(res, 200, session.kind === 'managed'
                            ? { commandSeq: seen.seq, duplicate: true }
                            : { seq: seen.seq, duplicate: true });
                    } else {
                        sendJson(res, 409, { error: 'command_id_conflict' });
                    }
                    return;
                }
            }
            if (session.kind === 'managed') {
                if (body.type === 'handoff' && !Number.isSafeInteger(body.expectedRevision)) {
                    sendJson(res, 400, { error: 'invalid_control_revision' });
                    return;
                }
                if (body.expectedRevision !== undefined
                    && body.expectedRevision !== session.controlRevision) {
                    sendJson(res, 409, { error: 'control_revision_stale' });
                    return;
                }
            }
            const invalid = validateCommand(body);
            if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
            }
            if (body.type === 'permission-decision') {
                // Validate the session binding before any HookStore mutation.
                if (session.pendingPermission !== body.requestId
                    || session.pendingKind !== 'permission') {
                    sendJson(res, 409, { error: 'permission_not_pending' });
                    return;
                }
                if (session.kind === 'managed') {
                    if (!isText(body.nonce, 128) || !isText(body.actionFingerprint, 200)) {
                        sendJson(res, 400, { error: 'invalid_command_decision' });
                        return;
                    }
                    appendCommandStatus(session, body.commandId, 'accepted');
                    try {
                        const decided = hookStore.decidePhone({
                            requestId: body.requestId,
                            nonce: body.nonce,
                            actionFingerprint: body.actionFingerprint,
                            decision: body.decision === 'allow' ? 'allow_once' : body.decision,
                            reason: body.reason ?? null,
                        });
                        appendRequestStatus(decided, 'decided', 'user', decided.decision);
                    } catch (error) {
                        appendCommandStatus(
                            session, body.commandId, 'failed', error.code || 'decision_failed',
                        );
                        sendHookFailure(res, error);
                        return;
                    }
                }
            }
            if (body.type === 'handoff') {
                if (session.kind !== 'managed') {
                    sendJson(res, 409, { error: 'task_not_managed' });
                    return;
                }
                if (session.pendingPermission !== body.requestId
                    || session.pendingKind !== 'permission') {
                    sendJson(res, 409, { error: 'permission_not_pending' });
                    return;
                }
                appendCommandStatus(session, body.commandId, 'accepted');
                try {
                    hookStore.handoff({ requestId: body.requestId });
                    const binding = hookStore.setOwner(session.id, 'computer');
                    session.controlOwner = 'computer';
                    session.controlRevision = binding.revision;
                    appendControlEvent(session);
                } catch (error) {
                    appendCommandStatus(
                        session, body.commandId, 'failed', error.code || 'handoff_failed',
                    );
                    sendHookFailure(res, error);
                    return;
                }
            }
            if (body.type === 'question-answer') {
                // Validate the session binding and the answer set before the
                // HookStore can mark the request decided.
                if (session.pendingPermission !== body.requestId
                    || session.pendingKind !== 'question') {
                    sendJson(res, 409, { error: 'question_not_pending' });
                    return;
                }
                const pendingQuestion = session.events.find((event) => event.type === 'question-request'
                    && event.requestId === body.requestId);
                let questions = pendingQuestion?.questions ?? null;
                if (!questions) {
                    try {
                        questions = hookStore.getRequest(body.requestId).questions;
                    } catch {
                        questions = null;
                    }
                }
                if (!questions || !answersMatchQuestions(body.answers, questions)) {
                    sendJson(res, 400, { error: 'invalid_command_answers' });
                    return;
                }
                if (session.kind === 'managed') {
                    appendCommandStatus(session, body.commandId, 'accepted');
                    try {
                        const answered = hookStore.answerQuestion({
                            requestId: body.requestId,
                            answers: body.answers,
                        });
                        appendRequestStatus(answered, 'decided', 'user', 'answer');
                    } catch (error) {
                        appendCommandStatus(
                            session, body.commandId, 'failed', error.code || 'decision_failed',
                        );
                        sendHookFailure(res, error);
                        return;
                    }
                }
            }
            const seq = session.nextCommandSeq;
            session.nextCommandSeq += 1;
            const command = {
                seq,
                at: new Date().toISOString(),
                type: body.type,
                commandId: body.commandId ?? null,
            };
            if (body.type === 'permission-decision') {
                command.requestId = body.requestId;
                command.decision = body.decision;
                session.pendingPermission = null;
                session.pendingKind = null;
            }
            if (body.type === 'question-answer') {
                command.requestId = body.requestId;
                command.answers = body.answers;
                session.pendingPermission = null;
                session.pendingKind = null;
            }
            if (body.type === 'handoff') {
                command.requestId = body.requestId;
            }
            session.commands.push(command);
            if (commandHash !== null) {
                session.commandIds.push({ id: body.commandId, hash: commandHash, seq });
            }
            if (session.kind === 'managed') {
                if (body.type === 'stop') {
                    appendCommandStatus(session, body.commandId, 'accepted');
                }
                if (body.type === 'handoff') {
                    appendCommandStatus(session, body.commandId, 'executed');
                }
            }
            persist();
            sendJson(res, session.kind === 'managed' ? 202 : 201, session.kind === 'managed'
                ? { commandSeq: seq }
                : { seq });
            return;
        }

        if (parts.length === 4 && parts[3] === 'commands' && req.method === 'GET') {
            if (!authorizeSession('worker')) return;
            const after = parseAfter(url);
            if (after === null) {
                sendJson(res, 400, { error: 'invalid_after' });
                return;
            }
            sendJson(res, 200, {
                closed: Boolean(session.closedAt),
                commands: session.commands.filter((command) => command.seq > after),
            });
            return;
        }

        if (parts.length === 4 && parts[3] === 'messages' && req.method === 'POST') {
            if (!authorizeSession('client')) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            let body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            if (session.kind === 'managed') {
                const parsed = parseManagedEnvelope(body, ['message']);
                if (parsed.error) {
                    sendJson(res, 400, { error: parsed.error });
                    return;
                }
                if (parsed.envelope.relaySessionId !== session.id) {
                    sendJson(res, 400, { error: 'invalid_relay_session_id' });
                    return;
                }
                body = parsed.flat;
            }
            let messageHash = null;
            if (body.commandId !== undefined) {
                if (!isText(body.commandId, 128)) {
                    sendJson(res, 400, { error: 'invalid_command_id' });
                    return;
                }
                messageHash = bodyHash(body);
                const seen = session.messageIds.find((entry) => entry.id === body.commandId);
                if (seen) {
                    if (seen.hash === messageHash) {
                        sendJson(res, 200, session.kind === 'managed'
                            ? { commandSeq: seen.commandSeq ?? seen.seq, duplicate: true }
                            : { seq: seen.seq, duplicate: true });
                    } else {
                        sendJson(res, 409, { error: 'command_id_conflict' });
                    }
                    return;
                }
            }
            if (session.kind === 'managed' && session.localPresent) {
                sendJson(res, 403, { error: 'control_denied' });
                return;
            }
            if (session.kind === 'managed'
                && (!Number.isSafeInteger(body.expectedRevision)
                    || body.expectedRevision !== session.controlRevision)) {
                sendJson(res, 409, { error: 'control_revision_stale' });
                return;
            }
            const maxContent = session.kind === 'managed'
                && groupStore.findByChildSession(session.id) ? 2000 : 10000;
            if (typeof body.content !== 'string' || body.content.length === 0
                || body.content.length > maxContent) {
                sendJson(res, 400, { error: 'invalid_message_content' });
                return;
            }
            const messageSeq = session.nextMessageSeq;
            session.nextMessageSeq += 1;
            session.messages.push({
                seq: messageSeq,
                role: 'user',
                content: body.content,
                commandId: body.commandId ?? null,
                at: new Date().toISOString(),
            });
            let commandSeq = null;
            if (session.kind === 'managed') {
                commandSeq = session.nextCommandSeq;
                session.nextCommandSeq += 1;
                session.commands.push({
                    seq: commandSeq,
                    at: new Date().toISOString(),
                    type: 'message',
                    commandId: body.commandId,
                    messageSeq,
                });
                appendCommandStatus(session, body.commandId, 'accepted');
            }
            if (messageHash !== null) {
                session.messageIds.push({
                    id: body.commandId,
                    hash: messageHash,
                    seq: messageSeq,
                    commandSeq,
                });
            }
            persist();
            sendJson(res, session.kind === 'managed' ? 202 : 201, session.kind === 'managed'
                ? { commandSeq }
                : { seq: messageSeq });
            return;
        }

        if (parts.length === 4 && parts[3] === 'messages' && req.method === 'GET') {
            // The client may read its own message log to replay user bubbles;
            // the worker inbox and command stream stay role-scoped.
            if (!authorizeSession(['client', 'worker'])) return;
            const after = parseAfter(url);
            if (after === null) {
                sendJson(res, 400, { error: 'invalid_after' });
                return;
            }
            sendJson(res, 200, {
                closed: Boolean(session.closedAt),
                messages: session.messages.filter((message) => message.seq > after),
            });
            return;
        }

        if (parts.length === 4 && parts[3] === 'events' && req.method === 'POST') {
            if (!authorizeSession('worker')) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            const body = await readBodyOrRespond(req, res);
            if (!body) return;
            if (session.closedAt) {
                sendJson(res, 409, { error: 'session_closed' });
                return;
            }
            const invalid = validateEvent(body);
            if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
            }
            if (body.eventId !== undefined && session.eventsById.has(body.eventId)) {
                sendJson(res, 200, {
                    seq: session.eventsById.get(body.eventId), duplicate: true,
                });
                return;
            }
            if ((body.type === 'permission-request' || body.type === 'question-request')
                && (session.pendingPermission !== null
                    || session.seenPermissions.has(body.requestId))) {
                sendJson(res, 409, {
                    error: session.pendingPermission !== null
                        ? 'permission_already_pending' : 'permission_request_reused',
                });
                return;
            }
            const seq = session.nextEventSeq;
            session.nextEventSeq += 1;
            if (body.eventId !== undefined) session.eventsById.set(body.eventId, seq);
            const event = { seq, at: new Date().toISOString(), type: body.type };
            if (body.type === 'permission-request') {
                event.requestId = body.requestId;
                event.tool = body.tool;
                if (body.detail !== undefined) event.detail = body.detail;
                if (body.detailTruncated !== undefined) {
                    event.detailTruncated = body.detailTruncated;
                }
                if (body.detailRedacted !== undefined) event.detailRedacted = body.detailRedacted;
            }
            if (body.type === 'question-request') {
                event.requestId = body.requestId;
                event.questions = body.questions;
            }
            if (body.type === 'assistant-message') event.content = body.content;
            if (body.type === 'assistant-message' || body.type === 'assistant-usage'
                || body.type === 'turn-end') {
                if (body.model !== undefined) event.model = body.model;
                if (body.usage !== undefined) {
                    event.usage = { ...body.usage };
                    addUsage(session.usage, body.usage);
                    const model = body.model || session.managedModel
                        || session.provider?.model || 'unknown';
                    session.usageByModel[model] ||= emptyUsage();
                    addUsage(session.usageByModel[model], body.usage);
                }
            }
            if (body.type === 'permission-request') {
                session.pendingPermission = body.requestId;
                session.pendingKind = 'permission';
                session.seenPermissions.add(body.requestId);
            }
            if (body.type === 'question-request') {
                session.pendingPermission = body.requestId;
                session.pendingKind = 'question';
                session.seenPermissions.add(body.requestId);
            }
            if (body.type === 'turn-end') {
                event.status = body.status;
                if (body.error !== undefined) event.error = body.error;
                session.pendingPermission = null;
                session.pendingKind = null;
            }
            session.events.push(event);
            if (body.type === 'permission-request' || body.type === 'question-request') {
                notifyPush({
                    type: 'approval',
                    kind: body.type === 'question-request' ? 'question' : 'permission',
                    sessionId: session.id,
                    requestId: body.requestId,
                });
            }
            if (maxEventsPerSession > 0 && session.events.length > maxEventsPerSession) {
                // Keep the newest events; sequence numbers stay monotonic and
                // eventId de-duplication keeps working for dropped entries.
                session.events.splice(0, session.events.length - maxEventsPerSession);
            }
            schedulePersist();
            sendJson(res, 201, { seq });
            return;
        }

        if (parts.length === 4 && parts[3] === 'events' && req.method === 'GET') {
            if (!authorizeSession('client')) return;
            const after = parseAfter(url);
            if (after === null) {
                sendJson(res, 400, { error: 'invalid_after' });
                return;
            }
            const limit = parseLimit(url);
            if (limit === null) {
                sendJson(res, 400, { error: 'invalid_limit' });
                return;
            }
            const filtered = session.events.filter((event) => event.seq > after);
            const tail = url.searchParams.get('tail') === '1';
            const events = limit > 0
                ? (tail ? filtered.slice(-limit) : filtered.slice(0, limit))
                : filtered;
            sendJson(res, 200, {
                closed: Boolean(session.closedAt),
                events,
                hasMore: events.length < filtered.length,
            });
            return;
        }

        sendJson(res, 404, { error: 'not_found' });
    }

    function groupError(code, status = 400) {
        return Object.assign(new Error(code), { code, status });
    }

    function groupReal(target) {
        try {
            return fs.realpathSync(target);
        } catch {
            return null;
        }
    }

    function groupPathInside(root, candidate) {
        const realRoot = groupReal(root);
        const realCandidate = groupReal(candidate);
        if (!realRoot || !realCandidate) return false;
        const relative = path.relative(realRoot, realCandidate);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    }

    function ensureGroupTimer() {
        if (groupTimer) return;
        groupTimer = setInterval(() => {
            hookStore.sweep();
        }, 1000);
        groupTimer.unref?.();
    }

    function groupSummary(group) {
        const pendingParent = hookStore.listGroupRequests(group.groupId, ['pending_parent']);
        const userPending = hookStore.listGroupRequests(group.groupId, ['user_pending']);
        return {
            ...groupStore.summary(group),
            pendingParent: pendingParent.length,
            userPending: userPending.length,
        };
    }

    function sendGroupFailure(res, error) {
        const status = error?.status || {
            group_auth_failed: 401,
            group_closed: 409,
            group_paused: 409,
            group_revision_stale: 409,
            request_not_child: 404,
            request_not_pending: 409,
            parent_timeout: 409,
            decision_nonce_invalid: 409,
            action_fingerprint_mismatch: 409,
            decision_forbidden: 403,
            delegation_forbidden: 403,
            decision_not_found: 404,
            invalid_answers: 400,
            command_id_conflict: 409,
            group_child_mismatch: 404,
            group_not_found: 404,
            session_closed: 409,
        }[error?.code] || 400;
        sendJson(res, status, { error: error?.code || 'invalid_group_request' });
    }

    function authenticateGroup(token) {
        try {
            return groupStore.authenticate(token);
        } catch (error) {
            throw groupError('group_auth_failed', 401);
        }
    }

    function groupParentUnavailable(group) {
        const parent = sessions.get(group.parentSessionId);
        return Boolean(!parent || parent.closedAt
            || parent.managedState === 'stopped' || parent.managedState === 'failed');
    }

    function registerGroup(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw groupError('invalid_group_registration');
        }
        const {
            groupId, tokenHash, parentTaskId, parentSessionId, projectRoot,
            children, state, revision,
        } = payload;
        if (typeof groupId !== 'string' || !/^grp_[a-f0-9]{16,64}$/.test(groupId)) {
            throw groupError('group_id_invalid');
        }
        if (typeof tokenHash !== 'string' || !GROUP_TOKEN_RE.test(tokenHash)) {
            throw groupError('group_token_invalid');
        }
        if (typeof parentTaskId !== 'string' || !TASK_ID_RE.test(parentTaskId)) {
            throw groupError('group_parent_invalid');
        }
        if (typeof parentSessionId !== 'string' || parentSessionId.length === 0
            || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)
            || !Array.isArray(children)
            || !['active', 'paused', 'closed'].includes(state)
            || !Number.isSafeInteger(revision) || revision < 1) {
            throw groupError('invalid_group_registration');
        }
        let timing;
        try {
            timing = normalizeGroupTiming(payload.timing, groupStore.timing);
        } catch {
            throw groupError('invalid_group_timing');
        }
        const existing = groupStore.get(groupId);
        if (existing && (existing.parentTaskId !== parentTaskId
            || existing.parentSessionId !== parentSessionId)) {
            throw groupError('group_parent_mismatch');
        }
        // State/token sync must survive parent or child closure. A matching
        // existing group may be updated by the registry even when a session has
        // closed (or was evicted); new groups and new children still require a
        // live managed session.
        const parent = sessions.get(parentSessionId);
        if (!existing) {
            if (!parent || parent.kind !== 'managed' || parent.closedAt
                || parent.taskId !== parentTaskId
                || typeof parent.managedCwd !== 'string') {
                throw groupError('group_parent_invalid');
            }
            const parentReal = groupReal(parent.managedCwd);
            const rootReal = groupReal(projectRoot);
            if (!parentReal || !rootReal || parentReal !== rootReal) {
                throw groupError('group_root_mismatch');
            }
        } else if (parent) {
            if (parent.kind !== 'managed' || parent.taskId !== parentTaskId
                || typeof parent.managedCwd !== 'string') {
                throw groupError('group_parent_invalid');
            }
            if (!parent.closedAt) {
                const parentReal = groupReal(parent.managedCwd);
                const rootReal = groupReal(projectRoot);
                if (!parentReal || !rootReal || parentReal !== rootReal) {
                    throw groupError('group_root_mismatch');
                }
            }
        } else if (existing.projectRoot !== projectRoot) {
            throw groupError('group_root_mismatch');
        }
        if (children.length > 64) throw groupError('group_children_invalid');
        const parentAsChild = groupStore.list().find((group) => group.groupId !== groupId
            && group.children.some((entryChild) => entryChild.taskId === parentTaskId));
        if (parentAsChild) throw groupError('group_parent_mismatch');
        const normalizedChildren = [];
        const seen = new Set();
        for (const child of children) {
            if (!child || typeof child !== 'object'
                || typeof child.taskId !== 'string' || !TASK_ID_RE.test(child.taskId)
                || typeof child.sessionId !== 'string' || child.sessionId.length === 0) {
                throw groupError('group_children_invalid');
            }
            if (child.taskId === parentTaskId || seen.has(child.taskId)) {
                throw groupError('group_children_invalid');
            }
            const childSession = sessions.get(child.sessionId);
            const existingChild = existing?.children.some((entryChild) => (
                entryChild.taskId === child.taskId
                && entryChild.sessionId === child.sessionId
            )) === true;
            if (!childSession) {
                if (!existingChild) throw groupError('group_child_mismatch');
            } else {
                if (childSession.kind !== 'managed' || childSession.taskId !== child.taskId
                    || typeof childSession.managedCwd !== 'string') {
                    throw groupError('group_child_mismatch');
                }
                if (childSession.closedAt && !existingChild) {
                    throw groupError('group_child_mismatch');
                }
                if (!groupPathInside(projectRoot, childSession.managedCwd)
                    && !childSession.closedAt) {
                    throw groupError('group_child_outside_root');
                }
            }
            const owner = groupStore.findByChildSession(child.sessionId);
            if (owner && owner.groupId !== groupId) throw groupError('group_child_mismatch');
            const ownerByTask = groupStore.findByChildTask(child.taskId);
            if (ownerByTask && ownerByTask.groupId !== groupId) {
                throw groupError('group_child_mismatch');
            }
            const childAsParent = groupStore.list().find((group) => (
                group.groupId !== groupId && group.parentTaskId === child.taskId
            ));
            if (childAsParent) throw groupError('group_child_mismatch');
            seen.add(child.taskId);
            normalizedChildren.push({ taskId: child.taskId, sessionId: child.sessionId });
        }
        const tokenOwner = [...groupStore.groups.values()]
            .find((group) => group.tokenHash === tokenHash && group.groupId !== groupId);
        if (tokenOwner) throw groupError('group_token_invalid');

        const previousChildren = existing
            ? existing.children.map((child) => child.sessionId) : [];
        const previousState = existing?.state || null;
        const previousToken = existing?.tokenHash || null;
        const group = groupStore.register({
            groupId,
            tokenHash,
            parentTaskId,
            parentSessionId,
            projectRoot: realPath(projectRoot),
            children: normalizedChildren,
            state,
            revision,
            timing,
        });
        hookStore.setGroupBinding(parentSessionId, { groupId, role: 'parent' });
        for (const child of group.children) {
            hookStore.setGroupBinding(child.sessionId, { groupId, role: 'child' });
        }
        for (const sessionId of previousChildren) {
            if (!group.children.some((child) => child.sessionId === sessionId)) {
                hookStore.setGroupBinding(sessionId, null);
            }
        }
        if (!existing) {
            groupStore.audit(groupId, { type: 'group-created', actor: 'computer' });
        }
        if (previousToken && previousToken !== tokenHash) {
            groupStore.audit(groupId, { type: 'group-token-rotated', actor: 'computer' });
        }
        if (previousState !== null && previousState !== state) {
            const type = state === 'paused' ? 'group-paused'
                : (state === 'closed' ? 'group-closed' : 'group-resumed');
            groupStore.audit(groupId, { type, actor: 'computer' });
        }
        for (const child of group.children) {
            if (!previousChildren.includes(child.sessionId)) {
                groupStore.audit(groupId, {
                    type: 'child-added', actor: 'computer', taskId: child.taskId,
                });
            }
        }
        if (state === 'closed') {
            for (const request of hookStore.revokeGroup(groupId)) {
                appendRequestStatus(request, 'revoked', 'system', 'deny');
            }
        }
        ensureGroupTimer();
        persist();
        return group;
    }

    function handleGroupTransition(event) {
        const request = event.request;
        const group = groupStore.get(request.groupId);
        if (!group) return;
        const child = sessions.get(request.sessionId);
        const latencyMs = Math.max(0, Date.now() - Date.parse(request.createdAt));
        if (event.type === 'group-issued') {
            groupStore.audit(group.groupId, {
                type: 'parent-requested',
                actor: 'system',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                trigger: request.trigger,
            });
            if (request.status === 'pending_parent') {
                try {
                    onGroupParentPending?.({
                        groupId: group.groupId,
                        requestId: request.requestId,
                        parentTaskId: group.parentTaskId,
                        parentSessionId: group.parentSessionId,
                        childTaskId: request.taskId,
                        childName: child?.managedName || request.taskId,
                    });
                } catch {
                    // Wake is best effort; the parent inbox is authoritative.
                }
            } else {
                groupStore.audit(group.groupId, {
                    type: 'user-card',
                    actor: 'system',
                    requestId: request.requestId,
                    taskId: request.taskId,
                    risk: request.risk,
                    trigger: request.trigger,
                });
                if (request.trigger === 'group_burst' && request.burstStarted) {
                    notifyPush({
                        type: 'group-burst',
                        groupId: group.groupId,
                        until: groupStore.burstState(group.groupId).until,
                    });
                }
            }
            schedulePersist();
            return;
        }
        if (event.type === 'parent-decided') {
            groupStore.audit(group.groupId, {
                type: 'parent-decided',
                actor: 'parent',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                decision: request.decision,
                reason: request.reason,
                latencyMs,
                result: 'decided',
            });
            appendRequestStatus(request, 'decided', 'parent', request.decision);
            if (request.decision === 'deny') groupStore.noteParentDeny(group.groupId);
            schedulePersist();
            return;
        }
        if (event.type === 'escalated') {
            if (event.trigger === 'parent_escalated') {
                groupStore.audit(group.groupId, {
                    type: 'parent-decided',
                    actor: 'parent',
                    requestId: request.requestId,
                    taskId: request.taskId,
                    risk: request.risk,
                    decision: 'escalate',
                    reason: request.parentReason,
                    latencyMs,
                    result: 'user_pending',
                });
            }
            groupStore.audit(group.groupId, {
                type: event.trigger === 'parent_timeout' ? 'parent-timeout'
                    : (event.trigger === 'parent_unavailable' ? 'parent-unavailable'
                        : 'user-card'),
                actor: 'system',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                trigger: event.trigger,
                latencyMs,
            });
            appendGroupUserCard(request);
            schedulePersist();
            return;
        }
        if (event.type === 'group-invalidated') {
            groupStore.audit(group.groupId, {
                type: 'group-invalidated',
                actor: 'system',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                reason: 'group_child_mismatch',
                result: 'revoked',
            });
            schedulePersist();
            return;
        }
        if (event.type === 'user-decided' || event.type === 'computer-decided') {
            groupStore.audit(group.groupId, {
                type: 'user-decided',
                actor: request.actor,
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                decision: request.decision,
                reason: request.reason,
                latencyMs,
                result: 'decided',
            });
            appendRequestStatus(
                request, 'decided', request.actor || 'user', request.decision,
            );
            schedulePersist();
            return;
        }
        if (event.type === 'user-timeout') {
            groupStore.audit(group.groupId, {
                type: 'user-timeout',
                actor: 'system',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                latencyMs,
                result: 'expired',
            });
            appendRequestStatus(request, 'expired', 'system', 'deny');
            groupUserTimeouts.push({
                sessionId: request.sessionId,
                taskId: request.taskId,
                requestId: request.requestId,
            });
            if (groupUserTimeouts.length > 200) groupUserTimeouts.shift();
            schedulePersist();
            return;
        }
        if (event.type === 'group-expired') {
            groupStore.audit(group.groupId, {
                type: 'user-timeout',
                actor: 'system',
                requestId: request.requestId,
                taskId: request.taskId,
                risk: request.risk,
                result: 'expired',
            });
            appendRequestStatus(request, 'expired', 'system', 'deny');
            schedulePersist();
        }
    }

    function managedTaskInfo(session) {
        return {
            name: session.managedName || session.taskId || session.id,
            project: session.managedCwd || null,
            profile: session.managedProfileId || session.provider?.id || null,
            model: session.managedModel || session.provider?.model || null,
        };
    }

    function taskSummary(session) {
        const lastTurn = [...session.events].reverse()
            .find((event) => event.type === 'turn-end') || null;
        const lastOutput = [...session.events].reverse()
            .find((event) => event.type === 'assistant-message')?.content || '';
        const profileId = session.managedProfileId || session.provider?.id || null;
        const model = session.managedModel || session.provider?.model || null;
        const updatedAt = session.managedUpdatedAt
            || session.events.at(-1)?.at
            || session.createdAt;
        const updatedMs = Date.parse(updatedAt);
        const activeState = ['starting', 'running', 'waiting_approval', 'waiting_input']
            .includes(session.managedState);
        const stale = activeState && Number.isFinite(updatedMs)
            && Date.now() - updatedMs > 120000;
        const childGroup = groupStore.findByChildSession(session.id);
        const parentGroup = groupStore.list()
            .find((group) => group.parentSessionId === session.id) || null;
        const group = childGroup || parentGroup;
        return {
            relaySessionId: session.id,
            taskId: session.taskId,
            kind: session.kind,
            group: group ? {
                groupId: group.groupId,
                role: childGroup ? 'child' : 'parent',
                state: group.state,
            } : null,
            name: session.managedName,
            project: session.managedCwd
                ? { cwd: session.managedCwd, label: path.basename(session.managedCwd) }
                : null,
            profile: profileId ? { id: profileId, label: profileId, model } : null,
            state: session.managedState,
            lastTurn: lastTurn ? { status: lastTurn.status, at: lastTurn.at } : null,
            reasonCode: session.managedReasonCode,
            lastOutput: String(lastOutput).slice(0, 500),
            pending: {
                approval: session.pendingKind === 'permission',
                question: session.pendingKind === 'question',
            },
            control: {
                owner: session.controlOwner,
                localPresent: session.localPresent,
                revision: session.controlRevision,
                canSend: !session.localPresent,
                notificationsMuted: Boolean(session.localPresent),
            },
            freshness: { lastActivityAt: updatedAt, stale },
            guard: {
                ...hookStore.burstState(session.id),
                ...(childGroup ? {
                    groupApprovalBurstFrozen: groupStore.burstState(childGroup.groupId)
                        .approvalBurstFrozen,
                } : {}),
            },
            updatedAt,
        };
    }

    function usageSummary(session) {
        const usage = session.usage || emptyUsage();
        const byModel = session.usageByModel || {};
        const models = Object.keys(byModel);
        const unpriced = priceTable
            ? models.filter((model) => !priceTable[model]) : [];
        let estimatedCostUsd = null;
        if (priceTable && models.length > 0 && unpriced.length === 0) {
            estimatedCostUsd = 0;
            for (const model of models) {
                estimatedCostUsd += usageCost(byModel[model], priceTable[model]);
            }
            estimatedCostUsd = Math.round(estimatedCostUsd * 1e6) / 1e6;
        }
        return {
            ...usage,
            estimatedCostUsd,
            unpricedModels: unpriced,
            pricingConfigured: priceTable !== null,
        };
    }

    function sessionUpdatedAt(session) {
        const candidates = [
            session.managedUpdatedAt,
            session.events.at(-1)?.at,
            session.closedAt,
            session.createdAt,
        ].filter((value) => typeof value === 'string' && Number.isFinite(Date.parse(value)));
        if (candidates.length === 0) return session.createdAt || '';
        return candidates.reduce((latest, value) => (
            Date.parse(value) >= Date.parse(latest) ? value : latest
        ));
    }

    function historySnippet(text, needle) {
        const idx = text.toLowerCase().indexOf(needle);
        const start = Math.max(0, idx - 60);
        const end = Math.min(text.length, idx + needle.length + 140);
        return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
    }

    function historyMatches(session, needle) {
        if (!needle) return { count: 0, matches: [] };
        let count = 0;
        const matches = [];
        const consider = (kind, seq, at, text) => {
            if (typeof text !== 'string' || !text.toLowerCase().includes(needle)) return;
            count += 1;
            if (matches.length < MAX_HISTORY_MATCHES) {
                matches.push({ kind, seq, at, text: historySnippet(text, needle) });
            }
        };
        for (const message of session.messages.slice(-MAX_HISTORY_SCAN_RECORDS)) {
            consider('message', message.seq, message.at, message.content);
        }
        for (const event of session.events.slice(-MAX_HISTORY_SCAN_RECORDS)) {
            if (event.type === 'assistant-message') {
                consider('assistant-message', event.seq, event.at, event.content);
            } else if (event.type === 'permission-request'
                || event.type === 'question-request') {
                consider(event.type, event.seq, event.at,
                    `${event.tool || ''} ${event.detail || ''}`);
            } else if (event.type === 'request-status') {
                consider('request-status', event.seq, event.at,
                    `${event.kind || ''} ${event.status || ''} `
                    + `${event.decision || ''} ${event.actor || ''}`);
            } else if (event.type === 'turn-end') {
                consider('turn-end', event.seq, event.at,
                    `${event.status || ''} ${event.error || ''}`);
            }
        }
        return { count, matches };
    }

    function historyItem(session, needle = null) {
        const lastTurn = [...session.events].reverse()
            .find((event) => event.type === 'turn-end') || null;
        const lastOutput = [...session.events].reverse()
            .find((event) => event.type === 'assistant-message')?.content || '';
        const found = historyMatches(session, needle);
        return {
            sessionId: session.id,
            providerId: session.provider?.id || 'unknown',
            providerLabel: session.managedName
                || session.managedProfileId
                || session.provider?.id || 'unknown',
            kind: session.kind,
            taskId: session.taskId,
            name: session.managedName,
            state: session.managedState,
            closed: Boolean(session.closedAt),
            createdAt: session.createdAt,
            closedAt: session.closedAt,
            updatedAt: sessionUpdatedAt(session),
            messageCount: session.messages.length,
            eventCount: session.events.length,
            lastTurn: lastTurn
                ? { status: lastTurn.status, at: lastTurn.at, error: lastTurn.error || null }
                : null,
            lastOutput: String(lastOutput).slice(0, 500),
            usage: usageSummary(session),
            matchCount: found.count,
            matches: found.matches,
        };
    }

    function historyDetail(session) {
        const messages = session.messages.slice(-MAX_HISTORY_DETAIL_RECORDS).map((message) => ({
            seq: message.seq,
            role: message.role,
            content: String(message.content || '').slice(0, MAX_HISTORY_TEXT_CHARS),
            at: message.at,
            commandId: message.commandId ?? null,
        }));
        const wanted = new Set([
            'assistant-message', 'turn-end', 'permission-request',
            'question-request', 'request-status',
        ]);
        const events = session.events
            .filter((event) => wanted.has(event.type))
            .slice(-MAX_HISTORY_DETAIL_RECORDS)
            .map((event) => {
                const item = { seq: event.seq, at: event.at, type: event.type };
                if (event.content !== undefined) {
                    item.content = String(event.content).slice(0, MAX_HISTORY_TEXT_CHARS);
                }
                if (event.status !== undefined) item.status = event.status;
                if (event.error !== undefined) item.error = event.error;
                if (event.tool !== undefined) item.tool = event.tool;
                if (event.detail !== undefined) {
                    item.detail = String(event.detail).slice(0, MAX_HISTORY_TEXT_CHARS);
                }
                if (event.requestId !== undefined) item.requestId = event.requestId;
                if (event.kind !== undefined) item.kind = event.kind;
                if (event.decision !== undefined) item.decision = event.decision;
                if (event.actor !== undefined) item.actor = event.actor;
                if (event.trigger !== undefined && event.trigger !== null) {
                    item.trigger = event.trigger;
                }
                if (event.parentDecision !== undefined) {
                    item.parentDecision = event.parentDecision;
                }
                if (Array.isArray(event.questions)) item.questions = event.questions;
                return item;
            });
        return {
            session: historyItem(session),
            messages,
            events,
            truncated: session.messages.length > messages.length
                || session.events.length > events.length,
        };
    }

    function buildInbox() {
        const items = [];
        const terminalCutoff = Date.now() - 24 * 60 * 60 * 1000;
        const terminalLimit = 20;
        for (const session of sessions.values()) {
            if (session.kind !== 'managed' || session.closedAt) continue;
            const pending = session.events.find((event) => (
                event.type === 'permission-request' || event.type === 'question-request'
            ) && event.requestId === session.pendingPermission);
            let pendingRequest = null;
            if (pending) {
                try {
                    pendingRequest = hookStore.getRequest(pending.requestId);
                } catch {
                    pendingRequest = null;
                }
            }
            const waitingForParent = pendingRequest?.status === 'pending_parent';
            if (pending && !waitingForParent) {
                const grouped = Boolean(pendingRequest?.groupId);
                items.push({
                    itemId: `inb_${pending.requestId}`,
                    kind: pending.type === 'question-request' ? 'question' : 'approval',
                    relaySessionId: session.id,
                    taskId: session.taskId,
                    requestId: pending.requestId,
                    turnId: null,
                    eventId: null,
                    status: 'pending',
                    blockedAt: pending.at,
                    createdAt: pending.at,
                    expiresAt: pending.expiresAt ?? null,
                    task: managedTaskInfo(session),
                    groupId: pendingRequest?.groupId ?? pending.groupId ?? null,
                    parentTaskId: pendingRequest?.parentTaskId ?? pending.parentTaskId ?? null,
                    childTaskId: pending.childTaskId ?? session.taskId,
                    childName: pending.childName ?? session.managedName,
                    trigger: pendingRequest?.trigger ?? pending.trigger ?? null,
                    parentDecision: pendingRequest?.parentDecision ?? pending.parentDecision ?? 'none',
                    parentReason: pendingRequest?.parentReason ?? pending.parentReason ?? null,
                    deadline: pendingRequest?.expiresAt ?? pending.expiresAt ?? null,
                    payload: {
                        summary: pending.detail || pending.tool || 'Decision required',
                        risk: pending.risk || null,
                        tool: pending.tool || null,
                        nonce: pending.nonce || null,
                        actionFingerprint: pending.actionFingerprint || null,
                        questions: pending.questions || null,
                        groupId: pending.groupId ?? null,
                        parentTaskId: pending.parentTaskId ?? null,
                        childTaskId: pending.childTaskId ?? session.taskId,
                        childName: pending.childName ?? session.managedName,
                        trigger: pending.trigger ?? null,
                        parentDecision: pending.parentDecision ?? 'none',
                        paths: pending.paths || [],
                        diffSummary: pending.diffSummary ?? null,
                        tests: pending.tests || [],
                        riskReasons: pending.riskReasons || [],
                        origin: pending.origin || 'model_proposed',
                        deadline: pendingRequest?.expiresAt ?? pending.expiresAt ?? null,
                        parentDeadline: pendingRequest?.parentDeadline ?? pending.parentDeadline ?? null,
                        audit: grouped && pendingRequest
                            ? groupStore.auditForRequest(pendingRequest.groupId, pending.requestId)
                            : [],
                    },
                    allowedActions: grouped && pendingRequest
                        ? pendingRequest.allowedActions : (pending.allowedActions || []),
                    dedupeKey: `request:${pending.requestId}`,
                });
            }
            const terminal = new Map();
            for (const statusEvent of session.events) {
                if (statusEvent.type !== 'request-status'
                    || !['decided', 'consumed', 'expired', 'revoked'].includes(statusEvent.status)) {
                    continue;
                }
                terminal.set(statusEvent.requestId, statusEvent);
            }
            const retained = [...terminal.entries()]
                .filter(([, event]) => Date.parse(event.at) >= terminalCutoff)
                .sort((a, b) => b[1].seq - a[1].seq)
                .slice(0, terminalLimit);
            for (const [requestId, statusEvent] of retained) {
                if (pending && pending.requestId === requestId) continue;
                const kind = statusEvent.kind === 'question' ? 'question' : 'approval';
                items.push({
                    itemId: `inb_${requestId}`,
                    kind,
                    relaySessionId: session.id,
                    taskId: session.taskId,
                    requestId,
                    turnId: null,
                    eventId: `evt-${statusEvent.seq}`,
                    status: statusEvent.status,
                    blockedAt: null,
                    createdAt: statusEvent.at,
                    expiresAt: null,
                    task: managedTaskInfo(session),
                    payload: {
                        summary: statusEvent.status,
                        risk: null,
                        tool: null,
                        decision: statusEvent.decision || null,
                    },
                    allowedActions: [],
                    dedupeKey: `request:${requestId}`,
                });
            }
            const lastTurn = [...session.events].reverse().find((event) => event.type === 'turn-end');
            if (lastTurn && (lastTurn.status === 'completed' || lastTurn.status === 'failed')) {
                const kind = lastTurn.status === 'failed' ? 'failure' : 'completion';
                items.push({
                    itemId: `evt_${session.id}_${lastTurn.seq}`,
                    kind,
                    relaySessionId: session.id,
                    taskId: session.taskId,
                    requestId: null,
                    turnId: kind === 'completion' ? `turn_${lastTurn.seq}` : null,
                    eventId: `evt-${lastTurn.seq}`,
                    status: 'event',
                    blockedAt: null,
                    createdAt: lastTurn.at,
                    expiresAt: null,
                    task: managedTaskInfo(session),
                    payload: { summary: lastTurn.error || lastTurn.status, risk: null, tool: null },
                    allowedActions: ['open'],
                    dedupeKey: `${kind}:${session.id}:${lastTurn.seq}`,
                });
            }
        }
        for (const group of groupStore.list()) {
            for (const summary of groupStore.summariesFor(group.groupId)) {
                if (Date.parse(summary.createdAt) < terminalCutoff) continue;
                const parent = sessions.get(group.parentSessionId);
                items.push({
                    itemId: summary.itemId,
                    kind: 'summary',
                    relaySessionId: group.parentSessionId,
                    taskId: group.parentTaskId,
                    requestId: null,
                    turnId: null,
                    eventId: null,
                    status: 'event',
                    blockedAt: null,
                    createdAt: summary.createdAt,
                    expiresAt: null,
                    groupId: group.groupId,
                    parentTaskId: group.parentTaskId,
                    childTaskId: null,
                    childName: null,
                    trigger: 'parent_denied_three_times',
                    parentDecision: null,
                    parentReason: null,
                    deadline: null,
                    task: managedTaskInfo(parent || {}),
                    payload: {
                        summary: summary.payload?.summary || 'parent_denied_three_times',
                        risk: null,
                        tool: null,
                        count: summary.payload?.count ?? null,
                    },
                    allowedActions: [],
                    dedupeKey: summary.itemId,
                });
            }
        }
        items.sort((a, b) => {
            const aPending = a.status === 'pending';
            const bPending = b.status === 'pending';
            if (aPending !== bPending) return aPending ? -1 : 1;
            if (aPending) return String(a.blockedAt).localeCompare(String(b.blockedAt));
            return String(b.createdAt).localeCompare(String(a.createdAt));
        });
        return items;
    }

    function registerManagedTask({
        sessionId, taskId, hookToken, cwd, owner = 'phone',
        name = null, profileId = null, model = null,
    }) {
        const session = sessions.get(sessionId);
        if (!session) throw new Error('session_not_found');
        if (session.kind === 'managed') throw new Error('TASK_ALREADY_REGISTERED');
        if (session.closedAt) throw new Error('session_closed');
        const binding = hookStore.registerTask({
            sessionId, taskId, hookToken, cwd, owner,
        });
        session.kind = 'managed';
        session.taskId = taskId;
        session.managedCwd = cwd;
        session.managedName = name;
        session.managedProfileId = profileId;
        session.managedModel = model;
        session.controlOwner = owner;
        session.controlRevision = 1;
        session.localPresent = false;
        session.managedState = 'starting';
        session.managedUpdatedAt = new Date().toISOString();
        persist();
        return binding;
    }

    function setManagedState(sessionId, { state, reasonCode = null, reasonMessage = null }) {
        const session = sessions.get(sessionId);
        if (!session || session.kind !== 'managed') return false;
        session.managedState = state;
        session.managedReasonCode = reasonCode;
        session.managedReasonMessage = reasonMessage;
        session.managedUpdatedAt = new Date().toISOString();
        persist();
        return true;
    }

    function sendHookFailure(res, error) {
        const status = {
            hook_unauthorized: 401,
            hook_session_mismatch: 403,
            decision_owner_mismatch: 403,
            decision_forbidden: 403,
            decision_not_found: 404,
            decision_not_pending: 409,
            decision_consumed: 409,
            decision_nonce_invalid: 409,
            action_fingerprint_mismatch: 409,
            TASK_ALREADY_REGISTERED: 409,
            group_child_mismatch: 409,
            group_paused: 409,
            group_closed: 409,
            parent_timeout: 409,
            user_timeout: 409,
        }[error?.code] || 400;
        sendJson(res, status, { error: error?.code || 'invalid_hook_request' });
    }

    function appendRequestStatus(request, status, actor, decision = null) {
        const session = sessions.get(request.sessionId);
        if (!session) return;
        const seq = session.nextEventSeq;
        session.nextEventSeq += 1;
        session.events.push({
            seq,
            at: new Date().toISOString(),
            type: 'request-status',
            requestId: request.requestId,
            kind: request.kind || 'permission',
            status,
            decision,
            actor,
            actionFingerprint: request.actionFingerprint,
        });
        schedulePersist();
    }

    function appendCommandStatus(session, commandId, status, reason = null) {
        if (!session || !commandId) return null;
        const seq = session.nextEventSeq;
        session.nextEventSeq += 1;
        const event = {
            seq,
            at: new Date().toISOString(),
            type: 'command-status',
            commandId,
            status,
            reason,
        };
        session.events.push(event);
        schedulePersist();
        return event;
    }

    function buildApprovalEvent(request, session, seq) {
        const question = request.kind === 'question';
        const paths = [];
        for (const key of ['file_path', 'path', 'notebook_path']) {
            if (typeof request.action?.[key] === 'string') paths.push(request.action[key]);
        }
        return {
            seq,
            at: new Date().toISOString(),
            type: question ? 'question-request' : 'permission-request',
            requestId: request.requestId,
            tool: request.tool,
            detail: request.action?.command || request.tool,
            action: request.action,
            actionFingerprint: request.actionFingerprint,
            risk: request.risk,
            riskReasons: [`risk_${request.risk}`],
            pinnedOwner: request.pinnedOwner,
            allowedActions: request.allowedActions,
            nonce: request.nonce,
            questions: question ? request.questions : undefined,
            status: 'pending',
            expiresAt: request.expiresAt,
            groupId: request.groupId ?? null,
            parentTaskId: request.parentTaskId ?? null,
            childTaskId: request.taskId,
            childName: session.managedName || request.taskId,
            trigger: request.trigger ?? null,
            parentDecision: request.parentDecision ?? 'none',
            parentReason: request.parentReason ?? null,
            parentDeadline: request.parentDeadline ?? null,
            origin: 'model_proposed',
            paths,
            diffSummary: request.tool === 'Bash' ? null : `${request.tool} ${paths[0] || ''}`.trim(),
            tests: [],
        };
    }

    function appendManagedApproval(request, { silent = false } = {}) {
        const session = sessions.get(request.sessionId);
        if (!session) throw Object.assign(new Error('session_not_found'), { code: 'session_not_found' });
        if (session.closedAt) throw Object.assign(new Error('session_closed'), { code: 'session_closed' });
        const question = request.kind === 'question';
        let seq = null;
        if (!silent) {
            seq = session.nextEventSeq;
            session.nextEventSeq += 1;
            session.events.push(buildApprovalEvent(request, session, seq));
        }
        session.pendingPermission = request.requestId;
        session.pendingKind = question ? 'question' : 'permission';
        session.seenPermissions.add(request.requestId);
        session.managedState = question ? 'waiting_input' : 'waiting_approval';
        session.managedUpdatedAt = new Date().toISOString();
        appendRequestStatus(request, 'issued', 'system');
        if (!silent && request.trigger !== 'group_burst') {
            notifyPush({
                type: 'approval',
                kind: question ? 'question' : 'permission',
                sessionId: session.id,
                requestId: request.requestId,
            });
        }
        schedulePersist();
        return seq;
    }

    // A pending-parent card is silent on the phone. It is appended only when
    // the parent escalates, times out or is unavailable, so the chat card and
    // the inbox card carry the same actionable allowedActions.
    function appendGroupUserCard(request) {
        const session = sessions.get(request.sessionId);
        if (!session || session.closedAt) return null;
        const seq = session.nextEventSeq;
        session.nextEventSeq += 1;
        session.events.push(buildApprovalEvent(request, session, seq));
        session.managedState = request.kind === 'question'
            ? 'waiting_input' : 'waiting_approval';
        session.managedUpdatedAt = new Date().toISOString();
        if (request.trigger !== 'group_burst') {
            notifyPush({
                type: 'approval',
                kind: request.kind === 'question' ? 'question' : 'permission',
                sessionId: session.id,
                requestId: request.requestId,
            });
        }
        schedulePersist();
        return seq;
    }

    function appendManagedEvent(sessionId, body) {
        const session = sessions.get(sessionId);
        if (!session || session.closedAt) return null;
        if (!body || (body.type !== 'assistant-message'
            && body.type !== 'assistant-usage' && body.type !== 'turn-end')) {
            return null;
        }
        if (body.eventId !== undefined && session.eventsById.has(body.eventId)) {
            return { seq: session.eventsById.get(body.eventId), duplicate: true };
        }
        const event = { seq: session.nextEventSeq, at: new Date().toISOString(), type: body.type };
        if (body.type === 'assistant-message') {
            if (typeof body.content !== 'string' || body.content.length === 0
                || body.content.length > 100000) return null;
            event.content = body.content;
        }
        if (body.type === 'assistant-usage') {
            if (body.usage === undefined || !validUsage(body.usage)) return null;
        }
        if (body.type === 'turn-end') {
            if (!TURN_STATUSES.has(body.status)) return null;
            event.status = body.status;
            if (body.error !== undefined) event.error = String(body.error).slice(0, 200);
            session.pendingPermission = null;
            session.pendingKind = null;
            session.managedState = body.status === 'completed' ? 'completed' : 'failed';
            session.managedUpdatedAt = new Date().toISOString();
        }
        if (body.model !== undefined && isText(body.model, 128)) {
            event.model = body.model;
        }
        // Managed transcript events are internal and must not be lost because
        // one optional usage field is malformed: drop the usage, keep the text,
        // turn-end and command-execution semantics.
        if (body.usage !== undefined && validUsage(body.usage)) {
            event.usage = { ...body.usage };
            addUsage(session.usage, body.usage);
            const model = event.model || session.managedModel
                || session.provider?.model || 'unknown';
            session.usageByModel[model] ||= emptyUsage();
            addUsage(session.usageByModel[model], body.usage);
        }
        session.nextEventSeq += 1;
        if (body.eventId !== undefined) session.eventsById.set(body.eventId, event.seq);
        session.events.push(event);
        if (maxEventsPerSession > 0 && session.events.length > maxEventsPerSession) {
            session.events.splice(0, session.events.length - maxEventsPerSession);
        }
        // A consumed allow/answer command becomes executed only after the child
        // produces its next transcript event; a consumed deny is executed at
        // consumption.
        const queued = pendingGroupExecutions.get(sessionId);
        if (queued && (body.type === 'assistant-message' || body.type === 'turn-end')) {
            for (const entry of queued) {
                groupStore.setCommandStatus(entry.groupId, entry.commandId, 'executed');
            }
            pendingGroupExecutions.delete(sessionId);
        }
        schedulePersist();
        return { seq: event.seq };
    }

    function readManagedInput(sessionId) {
        const session = sessions.get(sessionId);
        if (!session || session.kind !== 'managed' || session.closedAt) return null;
        const commands = session.commands.filter((command) => command.seq > session.workerCommandSeq);
        if (session.localPresent) {
            return {
                messages: [],
                commands: commands.filter((command) => command.type === 'stop'),
                messageSeq: session.nextMessageSeq - 1,
                commandSeq: session.nextCommandSeq - 1,
            };
        }
        return {
            messages: session.messages.filter((message) => message.seq > session.workerMessageSeq),
            commands,
            messageSeq: session.nextMessageSeq - 1,
            commandSeq: session.nextCommandSeq - 1,
        };
    }

    function appendControlEvent(session) {
        const seq = session.nextEventSeq;
        session.nextEventSeq += 1;
        session.events.push({
            seq,
            at: new Date().toISOString(),
            type: 'control-changed',
            owner: session.controlOwner,
            localPresent: session.localPresent,
            revision: session.controlRevision,
        });
        schedulePersist();
    }

    function isSessionClosed(sessionId) {
        return Boolean(sessions.get(sessionId)?.closedAt);
    }

    function setLocalPresence(sessionId, localPresent) {
        const session = sessions.get(sessionId);
        if (!session || session.kind !== 'managed') return false;
        const next = Boolean(localPresent);
        if (session.localPresent === next) return true;
        session.localPresent = next;
        // Presence and HookStore ownership must stay one source of truth.
        const owner = next ? 'computer' : 'phone';
        const binding = hookStore.setOwner(session.id, owner);
        session.controlOwner = owner;
        session.controlRevision = binding.revision;
        appendControlEvent(session);
        persist();
        return true;
    }

    function ackManagedInput(sessionId, { messageSeq, commandSeq }) {
        const session = sessions.get(sessionId);
        if (!session) return false;
        const maxMessage = session.nextMessageSeq - 1;
        const maxCommand = session.nextCommandSeq - 1;
        if (!Number.isSafeInteger(messageSeq) || messageSeq < 0 || messageSeq > maxMessage
            || !Number.isSafeInteger(commandSeq) || commandSeq < 0 || commandSeq > maxCommand) {
            return false;
        }
        if (messageSeq < session.workerMessageSeq || commandSeq < session.workerCommandSeq) {
            return false;
        }
        const previousMessage = session.workerMessageSeq;
        const previousCommand = session.workerCommandSeq;
        session.workerMessageSeq = messageSeq;
        session.workerCommandSeq = commandSeq;
        for (const message of session.messages) {
            if (message.seq > previousMessage && message.seq <= messageSeq && message.commandId) {
                appendCommandStatus(session, message.commandId, 'consumed');
            }
        }
        for (const command of session.commands) {
            if (command.seq > previousCommand && command.seq <= commandSeq
                && command.type === 'stop' && command.commandId) {
                appendCommandStatus(session, command.commandId, 'executed');
                if (command.groupId && command.groupCommandId) {
                    groupStore.setCommandStatus(
                        command.groupId, command.groupCommandId, 'executed',
                    );
                }
            }
        }
        persist();
        return true;
    }

    function failManagedCommand(sessionId, commandSeq, reason = 'failed') {
        const session = sessions.get(sessionId);
        if (!session) return false;
        const command = session.commands.find(
            (item) => item.seq === commandSeq && item.commandId,
        );
        if (!command) return false;
        appendCommandStatus(session, command.commandId, 'failed', reason);
        if (command.groupId && command.groupCommandId) {
            groupStore.setCommandStatus(command.groupId, command.groupCommandId, 'failed', reason);
        }
        persist();
        return true;
    }

    function clearManagedApproval(requestId) {
        const session = [...sessions.values()].find(
            (candidate) => candidate.pendingPermission === requestId,
        );
        if (!session) return;
        session.pendingPermission = null;
        session.pendingKind = null;
        if (session.managedState === 'waiting_approval'
            || session.managedState === 'waiting_input') session.managedState = 'running';
        session.managedUpdatedAt = new Date().toISOString();
        schedulePersist();
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch(() => {
            if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
            else res.destroy();
        });
    });

    const actualPort = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
    });
    const urlHost = host === '::1' ? '[::1]' : host;
    return {
        server,
        host,
        port: actualPort,
        url: `http://${urlHost}:${actualPort}`,
        get pairingCode() { return code; },
        get pairToken() { return pair; },
        managerToken: manager,
        get providerCatalog() { return normalizeProviderCatalog(providerSource()); },
        sessions,
        groupStore,
        registerManagedTask,
        registerGroup,
        takeGroupUserTimeouts: () => {
            const taken = groupUserTimeouts.splice(0);
            if (taken.length > 0) persist();
            return taken;
        },
        setManagedState,
        appendManagedEvent,
        readManagedInput,
        ackManagedInput,
        failManagedCommand,
        setLocalPresence,
        isSessionClosed,
        stateFile,
        get pairingConsumed() { return pairingConsumed; },
        get persistError() { return lastPersistError; },
        tokenTtlMs,
        rateLimit,
        close: () => new Promise((resolve, reject) => {
            if (persistTimer) {
                clearTimeout(persistTimer);
                persistTimer = null;
            }
            if (groupTimer) {
                clearInterval(groupTimer);
                groupTimer = null;
            }
            let persistError = null;
            try {
                persist();
            } catch (error) {
                persistError = error;
            }
            server.close(() => (persistError ? reject(persistError) : resolve()));
            server.closeAllConnections?.();
        }),
    };
}
