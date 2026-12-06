// Content patterns used before a review packet is emitted. These scan the
// changed diff, current changed files and the captured test log; a hit rejects
// the packet without echoing the matched value.
export const CONTENT_PATTERNS = [
    { name: 'private-key', regex: /BEGIN [A-Z ]*PRIVATE KEY/ },
    { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'github-token', regex: /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/ },
    {
        name: 'jwt',
        regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    },
    { name: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
    {
        name: 'secret-assignment',
        regex: /\b[A-Za-z0-9_.-]*(?:api[ _.-]?key|secret|token|password|passwd|pwd)[A-Za-z0-9_.-]*\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{16,}/i,
    },
    {
        name: 'hex-credential-assignment',
        regex: /\b[A-Za-z0-9_.-]*(?:api[ _.-]?key|secret|token|password|passwd|pwd|nonce)[A-Za-z0-9_.-]*\s*[:=]\s*['"]?[a-fA-F0-9]{32,64}\b/i,
    },
    {
        name: 'base64-token-assignment',
        regex: /\b[A-Za-z0-9_.-]*(?:api[ _.-]?key|secret|token|password|passwd|pwd)[A-Za-z0-9_.-]*\s*[:=]\s*['"]?[A-Za-z0-9+/]{32,}={0,2}/i,
    },
    { name: 'hex-64-token', regex: /\b[a-fA-F0-9]{64}\b/ },
    { name: 'sk-token', regex: /\bsk-[A-Za-z0-9_-]{16,}/ },
    { name: 'hex-48-token', regex: /\b[a-fA-F0-9]{48}\b/ },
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
    if (!buffer || buffer.length === 0) return [];
    const hits = new Set();
    const binary = buffer.includes(0);
    const chunkSize = 1024 * 1024;
    const overlap = 4096;
    for (let offset = 0; offset < buffer.length; offset += chunkSize - overlap) {
        const end = Math.min(buffer.length, offset + chunkSize);
        const slice = buffer.subarray(offset, end);
        const texts = [slice.toString(binary ? 'latin1' : 'utf8')];
        if (binary) {
            texts.push(slice.toString('utf16le'));
            if (slice.length % 2 === 0) {
                const swapped = Buffer.from(slice);
                swapped.swap16();
                texts.push(swapped.toString('utf16le'));
            }
        }
        for (const text of texts) {
            for (const name of scanText(text)) hits.add(name);
        }
        if (end === buffer.length) break;
    }
    return [...hits];
}
