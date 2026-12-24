// What a doc says in one line, for the library's rows (GET /api/docs `excerpt`).
import { describe, expect, it } from 'vitest';
import { excerptOf } from '../../../src/services/docs/docSearch.service';

describe('excerptOf', () => {
    it('leaves out the headings and starts with the first real sentence', () => {
        expect(excerptOf('Part 1\nWhy names need addresses at all\nComputers find each other by IP address.\nA name is easier to keep.')).toBe(
            'Computers find each other by IP address.',
        );
    });
    it('keeps what there is when a doc has only short lines', () => {
        expect(excerptOf('Ideas\nTry a heap')).toBe('Ideas Try a heap');
        expect(excerptOf('')).toBe('');
    });
    it('skips the title said again and the source of a diagram', () => {
        expect(excerptOf('Load balancing\nflowchart LR\nA[Browser] --> B[DNS server of the provider]\nA balancer spreads the requests over servers.', 'Load balancing')).toBe(
            'A balancer spreads the requests over servers.',
        );
    });
    it('is never longer than a row can show', () => {
        expect(excerptOf(`${'word '.repeat(200)}end.`).length).toBeLessThanOrEqual(180);
    });
});
