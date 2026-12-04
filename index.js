/**
 * Quick Lorebook Viewer for SillyTavern
 *
 * A lightweight, READ-ONLY panel to browse the lorebooks (World Info) that
 * apply to the current chat, without opening the World Info editor.
 *
 * - Sources: global, chat, persona, and the character's (or group members')
 *   primary and additional lorebooks.
 * - Nothing is written, saved, cached on disk or duplicated. Settings are not stored.
 * - Uses only SillyTavern.getContext() (+ the public /api/worldinfo/get
 *   endpoint as a fallback), and reads world_info for additional lorebooks.
 *
 * Install: SillyTavern/public/scripts/extensions/third-party/quick-lorebook-viewer/
 *   (or data/<user>/extensions/quick-lorebook-viewer/) and reload.
 */

const BTN_ID = 'qlv_button';
const MENU_ID = 'qlv_menu_item';
const PANEL_ID = 'qlv_panel';
const MAX_KEY_CHIPS = 5;
const CATEGORIES = ['All', 'Global', 'Chat', 'Character', 'Additional', 'Persona'];

const state = {
    token: 0,
    books: [],
    category: 'All',
    openEntries: new Set(), // UI state only, lives in memory
};

let panel = null;
let listEl = null;
let searchEl = null;
let statusEl = null;
let menuEl = null;
let refreshTimer = null;

const ctx = () => SillyTavern.getContext();

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
}

function toArr(v) {
    if (Array.isArray(v)) return v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
    if (typeof v === 'string' && v.trim()) return v.split(',').map(s => s.trim()).filter(Boolean);
    return [];
}

/* ------------------------------------------------------------------ */
/* Data: which lorebooks apply, and loading them (read-only)           */
/* ------------------------------------------------------------------ */

// "Additional lorebooks" are kept in World Info settings, which getContext() does not expose.
async function additionalLore() {
    try {
        const { world_info } = await import('/scripts/world-info.js');
        return world_info?.charLore ?? [];
    } catch (err) {
        console.warn('[QLV] could not read additional lorebooks', err);
        return [];
    }
}

async function collectSources() {
    const c = ctx();
    const map = new Map(); // lorebook name -> Set of source tags
    const add = (name, tag) => {
        if (typeof name !== 'string' || !name.trim()) return;
        const n = name.trim();
        if (!map.has(n)) map.set(n, new Set());
        map.get(n).add(tag);
    };

    // Global lorebooks: the multi-select in the World Info panel.
    document.querySelectorAll('#world_info option:checked').forEach(o => add(o.textContent, 'Global'));

    // Chat lorebook.
    add(c.chatMetadata?.world_info, 'Chat');

    // Persona lorebook.
    add(c.powerUserSettings?.persona_description_lorebook, 'Persona');

    // Character lorebook (or each group member's).
    const chars = [];
    if (c.groupId != null) {
        const group = c.groups?.find(g => String(g.id) === String(c.groupId));
        for (const avatar of group?.members ?? []) {
            const ch = c.characters?.find(x => x.avatar === avatar);
            if (ch) chars.push(ch);
        }
    } else if (c.characterId != null && c.characters?.[c.characterId]) {
        chars.push(c.characters[c.characterId]);
    }
    const extra = await additionalLore();
    for (const ch of chars) {
        const suffix = chars.length > 1 ? `: ${ch.name}` : '';
        add(ch.data?.extensions?.world, `Character${suffix}`);
        const fileName = ch.avatar?.replace(/\.[^/.]+$/, '');
        extra.find(x => x.name === fileName)?.extraBooks?.forEach(book => add(book, `Additional${suffix}`));
    }

    return [...map.entries()].map(([name, tags]) => ({ name, tags: [...tags] }));
}

async function fetchBook(name) {
    const c = ctx();
    if (typeof c.loadWorldInfo === 'function') {
        try {
            const data = await c.loadWorldInfo(name);
            if (data && data.entries) return data;
        } catch (err) {
            console.debug('[QLV] loadWorldInfo failed, falling back to API', err);
        }
    }
    const res = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ name }),
    });
    if (!res.ok) return null;
    return await res.json();
}

// Build a plain view-model. Never mutates or keeps a reference to the source data.
function normalizeBook(src, data) {
    const raw = data && data.entries ? Object.values(data.entries) : [];
    const entries = raw.map((e) => {
        const keys = toArr(e.key);
        const secondary = toArr(e.keysecondary);
        const name = typeof e.comment === 'string' ? e.comment.trim() : '';
        const display = name || keys[0] || `Entry #${e.uid}`;
        return {
            uid: e.uid,
            display,
            keys,
            secondary,
            content: typeof e.content === 'string' ? e.content : '',
            disabled: !!e.disable,
            constant: !!e.constant,
            hay: [display, name, ...keys, ...secondary].join('\n').toLowerCase(),
        };
    });
    entries.sort((a, b) => (Number(a.uid) || 0) - (Number(b.uid) || 0));
    return { name: src.name, tags: src.tags, entries, failed: data == null };
}

