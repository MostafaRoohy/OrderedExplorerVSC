import { createHash, randomUUID } from 'node:crypto';
import type { SplitterFontSize } from '../types';

export interface SplitterSpec {
    readonly id: string;
    readonly name: string;
}

// Slash cannot occur in a filesystem child name. Older versions ignore these
// strings as stale names. Canonical identities survive renaming and reordering.
const CANONICAL = /^\/\/ \[([a-zA-Z0-9_-]+)\](?: (.*))?$/u;

export function isSplitterToken(value: string): boolean {
    return value.startsWith('//');
}

export function parseSplitter(value: string): SplitterSpec | undefined {
    const match = CANONICAL.exec(value);
    return match ? { id: match[1]!, name: match[2] ?? '' } : undefined;
}

export function splitterToken(spec: SplitterSpec): string {
    const name = spec.name.replace(/[\r\n\u2028\u2029]/gu, ' ').trim();
    return `// [${spec.id}]${name ? ' ' + name : ''}`;
}

export function createSplitter(name: string): string {
    return splitterToken({ id: randomUUID(), name });
}

// Human-authored shorthand "//", "// ---" etc. is accepted. Deterministic
// IDs make repeated shorthand rows distinct even before the next saved edit.
export function normalizeSplitter(value: string, occurrence: number): SplitterSpec {
    return parseSplitter(value) ?? {
        id: 'legacy-' + createHash('sha256').update(value + '\0' + occurrence).digest('hex').slice(0, 24),
        name: value.slice(2).trim(),
    };
}

// Presentation-only approximation of small capitals. Unicode has no distinct
// Latin small-cap X, so use the ordinary lowercase x. Non-ASCII text,
// punctuation, and combining sequences are left intact.
const SMALL_CAPS: Readonly<Record<string, string>> = {
    a: 'ᴀ', b: 'ʙ', c: 'ᴄ', d: 'ᴅ', e: 'ᴇ', f: 'ꜰ',
    g: 'ɢ', h: 'ʜ', i: 'ɪ', j: 'ᴊ', k: 'ᴋ', l: 'ʟ',
    m: 'ᴍ', n: 'ɴ', o: 'ᴏ', p: 'ᴘ', q: 'ꞯ', r: 'ʀ',
    s: 'ꜱ', t: 'ᴛ', u: 'ᴜ', v: 'ᴠ', w: 'ᴡ', x: 'x',
    y: 'ʏ', z: 'ᴢ',
};

// A smaller-looking, raised modifier-letter preset. Unicode does not offer a
// complete consistent superscript alphabet; fall back to small capitals
// where a matching modifier letter is unavailable.
const TINY_GLYPHS: Readonly<Record<string, string>> = {
    a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ',
    g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ',
    m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ',
    s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ',
    y: 'ʸ', z: 'ᶻ',
};

// Unicode provides a complete superscript digit set but no distinct
// small-cap digit set. Both compact presets use the superscript digits.
const SUPERSCRIPT_DIGITS: Readonly<Record<string, string>> = {
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
    '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
};

export function splitterLabel(name: string, size: SplitterFontSize = 'normal'): string {
    // Keep the original label in metadata; convert only the rendered text.
    // NBSP keeps an unnamed row valid without a visible filename or icon.
    const label = name.replace(/-{3,}/gu, (run) => '─'.repeat(run.length));
    if (!label) return '\u00a0';
    if (size === 'normal') return label;
    return label.replace(/[A-Za-z0-9](?!\p{M})/gu, (character) => {
        const key = character.toLowerCase();
        return SUPERSCRIPT_DIGITS[key]
            ?? (size === 'tiny' ? TINY_GLYPHS[key] : undefined)
            ?? SMALL_CAPS[key] ?? character;
    });
}

export interface LogicalSection<T> {
    readonly splitter: SplitterSpec;
    readonly members: T[];
}

export function groupBySplitters<T>(
    order: readonly string[],
    getResource: (name: string) => T | undefined,
): Array<T | LogicalSection<T>> {
    const result: Array<T | LogicalSection<T>> = [];
    let group: LogicalSection<T> | undefined;
    for (const token of order) {
        const splitter = parseSplitter(token);
        if (splitter) {
            group = { splitter, members: [] };
            result.push(group);
        } else {
            const resource = getResource(token);
            if (resource !== undefined) {
                if (group) group.members.push(resource);
                else result.push(resource);
            }
        }
    }
    return result;
}

export function sectionTokens(order: readonly string[], boundary: string): string[] {
    const start = order.indexOf(boundary);
    if (start < 0 || !isSplitterToken(boundary)) return [];
    const next = order.findIndex((token, index) => index > start && isSplitterToken(token));
    return order.slice(start, next < 0 ? order.length : next);
}

// Move selected tokens as a stable block without dropping stale/excluded
// names or accidentally shifting the wildcard to another section.
export function placeTokens(
    order: readonly string[],
    selected: readonly string[],
    anchor: string,
    after: boolean,
): string[] {
    const chosen = new Set(selected);
    const moving = order.filter((token) => chosen.has(token));
    if (!moving.length || chosen.has(anchor)) return [...order];
    const remaining = order.filter((token) => !chosen.has(token));
    const index = remaining.indexOf(anchor);
    if (index < 0) return [...order];
    remaining.splice(index + (after ? 1 : 0), 0, ...moving);
    return remaining;
}
