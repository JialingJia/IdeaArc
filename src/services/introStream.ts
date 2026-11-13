import { apiFetch } from './api';

// First-run intro transport. Stateless on the server: the whole intro transcript is
// resent each turn, and nothing here touches chat history, sessions, or the graph.

export interface IntroTurn {
    role: 'user' | 'assistant';
    content: string;
}

export interface IntroHandlers {
    onToken: (t: string) => void;
    onStatus?: (s: string) => void;
}

/** Streams one intro reply. Resolves when the stream ends; rejects on error/abort. */
export async function streamIntro(turns: IntroTurn[], h: IntroHandlers, signal?: AbortSignal, variant?: 'plain'): Promise<void> {
    const res = await apiFetch('/api/agent/intro-stream', {
        method: 'POST',
        body: JSON.stringify({ turns, ...(variant ? { variant } : {}) }),
        signal,
    });
    if (!res.ok || !res.body) throw new Error(`Intro request failed (${res.status})`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
            const line = part.split('\n').find(l => l.startsWith('data:'));
            if (!line) continue;
            let ev: any;
            try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (ev.error) throw new Error(ev.error);
            if (ev.status) h.onStatus?.(ev.status);
            if (ev.token) h.onToken(ev.token);
        }
    }
}

export const INTRO_SEEN_KEY = 'scaffoldIntroSeen:v3';
export const TOUR_TAB_KEY = 'scaffoldTourTab:v1';
// The plain-chat tour has its own flags, so finishing one never hides the other.
export const PLAIN_INTRO_SEEN_KEY = 'plainIntroSeen:v1';
export const PLAIN_TOUR_TAB_KEY = 'plainTourTab:v1';

/** An example idea chip: short title on the chip, fuller description sent as the idea. */
export interface IntroIdea {
    title: string;
    body: string;
}

/** Plain-chat prompt suggestion: short chip label + ready-to-send prompt (fills the input box). */
export interface IntroAsk {
    label: string;
    prompt: string;
}

export interface IntroElab {
    query: string;
    motivation: string;
}

export interface ParsedIntro {
    text: string;
    chips: string[];
    tries: string[];
    ideas: IntroIdea[];
    asks: IntroAsk[];
    elab: IntroElab | null;
    /** Decompose walkthrough: a broad term from the user's idea to break down. */
    decomp: string | null;
    end: boolean;
}

/** Strips the control markers (<idea>, <ask>, <chips>, <try>, <term>, <end/>) from a possibly partial stream. */
export function parseIntro(raw: string): ParsedIntro {
    const chips: string[] = [];
    const tries: string[] = [];
    const ideas: IntroIdea[] = [];
    const asks: IntroAsk[] = [];
    let end = false;
    let query = '';
    let motivation = '';
    let term = '';
    let t = raw.replace(/<chips>([\s\S]*?)<\/chips>/g, (_, c: string) => {
        c.split('|').map(x => x.trim()).filter(Boolean).forEach(x => chips.push(x));
        return '';
    });
    t = t.replace(/<try>\s*([\w-]+)\s*<\/try>/g, (_, k: string) => { if (!tries.includes(k)) tries.push(k); return ''; });
    t = t.replace(/<idea>([\s\S]*?)<\/idea>/g, (_, c: string) => {
        const i = c.indexOf('|');
        if (i > 0) ideas.push({ title: c.slice(0, i).trim(), body: c.slice(i + 1).trim() });
        return '';
    });
    t = t.replace(/<query>([\s\S]*?)<\/query>/g, (_, c: string) => { query = c.trim(); return ''; });
    t = t.replace(/<motivation>([\s\S]*?)<\/motivation>/g, (_, c: string) => { motivation = c.trim(); return ''; });
    t = t.replace(/<term>([\s\S]*?)<\/term>/g, (_, c: string) => { term = c.trim().replace(/^["'“”]+|["'“”]+$/g, ''); return ''; });
    t = t.replace(/<ask>([\s\S]*?)<\/ask>/g, (_, c: string) => {
        const i = c.indexOf('|');
        if (i > 0) asks.push({ label: c.slice(0, i).trim(), prompt: c.slice(i + 1).trim() });
        return '';
    });
    t = t.replace(/<ran>[\s\S]*?<\/ran>/g, '');
    t = t.replace(/<end\s*\/>/g, () => { end = true; return ''; });
    // Unfinished chips block while streaming, then any dangling partial tag.
    t = t.replace(/<(?:chips|idea|query|motivation|term|ran|ask)>[\s\S]*$/, '');
    const i = t.lastIndexOf('<');
    if (i >= 0 && t.indexOf('>', i) === -1) t = t.slice(0, i);
    // The model sometimes drops the space after a list dash ("-🔭 Frame"), which breaks
    // the markdown list; repair it. Also drop chips that merely repeat an idea title.
    t = t.replace(/^-(?=[^\s-])/gm, '- ');
    const titles = new Set(ideas.map(i => i.title.toLowerCase()));
    const uniqueChips = chips.filter(c => !titles.has(c.toLowerCase()));
    return { text: t.trim(), chips: uniqueChips, tries, ideas, asks, elab: query ? { query, motivation } : null, decomp: term || null, end };
}
