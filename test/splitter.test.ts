import { describe, expect, it } from 'vitest';
import { applyAuthoritativeOrder, materializeOrder, normalizeOrder } from '../src/ordering/sorter';
import { createSplitter, groupBySplitters, parseSplitter, placeTokens, sectionTokens, splitterLabel, splitterToken } from '../src/ordering/splitter';

const a = splitterToken({ id: 'one', name: '' });
const b = splitterToken({ id: 'two', name: 'Group ---' });
const entries = ['z.py', 'a.py', 'hidden.py', 'b.py'].map((name) => ({ name, isDirectory: false, modifiedTime: undefined }));

describe('splitter identity and appearance', () => {
    it('supports independent duplicate names including unnamed splitters', () => {
        const first = createSplitter('');
        const second = createSplitter('');
        expect(first).not.toBe(second);
        expect(normalizeOrder([first, second, first])).toEqual([first, second]);
        expect(parseSplitter(first)?.name).toBe('');
    });
    it('normalizes duplicate shorthand deterministically without conflating them', () => {
        const input = ['//', '//', '// Group ---', '// Group ---', '*'];
        const normalized = normalizeOrder(input);
        expect(new Set(normalized).size).toBe(5);
        expect(normalizeOrder(input)).toEqual(normalized);
        expect(normalizeOrder(normalized)).toEqual(normalized);
        expect(normalized.slice(0, 4).map((token) => parseSplitter(token)?.name)).toEqual(['', '', 'Group ---', 'Group ---']);
    });
    it('round-trips labels and canonical identities', () => {
        const spec = { id: 'some-id', name: '🧩 Group / [A] ─── : # %' };
        expect(parseSplitter(splitterToken(spec))).toEqual(spec);
        expect(parseSplitter('real-file.py')).toBeUndefined();
    });
    it('renders whitespace, horizontal lines, names, and arbitrary Unicode', () => {
        expect(splitterLabel('')).toBe('\u00a0');
        expect(splitterLabel('---')).toBe('───');
        expect(splitterLabel('Group A---')).toBe('Group A───');
        expect(splitterLabel('🧩 A-B ═══')).toBe('🧩 A-B ═══');
    });
    it('approximates small capitals in compact primary labels only', () => {
        expect(splitterLabel('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'small')).toBe('ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡxʏᴢ');
        expect(splitterLabel('Group A---', 'small')).toBe('ɢʀᴏᴜᴘ ᴀ───');
        expect(splitterLabel('Group A---', 'normal')).toBe('Group A───');
        expect(splitterLabel('', 'small')).toBe('\u00a0');
        expect(splitterLabel('---', 'small')).toBe('───');
    });
    it('preserves non-ASCII text, combining marks and symbols in compact labels', () => {
        expect(splitterLabel('É e\u0301 فارسی 中文 🧩 123! /', 'small')).toBe('É e\u0301 فارسی 中文 🧩 ¹²³! /');
    });
    it('supports tiny raised glyphs with small-cap fallback while preserving symbols and combining sequences', () => {
        expect(splitterLabel('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'tiny')).toBe('ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖꞯʳˢᵗᵘᵛʷˣʸᶻ');
        expect(splitterLabel('Group A---', 'tiny')).toBe('ᵍʳᵒᵘᵖ ᵃ───');
        expect(splitterLabel('', 'tiny')).toBe('\u00a0');
        expect(splitterLabel('É e\u0301 فارسی 中文 🧩 123! /', 'tiny')).toBe('É e\u0301 فارسی 中文 🧩 ¹²³! /');
    });
    it('renders every ASCII digit in both compact presets and preserves normal spelling', () => {
        expect(splitterLabel('0123456789', 'tiny')).toBe('⁰¹²³⁴⁵⁶⁷⁸⁹');
        expect(splitterLabel('0123456789', 'small')).toBe('⁰¹²³⁴⁵⁶⁷⁸⁹');
        expect(splitterLabel('0123456789', 'normal')).toBe('0123456789');
        expect(splitterLabel('1d', 'tiny')).toBe('¹ᵈ');
        expect(splitterLabel('Group 12---', 'tiny')).toBe('ᵍʳᵒᵘᵖ ¹²───');
        expect(splitterLabel('1\uFE0F\u20E3 ۱۲۳', 'tiny')).toBe('1\uFE0F\u20E3 ۱۲۳');
    });
});

describe('splitter-aware authoritative order', () => {
    it('groups successive entries and leaves the prefix ungrouped', () => {
        const tokens = ['a.py', a, 'b.py', b, 'z.py', '*'];
        const names = new Set(entries.map((entry) => entry.name));
        expect(groupBySplitters(tokens, (token) => names.has(token) ? token : undefined)).toEqual([
            'a.py', { splitter: { id: 'one', name: '' }, members: ['b.py'] },
            { splitter: { id: 'two', name: 'Group ---' }, members: ['z.py'] },
        ]);
    });
    it('keeps consecutive and trailing empty splitters', () => {
        expect(groupBySplitters<string>([a,b], () => undefined)).toEqual([
            { splitter: { id: 'one', name: '' }, members: [] },
            { splitter: { id: 'two', name: 'Group ---' }, members: [] },
        ]);
    });
    it('preserves wildcard placement, excluded entries and missing tokens for mutations', () => {
        expect(materializeOrder(entries, ['z.py', a, '*', b, 'missing.py'], 'mixed')).toEqual([
            'z.py', a, 'a.py', 'b.py', 'hidden.py', '*', b, 'missing.py',
        ]);
    });
    it('appends unlisted entries when no wildcard was explicitly configured', () => {
        expect(materializeOrder(entries, ['z.py', a, 'b.py'], 'mixed')).toEqual([
            'z.py', a, 'b.py', 'a.py', 'hidden.py', '*',
        ]);
    });
    it('keeps the physical sorter compatible and never returns virtual rows', () => {
        expect(applyAuthoritativeOrder(entries, ['z.py', a, '*', b, 'b.py'], 'mixed').map((entry) => entry.name))
            .toEqual(['z.py', 'a.py', 'hidden.py', 'b.py']);
    });
    it('moves a boundary independently of its following entries', () => {
        expect(placeTokens(['a.py', a, 'b.py', b, 'z.py', '*'], [a], 'b.py', true))
            .toEqual(['a.py', 'b.py', a, b, 'z.py', '*']);
    });
    it('moves a resource across a boundary without changing the boundary identity', () => {
        expect(placeTokens(['a.py', a, 'b.py', '*', b, 'z.py'], ['a.py'], a, true))
            .toEqual([a, 'a.py', 'b.py', '*', b, 'z.py']);
    });
    it('moves whole sections with wildcard and stale metadata intact', () => {
        const order = ['a.py', a, 'b.py', '*', 'missing.py', b, 'z.py'];
        expect(sectionTokens(order, a)).toEqual([a, 'b.py', '*', 'missing.py']);
        expect(placeTokens(order, sectionTokens(order, a), 'z.py', true))
            .toEqual(['a.py', b, 'z.py', a, 'b.py', '*', 'missing.py']);
    });
    it('does not drop tokens when a requested anchor disappeared or is selected', () => {
        const order = [a, 'a.py', '*'];
        expect(placeTokens(order, [a], 'missing', false)).toEqual(order);
        expect(placeTokens(order, [a], a, true)).toEqual(order);
    });
});
