// The chat and the editor show the same tabs, so a tab has one name. It comes from its
// heading only until it is given one: by the chat's automatic naming, or by the user.

/** A conversation the chat hasn't named yet. */
export const NEW_CHAT_TITLE = 'New chat';
/** A document with no heading and no given name. */
export const UNTITLED = 'Untitled Document';
/** Heading of a blank document: a prompt to write, not a name. */
export const BLANK_HEADING = 'Start your research here...';
export const BLANK_DOCUMENT = `<h1>${BLANK_HEADING}</h1><p></p>`;

const textOf = (html: string) => (new DOMParser().parseFromString(html, 'text/html').body.textContent || '').trim();

/** Text of the heading a document opens with, or ''. */
function openingHeading(html: string, levels = '1-6'): string {
    const match = html.match(new RegExp(`^<h[${levels}][^>]*>(.*?)</h[1-6]>`, 's'));
    if (!match) return '';
    const text = textOf(match[1]);
    return text === BLANK_HEADING ? '' : text;
}

export const isUnnamed = (title: string) => !title || [NEW_CHAT_TITLE, UNTITLED, BLANK_HEADING].includes(title);

/** A tab's name after its document changed from `before` to `after`. */
export function titleAfterEdit(title: string, before: string, after: string): string {
    // An added reply can open with a section heading; only a real title names a new chat.
    if (title === NEW_CHAT_TITLE) return openingHeading(after, '1') || title;
    // (Names saved by an earlier version can still hold entities, like "A &amp; B".)
    const followsHeading = isUnnamed(title) || textOf(title) === openingHeading(before);
    return followsHeading ? openingHeading(after) || UNTITLED : title;
}
