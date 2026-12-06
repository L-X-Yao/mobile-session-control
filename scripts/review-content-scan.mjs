// Content patterns used before a review packet is emitted. These scan the
// changed diff, current changed files and the captured test log; a hit rejects
// the packet without echoing the matched value.
export const CONTENT_PATTERNS = [
    { name: 'private-key', regex: /BEGIN [A-Z ]*PRIVATE KEY/ },
    { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'github-token', regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
    {
        name: 'jwt',
        regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    },
    { name: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
    {
        name: 'secret-assignment',
        regex: /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{16,}/i,
    },
    { name: 'sk-token', regex: /\bsk-[A-Za-z0-9_-]{16,}/ },
    { name: 'hex-48-token', regex: /\b[a-f0-9]{48}\b/ },
];

export function scanText(text) {
    const hits = [];
    for (const pattern of CONTENT_PATTERNS) {
        pattern.regex.lastIndex = 0;
        if (pattern.regex.test(text)) hits.push(pattern.name);
    }
    return hits;
}

export function scanBuffer(buffer) {
    if (!buffer || buffer.length > 2 * 1024 * 1024 || buffer.includes(0)) return [];
    return scanText(buffer.toString('utf8'));
}
