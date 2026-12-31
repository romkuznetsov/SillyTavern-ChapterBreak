// ChapterBreak («Новая глава»): closes the current chapter and continues the story in a fresh chat.
import { doNewChat } from '../../../../script.js';
import { openWorldInfoEditor, world_names } from '../../../world-info.js';
import { STATE_TITLE, WORD_LIMIT, addChapter, chatBytes, findBook, findCopyStart, isTooLong, isTurn, parseRecap, planBook, weightLevel, wordCount } from './chronicle.js';

const MODULE = 'chapterbreak';
const SC = 'summaryception';
const DEFAULT_REPLIES = 10; // without Summaryception; with it, its own verbatim count is used
const AN_KEYS = ['note_prompt', 'note_interval', 'note_depth', 'note_position', 'note_role'];

const DEFAULT_PROMPT = `[Pause the roleplay. Do not continue the story. Write an archive recap of the story so far.]
Write it in the same language the story is written in. Use these sections:
1. Scene: where and when the story is right now, what is happening at this moment.
2. Characters: for each important character, their current physical and emotional state, clothing or appearance if relevant, and goals.
3. Relationships: how the characters feel about each other and about {{user}} now.
4. Key events of this chapter, in order.
5. Open threads: unresolved conflicts, promises, plans and mysteries.
Be concrete and use names. Keep it compact: at most ${WORD_LIMIT} words. No roleplay prose, no commentary.
On the very last line write: KEYWORDS: 5-10 comma-separated keywords specific to this chapter (places, objects, events, minor characters). Do not use the names of the main characters, they appear in every chapter.`;

// messagesToCopy 0 = automatic: as many replies as Summaryception keeps verbatim.
// limitMb: the chat size at which the button is full. Every save sends the whole chat, so size is what causes lags.
const defaults = { messagesToCopy: 0, recapPrompt: DEFAULT_PROMPT, limitMb: 5 };
const STEPS = ['Сводка Summaryception', 'Пересказ главы', 'Хроника', 'Новый чат', 'Перенос сообщений'];

let running = false;

const ctx = () => SillyTavern.getContext();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Only the user's own changes are stored, so an improved default prompt reaches everyone who never edited it.
const stored = () => (ctx().extensionSettings[MODULE] ??= {});
const settings = () => ({ ...defaults, ...stored() });
// The length and keywords rules belong to the default prompt; a prompt the user wrote is taken as is.
const isDefaultPrompt = () => settings().recapPrompt === DEFAULT_PROMPT;
function store(key, value) {
    if (value === defaults[key]) delete stored()[key]; else stored()[key] = value;
    ctx().saveSettingsDebounced();
}

// ─── Progress modal ──────────────────────────────────────────────────

function openModal() {
    $('#cb_overlay').remove();
    const rows = STEPS.map((s, i) => `<li data-step="${i}"><span class="cb-icon">○</span> ${s}<div class="cb-detail"></div></li>`).join('');
    $('body').append(`
        <div id="cb_overlay"><div class="cb-modal">
            <h3>📖 Новая глава</h3>
            <div class="cb-bar"><div class="cb-bar-fill"></div></div>
            <ol class="cb-steps">${rows}</ol>
            <div class="cb-messages"></div>
            <div class="cb-buttons">
                <div class="menu_button cb-book" style="display:none">Открыть Хронику</div>
                <div class="menu_button cb-old" style="display:none">Старый чат</div>
                <div class="menu_button cb-retry" style="display:none">Повторить</div>
                <div class="menu_button cb-close" style="display:none">Закрыть</div>
            </div>
        </div></div>`);
    $('#cb_overlay .cb-close').on('click', () => $('#cb_overlay').remove());
    $('#cb_overlay .cb-retry').on('click', () => { $('#cb_overlay').remove(); runChapterBreak(); });
}

function step(i, state, detail) {
    const li = $(`#cb_overlay li[data-step="${i}"]`);
    li.attr('class', `cb-${state}`).find('.cb-icon').text({ active: '⏳', done: '✓', error: '✗', skip: '–' }[state]);
    if (detail !== undefined) li.find('.cb-detail').text(detail);
    const done = state === 'done' || state === 'skip' ? i + 1 : i;
    $('#cb_overlay .cb-bar-fill').css('width', `${Math.round(done / STEPS.length * 100)}%`);
}

