// Pure chapter logic, no SillyTavern imports: covered by chronicle.test.mjs.

export const STATE_TITLE = 'Состояние на начало главы';
const OLD_STATE_TITLE = 'Текущее состояние'; // title used by 1.0.0 books
export const WORD_LIMIT = 700;
const WORD_SLACK = 1.3; // models overshoot a little; only a clear overrun is worth another request

const chapterTitle = n => `Глава ${n}`;
const isState = e => e.comment === STATE_TITLE || e.comment === OLD_STATE_TITLE;
const chapterOf = e => Number(e.comment?.match(/^Глава (\d+)$/)?.[1] ?? NaN);

export const isTurn = m => !m.is_user && !m.is_system && !!m.mes?.trim();

/** Index of the first message to copy. `messages` > 0 is the user's own count, otherwise the last `replies` replies. */
export function findCopyStart(chat, { messages = 0, replies = 10 }) {
    if (messages > 0) return Math.max(0, chat.length - messages);
    let start = chat.length;
    for (let i = chat.length - 1, left = replies; i >= 0 && left > 0; i--) {
        // Summarized messages are already in Summaryception's memory: never reach back through them.
        if (start < chat.length && chat[i].extra?.sc_ghosted) break;
        if (isTurn(chat[i])) { start = i; left--; }
    }
    // A reply without the message it answers reads as a jump cut.
    while (start > 0 && chat[start - 1].is_user) start--;
    return start === chat.length ? Math.max(0, chat.length - 1) : start;
}

export function parseRecap(raw) {
    const text = String(raw ?? '').trim();
    const m = text.match(/^[\s*#_>-]*(?:KEYWORDS|Ключевые слова)[\s*_]*:[\s*_]*(.+)$/im);
    const keywords = m ? m[1].split(/[,;]/).map(k => k.replace(/[*_]/g, '').trim().replace(/\.$/, '')).filter(Boolean) : [];
    return { recap: m ? text.replace(m[0], '').trim() : text, keywords };
}

export const wordCount = text => text.split(/\s+/).filter(Boolean).length;
export const isTooLong = recap => wordCount(recap) > WORD_LIMIT * WORD_SLACK;

/**
 * Finds the book this chat continues. The saved name is trusted; a book linked to the chat (renamed, or from 1.0.0)
 * only if it holds the previous chapter, so the user's own lorebook is never taken for a Chronicle.
 */
export async function findBook({ saved, linked, base, names, chapter, load }) {
    if (chapter < 2) return undefined;
    if (names.includes(saved)) return saved;
    // 1.0.0 saved no name but always wrote to `base`.
    for (const name of saved ? [linked] : [linked, base]) {
        if (!names.includes(name)) continue;
        if (Object.values((await load(name))?.entries ?? {}).some(e => chapterOf(e) === chapter - 1)) return name;
    }
    return undefined;
}

/**
 * Picks the Chronicle for this story and returns the entries it starts from.
 * A book is reused only by the chat that continues it; a new story or a second branch from the same chat gets its own.
 */
export function planBook({ base, names, current, currentEntries, chapter }) {
    const entries = structuredClone(currentEntries ?? {});
    const taken = Object.values(entries).some(e => chapterOf(e) >= chapter);
    if (current && names.includes(current) && !taken) return { name: current, entries };
    let name = base;
    for (let i = 2; names.includes(name); i++) name = `${base} ${i}`;
    for (const [uid, e] of Object.entries(entries)) if (isState(e) || chapterOf(e) >= chapter) delete entries[uid];
    return { name, entries };
}

/** Adds the closed chapter to `entries` (mutates and returns it). */
export function addChapter(entries, chapter, recap, keywords) {
    // The previous chapter was off because the snapshot carried the same text; the snapshot moves on now.
    const previous = Object.values(entries).find(e => chapterOf(e) === chapter - 1);
    if (previous) previous.disable = false;

    const upsert = (match, fields) => {
        let entry = Object.values(entries).find(match);
        if (!entry) {
            const uid = Math.max(-1, ...Object.keys(entries).map(Number)) + 1;
            entry = { uid, key: [], keysecondary: [], selective: true, selectiveLogic: 0, addMemo: true, disable: false,
                position: 0, depth: 4, probability: 100, useProbability: true, excludeRecursion: false, preventRecursion: false,
                displayIndex: uid };
            entries[uid] = entry;
        }
        Object.assign(entry, fields);
    };
    const title = chapterTitle(chapter);
    upsert(e => e.comment === title, { comment: title, content: `${title}\n${recap}`, key: [title, ...keywords],
        constant: false, disable: true, order: 100 + chapter });
    upsert(isState, { comment: STATE_TITLE, key: [], constant: true, disable: false, order: 99,
        content: `[Story snapshot taken when chapter ${chapter} ended, before the messages in this chat. `
            + 'If newer messages differ from it, the newer messages are right. Do not return the scene to this moment.]\n' + recap });
    return entries;
}

const encoder = new TextEncoder();

/** Size of the saved chat in bytes. Old messages come from `cache`; the last few may still change, so they are measured again. */
export function chatBytes(chat, cache = new WeakMap()) {
    return chat.reduce((sum, m, i) => {
        if (i >= chat.length - 5 || !cache.has(m)) cache.set(m, encoder.encode(JSON.stringify(m)).length + 1);
        return sum + cache.get(m);
    }, 0);
}

/** How full the panel button is and what it advises: warm from 70 % of the limit, full from 100 %. */
export function weightLevel(size, limit) {
    const percent = Math.min(100, Math.round(size / limit * 100));
    return { percent, level: percent >= 100 ? 'full' : percent >= 70 ? 'warm' : 'calm' };
}
