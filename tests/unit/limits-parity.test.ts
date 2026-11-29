// ECOSYSTEM_AUDIT_PLAN rule 1 (11-29): the MCP package's copy of the shared limits (mcp/src/limits.ts) says the same
// numbers as the backend's constants. The hook once sent commit subjects the server's door refused, and a tool took
// 600 minutes where the server took 1440: each side had its own number.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as sessions from '../../src/services/learningDb/sessions.service';
import * as plan from '../../src/services/learning/plan';
import * as work from '../../src/services/buddy/work';

const MCP_LIMITS = path.resolve(__dirname, '../../../mcp/src/limits.ts');

/** The backend files the MCP copy may name (a new one is added here with its import). */
const MODULES: Record<string, Record<string, unknown>> = {
    'services/learningDb/sessions.service.ts': sessions,
    'services/learning/plan.ts': plan,
    'services/buddy/work.ts': work,
};

interface Line {
    name: string;
    value: number;
    file: string;
    constant: string;
}

function mcpLimits(): Line[] {
    const text = readFileSync(MCP_LIMITS, 'utf8');
    const lines: Line[] = [];
    for (const m of text.matchAll(/^\s*(\w+):\s*(\d+),\s*\/\/\s*backend:\s*(\S+)\s+(\w+)\s*$/gm)) {
        lines.push({ name: m[1]!, value: Number(m[2]), file: m[3]!, constant: m[4]! });
    }
    return lines;
}

describe('the MCP package and the backend share their limits', () => {
    const lines = mcpLimits();

    it('mcp/src/limits.ts names a backend constant for every limit', () => {
        expect(lines.length).toBeGreaterThanOrEqual(10);
        // Every entry of the object has the comment the test reads (a line without it would go unchecked).
        const entries = readFileSync(MCP_LIMITS, 'utf8').match(/^\s*\w+:\s*\d+,/gm) ?? [];
        expect(entries.length).toBe(lines.length);
    });

    it('every limit matches the backend constant it names', () => {
        for (const l of lines) {
            const mod = MODULES[l.file];
            expect(mod, `mcp/src/limits.ts names ${l.file}: add it to MODULES`).toBeDefined();
            expect(mod![l.constant], `${l.name}: ${l.file} ${l.constant}`).toBe(l.value);
        }
    });
});