function note(text, kind = 'warn') {
    $('#cb_overlay .cb-messages').append($(`<div class="cb-msg-${kind}"></div>`).text(text));
}

function finish({ retry = false, book, oldChat } = {}) {
    const after = (selector, action) => $(`#cb_overlay ${selector}`).show().on('click', () => {
        $('#cb_overlay').remove();
        setTimeout(action); // SillyTavern closes drawers on any click, so wait until this click is over
    });
    if (book) after('.cb-book', () => openWorldInfoEditor(book));
    if (oldChat) after('.cb-old', () => ctx().openCharacterChat(oldChat));
    $('#cb_overlay .cb-close').show();
    $('#cb_overlay .cb-retry').toggle(retry);
}

// ─── Step 1: Summaryception catch-up ─────────────────────────────────

function scActive() {
    const s = ctx().extensionSettings[SC];
    return !!(s && s.enabled && $('#sc_force_summarize').length);
}

// Clicks Summaryception's own "Force Summarize" and waits until it finishes.
async function scForce(onTick) {
    const btn = $('#sc_force_summarize');
    btn.trigger('click');
    while (btn.prop('disabled')) {
        onTick();
        await sleep(500);
    }
}

// Summarizes every assistant turn before copyStart, without touching the turns that will be copied.
async function catchUpSummaryception(copyStart) {
    const { chat, chatMetadata, extensionSettings } = ctx();
    const s = extensionSettings[SC];
    const visible = chat.map((m, i) => (isTurn(m) && !m.extra?.sc_ghosted ? i : -1)).filter(i => i >= 0);
    const keep = visible.filter(i => i >= copyStart).length;
    const todo = visible.length - keep;
    if (todo <= 0) return 'нечего досводить';

    const saved = { verbatimTurns: s.verbatimTurns, turnsPerSummary: s.turnsPerSummary };
    const tps = Math.max(1, saved.turnsPerSummary || 1);
    const rest = todo % tps;
    const tick = () => {
        const left = ctx().chat.filter((m, i) => i < copyStart && isTurn(m) && !m.extra?.sc_ghosted).length;
        step(0, 'active', `осталось ходов: ${left} из ${todo}`);
    };
    try {
        // Full batches first, then one smaller batch for the remainder, so no batch spills into the copied turns.
        if (todo >= tps) {
            s.verbatimTurns = keep + rest;
            await scForce(tick);
        }
        if (rest > 0) {
            s.verbatimTurns = keep;
            s.turnsPerSummary = rest;
            await scForce(tick);
        }
    } finally {
        Object.assign(s, saved);
    }
    const left = ctx().chat.filter((m, i) => i < copyStart && isTurn(m) && !m.extra?.sc_ghosted).length;
    if (left > 0) throw new Error(`Summaryception не досводил ${left} ход(ов) — проверьте его подключение к модели.`);
    return `сведено ходов: ${todo}, всё до индекса ${chatMetadata[SC]?.summarizedUpTo}`;
}

// ─── Step 2: recap ───────────────────────────────────────────────────

async function generateRecap() {
    if (ctx().onlineStatus === 'no_connection') throw new Error('Нет подключения к модели: откройте API Connections и нажмите Connect.');
    const raw = await ctx().generateQuietPrompt({ quietPrompt: settings().recapPrompt });
    const text = String(raw ?? '').trim();
    if (!text) throw new Error('Модель вернула пустой ответ.');
    const first = parseRecap(text);
    const tooLong = isTooLong(first.recap);
    if (!isDefaultPrompt() || (first.keywords.length && !tooLong)) return first;

    // One cheap repair without the chat history: shorten the recap and/or add the keywords line.
    step(1, 'active', 'модель вышла за рамки, прошу исправить…');
    try {
        const fixed = parseRecap(await ctx().generateRaw({
            systemPrompt: 'You edit story recaps. Keep the language, section order, names and facts. Output only the recap.',
            prompt: `Rewrite this recap in at most ${WORD_LIMIT} words. On the very last line write: KEYWORDS: 5-10 comma-separated keywords specific to it (places, objects, events, minor characters), without the names of the main characters.\n\n${text}`,
        }));
        // A refusal or a cut-off answer must not replace a complete recap.
        if (tooLong && fixed.recap && !isTooLong(fixed.recap) && wordCount(fixed.recap) >= Math.min(wordCount(first.recap), WORD_LIMIT) * 0.4) {
            return { recap: fixed.recap, keywords: fixed.keywords.length ? fixed.keywords : first.keywords };
        }
        return { recap: first.recap, keywords: first.keywords.length ? first.keywords : fixed.keywords };
    } catch (e) {
        console.warn('[ChapterBreak] recap repair failed, using the first version', e);
        return first;
    }
}