async function load() {
    const token = ++state.token;
    setStatus('Loading…');
    const sources = await collectSources();
    if (token !== state.token) return;
    if (!sources.length) {
        state.books = [];
        render();
        return;
    }
    const results = await Promise.all(sources.map(async (s) => {
        try {
            return { src: s, data: await fetchBook(s.name) };
        } catch (err) {
            console.warn('[QLV] could not load lorebook', s.name, err);
            return { src: s, data: null };
        }
    }));
    if (token !== state.token) return; // a newer load started
    state.books = results.map(r => normalizeBook(r.src, r.data));
    render();
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
}

function buildEntry(book, e) {
    const id = `${book.name}::${e.uid}`;
    const d = el('details', 'qlv-entry');
    d.dataset.hay = e.hay;
    if (e.disabled) d.classList.add('qlv-disabled');

    const sum = el('summary', 'qlv-entry-sum');
    const row = el('div', 'qlv-entry-row');
    row.append(el('span', 'qlv-entry-title', e.display));
    if (e.constant) row.append(el('span', 'qlv-badge', 'Constant'));
    if (e.disabled) row.append(el('span', 'qlv-badge qlv-badge-off', 'Off'));
    sum.append(row);

    const keysRow = el('div', 'qlv-keys');
    if (e.keys.length) {
        e.keys.slice(0, MAX_KEY_CHIPS).forEach(k => keysRow.append(el('span', 'qlv-key', k)));
        if (e.keys.length > MAX_KEY_CHIPS) keysRow.append(el('span', 'qlv-key qlv-key-more', `+${e.keys.length - MAX_KEY_CHIPS}`));
    } else {
        keysRow.append(el('span', 'qlv-nokeys', e.constant ? 'always active' : 'no keywords'));
    }
    sum.append(keysRow);
    d.append(sum);

    // Content is built lazily, only when the entry is first opened.
    const ensureContent = () => {
        if (d.querySelector('.qlv-content')) return;
        const box = el('div', 'qlv-content');
        if (e.keys.length > MAX_KEY_CHIPS) {
            box.append(el('div', 'qlv-meta', `Keywords: ${e.keys.join(', ')}`));
        }
        if (e.secondary.length) {
            box.append(el('div', 'qlv-meta', `Secondary: ${e.secondary.join(', ')}`));
        }
        box.append(el('div', 'qlv-text', e.content || '(empty)'));
        d.append(box);
    };

    d.addEventListener('toggle', () => {
        if (d.open) {
            state.openEntries.add(id);
            ensureContent();
        } else {
            state.openEntries.delete(id);
        }
    });
    if (state.openEntries.has(id)) {
        d.open = true;
        ensureContent();
    }
    return d;
}

const inCategory = (tags, category) => category === 'All' || tags.some(t => t.split(':')[0] === category);

function renderMenu() {
    menuEl.replaceChildren(...CATEGORIES.map((category) => {
        const count = state.books.filter(b => inCategory(b.tags, category)).length;
        const btn = el('button', 'qlv-tab', `${category} ${count}`);
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(category === state.category));
        btn.addEventListener('click', () => {
            state.category = category;
            render();
        });
        return btn;
    }));
}

function render() {
    if (!listEl) return;
    renderMenu();
    listEl.replaceChildren();

    if (!state.books.length) {
        listEl.append(el('div', 'qlv-empty',
            'No lorebook is attached. Attach a global, chat, character, additional or persona lorebook.'));
        setStatus('0 lorebooks');
        return;
    }

    const books = state.books.filter(b => inCategory(b.tags, state.category));
    if (!books.length) {
        listEl.append(el('div', 'qlv-empty', `No ${state.category} lorebook here.`));
    }

    for (const book of books) {
        const bk = el('details', 'qlv-book');
        bk.open = true;

        const sum = el('summary', 'qlv-book-sum');
        sum.append(el('span', 'qlv-book-name', book.name));
        const tags = el('span', 'qlv-book-tags');
        book.tags.forEach(t => tags.append(el('span', 'qlv-tag', t)));
        sum.append(tags);
        const count = el('span', 'qlv-count', String(book.entries.length));
        sum.append(count);
        bk.append(sum);

        if (book.failed) {
            bk.append(el('div', 'qlv-empty', 'Could not load this lorebook (it may have been renamed or deleted).'));
        } else if (!book.entries.length) {
            bk.append(el('div', 'qlv-empty', 'No entries.'));
        } else {
            const body = el('div', 'qlv-book-body');
            book.entries.forEach(e => body.append(buildEntry(book, e)));
            bk.append(body);
        }
        listEl.append(bk);
    }
    applyFilter();
}

