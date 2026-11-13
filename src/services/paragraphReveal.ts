// Helpers for revealing a streamed reply paragraph by paragraph instead of word by word.
// The text keeps streaming in the background; only COMPLETED paragraphs are shown, one at
// a time with a pause that scales with their length, and each fades in via CSS
// (.chat-reveal-md > *). Pure functions: no React, no timers.

/** Indexes (exclusive end offsets) just after each completed paragraph in `text`: a blank
    line that is not inside a ``` / ~~~ code fence. A trailing partial paragraph has no end. */
export function paragraphEnds(text: string): number[] {
    const ends: number[] = [];
    const lines = text.split('\n');
    let inFence = false;
    let offset = 0;
    let sawContent = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hasNewline = i < lines.length - 1; // the last "line" has no trailing newline
        if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
        if (!inFence && line.trim() === '' && hasNewline) {
            if (sawContent) { ends.push(offset + line.length + 1); sawContent = false; }
        } else if (line.trim() !== '') {
            sawContent = true;
        }
        offset += line.length + 1;
    }
    return ends;
}

/** Pause after showing a paragraph of `chars` characters: a short heading is quick, a long
    paragraph lingers. */
export function paragraphDelay(chars: number): number {
    return 120 + Math.min(chars, 400) * 0.8;
}

/** If the unrevealed tail has grown long with no paragraph break (one huge paragraph),
    return an offset at the last sentence end outside a code fence so the reader is not left
    waiting; otherwise -1. */
export function longRunEnd(text: string, from: number, threshold = 700): number {
    if (text.length - from < threshold) return -1;
    const idx = text.lastIndexOf('. ');
    if (idx < from + 200) return -1;
    const fences = (text.slice(0, idx).match(/```|~~~/g) || []).length;
    return fences % 2 === 0 ? idx + 2 : -1;
}