// ─── Step 3: Chronicle lorebook ──────────────────────────────────────

async function writeChronicle(baseName, current, chapter, recap, keywords) {
    const c = ctx();
    const names = c.getWorldInfoNames();
    const data = names.includes(current) ? await c.loadWorldInfo(current) : { entries: {} };
    if (!data) throw new Error(`Не удалось прочитать лорбук «${current}», он не изменён.`);
    const { name, entries } = planBook({ base: baseName, names, current, currentEntries: data.entries, chapter });
    const book = name === current ? structuredClone(data) : {};
    book.entries = addChapter(entries, chapter, recap, keywords);
    await c.saveWorldInfo(name, book, true);
    if (!names.includes(name)) await c.updateWorldInfoList();
    return name;
}

// ─── Main flow ───────────────────────────────────────────────────────

function canStart() {
    if (running) return false;
    const c = ctx();
    const problem = c.groupId ? '«Новая глава» работает только в чате с одним персонажем, не в групповом.'
        : c.characterId === undefined || !c.chat?.length ? 'Откройте чат с персонажем.'
            : document.body.dataset.generating ? 'Дождитесь конца ответа, потом начинайте новую главу.' : '';
    if (problem) toastr.warning(problem);
    return !problem;
}

// A number for sure: the value comes from the chat file, and the question window shows it as HTML.
const nextChapter = () => (Number(ctx().chatMetadata[MODULE]?.chapter) || 0) + 1;

function copyWindow() {
    const { chat, extensionSettings } = ctx();
    const replies = (scActive() && Number(extensionSettings[SC].verbatimTurns)) || DEFAULT_REPLIES;
    return findCopyStart(chat, { messages: Number(settings().messagesToCopy), replies });
}

