// Task-level model routing. These values affect one managed task only; they
// never replace the profile endpoint, key or config directory.
import { validModelId } from '../native/profiles.mjs';

export const CONTEXT_SUFFIX_RE = /^\[[A-Za-z0-9][A-Za-z0-9._-]{0,15}\]$/;
const EXISTING_SUFFIX_RE = /(\[[A-Za-z0-9._-]{1,16}\])$/;

function fail(code) {
    const error = new Error(code);
    error.code = code;
    throw error;
}

export function normalizeTaskRouting({
    model = undefined,
    alias = undefined,
    subagentModel = undefined,
    contextSuffix = undefined,
} = {}) {
    if (model !== undefined && alias !== undefined) fail('MSC_ROUTING_CONFLICT');
    const chosen = model ?? alias;
    if (chosen === undefined || chosen === null) fail('MSC_MODEL_REQUIRED');
    if (!validModelId(chosen)) fail('MSC_ROUTING_MODEL_INVALID');
    if (subagentModel !== undefined && !validModelId(subagentModel)) {
        fail('MSC_ROUTING_SUBAGENT_INVALID');
    }
    let effective = chosen;
    if (contextSuffix !== undefined) {
        if (!CONTEXT_SUFFIX_RE.test(contextSuffix)) fail('MSC_ROUTING_SUFFIX_INVALID');
        const existing = EXISTING_SUFFIX_RE.exec(effective)?.[1];
        if (existing !== undefined && existing !== contextSuffix) {
            fail('MSC_ROUTING_SUFFIX_CONFLICT');
        }
        if (existing === undefined) effective = `${effective}${contextSuffix}`;
        if (!validModelId(effective)) fail('MSC_ROUTING_MODEL_INVALID');
    }
    return {
        model: effective,
        alias: alias ?? null,
        subagentModel: subagentModel ?? null,
        contextSuffix: contextSuffix ?? null,
    };
}

export function routingEnv(routing, env) {
    if (!routing?.subagentModel) return { ...env };
    return { ...env, CLAUDE_CODE_SUBAGENT_MODEL: routing.subagentModel };
}
