import test from 'node:test';
import assert from 'node:assert/strict';
import { STATE_TITLE, addChapter, findBook, findCopyStart, isTooLong, parseRecap, planBook } from './chronicle.js';

const u = { is_user: true, mes: 'u' }, a = { is_user: false, mes: 'a' }, hidden = { is_user: false, is_system: true, mes: 'h' };
const by = (entries, comment) => Object.values(entries).find(e => e.comment === comment);

test('copies the last N replies together with the message each run answers', () => {
    const chat = [a, u, a, u, a, u, a];
    assert.equal(findCopyStart(chat, { replies: 2 }), 3);
    assert.equal(findCopyStart([...chat, u], { replies: 2 }), 3);
    assert.equal(findCopyStart(chat, { replies: 50 }), 0);
    assert.equal(findCopyStart([a, hidden, u, a], { replies: 1 }), 2);
    assert.equal(findCopyStart(chat, { messages: 3, replies: 10 }), 4);
    assert.equal(findCopyStart([u], { replies: 5 }), 0);
    const ghost = { ...hidden, extra: { sc_ghosted: true } };
    assert.equal(findCopyStart([a, ghost, ghost, u, a], { replies: 5 }), 3);
});

test('splits the keywords line off and flags overlong recaps', () => {
    assert.deepEqual(parseRecap('Text\n**KEYWORDS:** old mill, ring.'), { recap: 'Text', keywords: ['old mill', 'ring'] });
    assert.deepEqual(parseRecap('Text'), { recap: 'Text', keywords: [] });
    assert.equal(isTooLong('w '.repeat(823)), false);
    assert.equal(isTooLong('w '.repeat(1628)), true);
});

test('the last chapter stays off until the next one closes', () => {
    const e = addChapter({}, 1, 'one', ['k']);
    assert.equal(by(e, 'Глава 1').disable, true);
    assert.equal(by(e, STATE_TITLE).constant, true);
    addChapter(e, 2, 'two', []);
    assert.equal(by(e, 'Глава 1').disable, false);
    assert.equal(by(e, 'Глава 2').disable, true);
    assert.match(by(e, STATE_TITLE).content, /two$/);
    assert.equal(Object.keys(e).length, 3);
});

test('continues a 1.0.0 book without leaving its old snapshot behind', () => {
    const e = addChapter({ 0: { uid: 0, comment: 'Глава 1', disable: false }, 1: { uid: 1, comment: 'Текущее состояние', constant: true } }, 2, 'two', []);
    assert.equal(by(e, 'Текущее состояние'), undefined);
    assert.equal(Object.keys(e).length, 3);
});

test('another story or a second branch never overwrites a book', () => {
    const base = 'X — Хроника';
    assert.equal(planBook({ base, names: [], chapter: 1 }).name, base);
    assert.equal(planBook({ base, names: [base], chapter: 1 }).name, `${base} 2`);
    const book = addChapter(addChapter({}, 1, 'one', []), 2, 'two', []);
    assert.equal(planBook({ base, names: [base], current: base, currentEntries: book, chapter: 3 }).name, base);
    const branch = planBook({ base, names: [base], current: base, currentEntries: book, chapter: 2 });
    assert.equal(branch.name, `${base} 2`);
    assert.deepEqual(Object.values(branch.entries).map(e => e.comment), ['Глава 1']);
    assert.equal(Object.keys(book).length, 3);
});

test('finds the book a chat continues, never the user\'s own lorebook', async () => {
    const books = { base: addChapter({}, 1, 'one', []), renamed: addChapter({}, 1, 'one', []), own: { 0: { comment: 'Town' } } };
    const find = o => findBook({ base: 'base', names: Object.keys(books), chapter: 2, load: async n => ({ entries: books[n] }), ...o });
    assert.equal(await find({ saved: 'base', linked: 'own' }), 'base');
    assert.equal(await find({ saved: 'gone', linked: 'renamed' }), 'renamed');
    assert.equal(await find({ saved: 'gone', linked: 'own' }), undefined);
    assert.equal(await find({ linked: 'own' }), 'base');
    assert.equal(await find({ linked: 'base', chapter: 1 }), undefined);
});
