// Shared canonical JSON and packet-hash helpers for review packets.
// No network, no approval decision, no private state.
import crypto from 'node:crypto';
import fs from 'node:fs';

export function sha256(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

// Canonical JSON: sorted object keys, UTF-8, no insignificant whitespace.
export function canonical(value) {
    if (value === undefined) return 'null';
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonical(item)).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        const fields = Object.keys(value)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
        return `{${fields.join(',')}}`;
    }
    return JSON.stringify(value);
}

// The packet_hash field itself is excluded from the hash input.
export function packetHash(packet) {
    const copy = { ...packet };
    delete copy.packet_hash;
    return sha256(Buffer.from(canonical(copy), 'utf8'));
}

export function loadJson(file, label = 'JSON') {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new Error(`cannot read ${label}: ${error.code || 'read error'}`);
    }
    try {
        return JSON.parse(text);
    } catch {
        // Do not echo the parser diagnostic: it can include input fragments.
        throw new Error(`${label} is not valid JSON`);
    }
}
