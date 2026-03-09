/**
 * Build a styled HTML references block from a newline-separated refs string.
 * Returns an empty string if refs is blank so callers can safely concatenate.
 */
export function buildRefsHtml(refs: string): string {
    if (!refs || !refs.trim()) return '';
    const lines = refs.trim().split('\n').filter(Boolean);

    // Detect URLs and wrap them in <a> tags
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const items = lines.map(line => {
        const linkedLine = line.replace(urlRegex, url => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
        return `<li>${linkedLine}</li>`;
    }).join('');

    return `<div class="refs-block"><p class="refs-heading">References</p><ol class="refs-list">${items}</ol></div>`;
}