// Instant filter on name + keywords. Only toggles `hidden`, so open entries stay open.
function applyFilter() {
    if (!listEl) return;
    const terms = (searchEl?.value || '').toLowerCase().split(/\s+/).filter(Boolean);
    const searching = terms.length > 0;
    let shown = 0;
    let total = 0;
    let booksShown = 0;

    listEl.querySelectorAll('.qlv-book').forEach((bk) => {
        const entries = bk.querySelectorAll('.qlv-entry');
        let visible = 0;
        entries.forEach((en) => {
            const ok = terms.every(t => en.dataset.hay.includes(t));
            en.hidden = !ok;
            if (ok) visible++;
        });
        total += entries.length;
        shown += visible;
        bk.hidden = searching && visible === 0;
        if (!bk.hidden) booksShown++;
        if (searching && visible > 0) bk.open = true;
        const countEl = bk.querySelector('.qlv-count');
        if (countEl) countEl.textContent = searching ? `${visible}/${entries.length}` : String(entries.length);
    });

    const old = listEl.querySelector('.qlv-nomatch');
    if (old) old.remove();
    if (searching && total > 0 && shown === 0) {
        listEl.append(el('div', 'qlv-empty qlv-nomatch', 'No entries match your search.'));
    }

    if (state.books.length) {
        setStatus(searching
            ? `${shown} of ${total} entries match`
            : `${total} entries · ${booksShown} lorebook${booksShown === 1 ? '' : 's'}`);
    }
}

function buildPanel() {
    panel = el('div', 'qlv-panel');
    panel.id = PANEL_ID;
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Quick Lorebook Viewer');

    const header = el('div', 'qlv-header');
    const title = el('div', 'qlv-title');
    title.append(el('i', 'fa-solid fa-book-open'), el('span', '', 'Lorebook'));
    const spacer = el('div', 'qlv-spacer');

    const refreshBtn = el('button', 'qlv-iconbtn');
    refreshBtn.type = 'button';
    refreshBtn.title = 'Refresh';
    refreshBtn.append(el('i', 'fa-solid fa-rotate'));
    refreshBtn.addEventListener('click', () => load());

    const closeBtn = el('button', 'qlv-iconbtn');
    closeBtn.type = 'button';
    closeBtn.title = 'Close';
    closeBtn.append(el('i', 'fa-solid fa-xmark'));
    closeBtn.addEventListener('click', closePanel);

    header.append(title, spacer, refreshBtn, closeBtn);

    const searchWrap = el('div', 'qlv-search');
    searchEl = el('input', 'text_pole qlv-search-input');
    searchEl.type = 'search';
    searchEl.placeholder = 'Search name or keyword…';
    searchEl.autocomplete = 'off';
    searchEl.spellcheck = false;
    searchEl.addEventListener('input', applyFilter);
    searchWrap.append(searchEl);

    menuEl = el('div', 'qlv-menu');
    statusEl = el('div', 'qlv-status');
    listEl = el('div', 'qlv-list');

    panel.append(header, menuEl, searchWrap, statusEl, listEl);
    document.body.append(panel);
}

function onKeyDown(e) {
    if (e.key === 'Escape' && panel && !panel.hidden && !e.defaultPrevented) closePanel();
}

function openPanel() {
    if (!panel) buildPanel();
    panel.hidden = false;
    document.getElementById(BTN_ID)?.classList.add('qlv-active');
    document.addEventListener('keydown', onKeyDown);
    load(); // always fresh on open
    // Only auto-focus on devices with a real pointer, so phones don't pop the keyboard.
    if (window.matchMedia?.('(pointer: fine)').matches) searchEl.focus();
}

function closePanel() {
    if (!panel) return;
    panel.hidden = true;
    document.getElementById(BTN_ID)?.classList.remove('qlv-active');
    document.removeEventListener('keydown', onKeyDown);
}

function togglePanel() {
    if (panel && !panel.hidden) closePanel();
    else openPanel();
}

// Refresh while open when the chat or lorebook setup changes.
function scheduleRefresh() {
    if (!panel || panel.hidden) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(load, 250);
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

function activate(node) {
    node.on('click', togglePanel).on('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            togglePanel();
        }
    });
}

function addButton() {
    if (document.getElementById(BTN_ID) || document.getElementById(MENU_ID)) return;
    const bar = $('#leftSendForm');
    if (bar.length) {
        const btn = $(`<div id="${BTN_ID}" class="fa-solid fa-book-open interactable" title="Lorebook" tabindex="0" role="button"></div>`);
        bar.append(btn);
        activate(btn);
        return;
    }
    // Fallback: entry in the extensions (wand) menu.
    const item = $(`<div id="${MENU_ID}" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
        <div class="fa-solid fa-book-open extensionsMenuExtensionButton"></div>Lorebook
    </div>`);
    $('#extensionsMenu').append(item);
    activate(item);
}

jQuery(() => {
    const { eventSource, eventTypes } = ctx();
    addButton();

    for (const name of ['CHAT_CHANGED', 'WORLDINFO_UPDATED', 'WORLDINFO_SETTINGS_UPDATED', 'GROUP_UPDATED', 'CHARACTER_EDITED', 'PERSONA_CHANGED']) {
        if (eventTypes?.[name]) eventSource.on(eventTypes[name], scheduleRefresh);
    }
    // Global lorebook selection changes.
    $(document).on('change', '#world_info', scheduleRefresh);
});
    