async function askChapterBreak() {
    if (!canStart()) return;
    const c = ctx();
    const chatId = c.getCurrentChatId();
    const row = (icon, text) => `<li><i class="fa-solid ${icon}"></i><span>${text}</span></li>`;
    const html = `<div class="cb-ask"><h3>Закрыть главу ${nextChapter()}?</h3><ul>
        ${row('fa-weight-hanging', weightText(weighChat()))}
        ${row('fa-book', 'Пересказ уйдёт в лорбук «Хроника»')}
        ${row('fa-comments', `Перейдут последние ответы: ${c.chat.slice(copyWindow()).filter(isTurn).length}`)}
        ${row('fa-box-archive', 'Старый чат останется в списке')}</ul></div>`;
    const answer = await c.callGenericPopup(html, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Новая глава', cancelButton: 'Позже' });
    if (answer === c.POPUP_RESULT.AFFIRMATIVE && ctx().getCurrentChatId() === chatId) await runChapterBreak();
}

async function runChapterBreak() {
    if (!canStart()) return;
    const c = ctx();

    running = true;
    openModal();
    let current = 0;
    try {
        const { chat, chatMetadata, characterId } = c;
        const charName = c.characters[characterId].name;
        const oldChatId = c.getCurrentChatId();
        const baseName = `${charName} — Хроника`.replace(/[\\/:*?"<>|]/g, '');
        const chapter = nextChapter();

        // 1. Summaryception
        const sc = scActive();
        const before = weighChat();
        let copyStart = copyWindow();
        if (sc) {
            step(0, 'active');
            step(0, 'done', await catchUpSummaryception(copyStart));
            // Pull in user messages between the last summarized turn and the copy window, so nothing is lost.
            const upTo = c.chatMetadata[SC]?.summarizedUpTo ?? -1;
            while (copyStart > upTo + 1 && !isTurn(chat[copyStart - 1])) copyStart--;
        } else {
            step(0, 'skip', 'нет или выключен');
            note('Summaryception не найден или выключен: память глав не переносится, пересказ строится только по самому чату.');
        }

        // 2. Recap
        current = 1;
        step(1, 'active', 'генерирует текущая модель…');
        let recap, keywords;
        try {
            ({ recap, keywords } = await generateRecap());
        } catch (e) {
            step(1, 'error', e?.message || String(e));
            note('Ничего не создано, старый чат не изменён. Можно повторить.', 'error');
            return finish({ retry: true });
        }
        step(1, 'done', `слов: ${wordCount(recap)}`);
        if (!keywords.length) note(`Модель не дала ключевых слов: запись «Глава ${chapter}» сработает только по своему названию. Слова можно добавить в лорбуке.`);
        if (isDefaultPrompt() && isTooLong(recap)) note(`Пересказ длиннее нормы (${WORD_LIMIT} слов): его можно сократить в лорбуке.`);

        // 3. Chronicle
        current = 2;
        step(2, 'active');
        const currentBook = await findBook({ saved: chatMetadata[MODULE]?.book, linked: chatMetadata.world_info,
            base: baseName, names: c.getWorldInfoNames(), chapter, load: name => c.loadWorldInfo(name) });
        const bookName = await writeChronicle(baseName, currentBook, chapter, recap, keywords);
        step(2, 'done', `«${bookName}»: Глава ${chapter} + ${STATE_TITLE}`);
        if (chatMetadata.world_info && chatMetadata.world_info !== bookName) {
            note(`У старого чата был свой лорбук «${chatMetadata.world_info}». В новом чате к чату привязана Хроника (у чата может быть только один лорбук).`);
        }

        // Collect everything to carry before switching chats.
        const messages = chat.slice(copyStart).map(m => {
            const copy = structuredClone(m);
            if (copy.extra?.sc_ghosted) { delete copy.extra.sc_ghosted; copy.is_system = false; }
            return copy;
        });
        const carry = { world_info: bookName, [MODULE]: { chapter, previousChat: oldChatId, book: bookName } };
        for (const k of AN_KEYS) if (chatMetadata[k] !== undefined) carry[k] = structuredClone(chatMetadata[k]);
        if (chatMetadata.variables) carry.variables = structuredClone(chatMetadata.variables);
        if (chatMetadata[SC]?.layers) {
            const layers = structuredClone(chatMetadata[SC].layers);
            // Old indices mean nothing in the new chat: drop them so Summaryception starts counting from 0.
            for (const layer of layers) for (const sn of layer ?? []) delete sn.turnRange;
            carry[SC] = { layers, summarizedUpTo: -1, ghostedIndices: [] };
        }

        // 4. New chat
        current = 3;
        step(3, 'active');
        await doNewChat({ deleteCurrentChat: false });
        const c2 = ctx();
        if (c2.characterId !== characterId || c2.getCurrentChatId() === oldChatId) throw new Error('Не удалось создать новый чат.');
        // Let Summaryception finish reacting to the empty new chat first. Otherwise it caches the carried
        // summary as "already injected" and skips it after the reload below.
        await sleep(1500);
        Object.assign(c2.chatMetadata, carry);
        step(3, 'done', c2.getCurrentChatId());

        // 5. Messages (replace the auto greeting)
        current = 4;
        step(4, 'active');
        c2.chat.splice(0, c2.chat.length, ...messages);
        await c2.saveChat();
        await c2.reloadCurrentChat();
        step(4, 'done', `скопировано сообщений: ${messages.length}`);
        if (carry[SC] && scActive()) {
            await sleep(1500);
            if (!ctx().extensionPrompts[SC]?.value) note('Summaryception пока не подхватил память: откройте старый чат и вернитесь в этот.');
        }
        note(`Глава ${chapter} закрыта, пересказ записан в лорбук «${bookName}». Чат: ${mb(before)} → ${mb(weighChat())} МБ. Старый чат «${oldChatId}» цел.`, 'ok');
        finish({ book: bookName, oldChat: oldChatId });
    } catch (e) {
        console.error('[ChapterBreak]', e);
        step(current, 'error', e?.message || String(e));
        note('Процесс остановлен. Старый чат не изменён.', 'error');
        finish({ retry: current < 3 });
    } finally {
        running = false;
    }
}

// ─── Panel button ────────────────────────────────────────────────────

const weights = new WeakMap();
const weighChat = () => chatBytes(ctx().chat ?? [], weights) / 1e6;
const mb = n => n.toFixed(1).replace('.', ',');
const LEVEL_TEXT = { calm: 'пока рано', warm: 'можно закрыть главу в конце сцены', full: 'пора закрывать главу' };

function weightText(size) {
    const limit = settings().limitMb;
    return `Чат ${mb(size)} из ${mb(limit)} МБ: ${LEVEL_TEXT[weightLevel(size, limit).level]}`;
}

function refreshButton() {
    const size = weighChat();
    const { percent, level } = weightLevel(size, settings().limitMb);
    const title = `Новая глава\n${weightText(size)}`;
    $('#cb_button').attr({ title, 'aria-label': title, 'data-level': level }).find('.cb-level').css('height', `${percent}%`);
}

let refreshTimer;
function refreshSoon() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshButton, 1000);
}

function addPanelButton() {
    $('#leftSendForm').append('<div id="cb_button" class="interactable" role="button" tabindex="0"><span class="cb-chip"><span class="cb-level"></span><i class="fa-solid fa-book-bookmark"></i></span></div>');
    $('#cb_button').on('click', askChapterBreak);
    const { eventSource, eventTypes: e } = ctx();
    for (const type of [e.CHAT_CHANGED, e.MESSAGE_SENT, e.MESSAGE_RECEIVED, e.MESSAGE_SWIPED, e.MESSAGE_EDITED, e.MESSAGE_DELETED, e.GENERATION_ENDED]) {
        eventSource.on(type, refreshSoon);
    }
    refreshButton();
}

// ─── Chat lorebook in World Info ─────────────────────────────────────

// SillyTavern lists only the lorebooks shared by all chats there, so the Chronicle looks missing.
function refreshChatBook() {
    const book = ctx().chatMetadata?.world_info;
    const exists = !!book && world_names.includes(book);
    $('#cb_chat_book').toggle(!!ctx().getCurrentChatId())
        .find('button').prop('disabled', !exists).text(exists ? book : 'нет');
}

function addChatBookRow() {
    $('#WIMultiSelector .range-block-range').append('<div id="cb_chat_book"><small>Лорбук этого чата:</small> <button type="button" class="menu_button" title="Открыть лорбук. Он действует только в этом чате"></button></div>');
    $('#cb_chat_book button').on('click', () => openWorldInfoEditor(ctx().chatMetadata.world_info));
    $('#WIDrawerIcon').parent().on('click', refreshChatBook); // the link may have changed since the chat was opened
    ctx().eventSource.on(ctx().eventTypes.CHAT_CHANGED, refreshChatBook);
    refreshChatBook();
}

// ─── UI ──────────────────────────────────────────────────────────────

function addSettingsPanel() {
    const s = settings();
    $('#extensions_settings2').append(`
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header"><b>Новая глава</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
            <div class="inline-drawer-content">
                <label for="cb_count">Сколько последних сообщений переносить (0 = столько ответов, сколько Summaryception держит дословно)</label>
                <input id="cb_count" class="text_pole" type="number" min="0" max="100">
                <label for="cb_limit">При каком размере чата кнопка залита полностью, МБ</label>
                <input id="cb_limit" class="text_pole" type="number" min="1" max="50" step="0.5">
                <label for="cb_prompt">Запрос на пересказ главы</label>
                <textarea id="cb_prompt" class="text_pole" rows="10"></textarea>
                <div id="cb_reset" class="menu_button">Вернуть запрос по умолчанию</div>
            </div>
        </div>`);
    $('#cb_count').val(s.messagesToCopy).on('input', function () { store('messagesToCopy', Number(this.value) || defaults.messagesToCopy); });
    $('#cb_limit').val(s.limitMb).on('input', function () { store('limitMb', Number(this.value) > 0 ? Number(this.value) : defaults.limitMb); refreshButton(); });
    $('#cb_prompt').val(s.recapPrompt).on('input', function () { store('recapPrompt', this.value); });
    $('#cb_reset').on('click', () => { store('recapPrompt', DEFAULT_PROMPT); $('#cb_prompt').val(DEFAULT_PROMPT); });
}

jQuery(() => {
    addSettingsPanel();
    $('#extensionsMenu').append(`<div id="cb_wand" class="list-group-item flex-container flexGap5"><div class="fa-solid fa-book-bookmark extensionsMenuExtensionButton"></div><span>Новая глава</span></div>`);
    $('#cb_wand').on('click', askChapterBreak);
    addPanelButton();
    addChatBookRow();

    const { SlashCommandParser, SlashCommand } = ctx();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'nextchapter',
        callback: async () => { await runChapterBreak(); return ''; },
        helpString: 'Новая глава: пересказ в лорбук «Хроника», новый чат с памятью Summaryception и последними сообщениями.',
    }));
});
