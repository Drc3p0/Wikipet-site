/* WikiPet emulator: 240x280 portrait screen, D-pad + A + B.
   The state machine, pack format, counting rules and decoration rules here are the
   reference for the ESP32-C3 firmware port. Rendering is canvas pixel art. */
'use strict';

// ---------- constants (mirror firmware config) ----------
const W = 240, H = 280, SCALE = 2;
const NAV_H = 24, LINE_H = 24, MARGIN = 6;
const FONT = "22px 'VT323', monospace";
// Gameplay rules. These are the firmware's values (core/wp_core.h); the Tuning panel on the page can change them live
// and the "demo speed" switch shortens the two timers so a session fits in a workshop minute.
const RULES_FIRMWARE = { readSeconds: 45, readScroll: 60, foodPerRead: 2, decayMinutes: 180, dailyCap: 15, tiers: [3, 10, 25], hungerMax: 10 };
const RULES = { ...RULES_FIRMWARE, tiers: [...RULES_FIRMWARE.tiers] };
let DEMO_SPEED = true;              // true: read qualifies after 20 s and food drops every 2 min, whatever the rules say
const FLASH_BUDGET = 2400 * 1024;   // C3 pack partition (0x270000 minus filesystem overhead), bytes
const MAX_PACKS = 8;                // firmware WP_MAX_PACKS
Object.defineProperties(globalThis, {
  READ_QUALIFY_MS: { get: () => (DEMO_SPEED ? 20 : RULES.readSeconds) * 1000 },
  READ_QUALIFY_SCROLL: { get: () => RULES.readScroll / 100 },
  DAILY_CAP: { get: () => RULES.dailyCap },
  HUNGER_MAX: { get: () => RULES.hungerMax },
  HUNGER_DECAY_MS: { get: () => (DEMO_SPEED ? 2 : RULES.decayMinutes) * 60000 },
  TIERS: { get: () => RULES.tiers },
});
const PAL = {
  bg: '#f4efe6', ink: '#2b2b33', dim: '#8a8794', nav: '#3b3a4a', navfg: '#f4efe6',
  link: '#1f5fa8', hi: '#ffd166', wall: '#e8d5c0', wall2: '#d9c1a6', floor: '#b08a63', floor2: '#9c7752',
  wood: '#7a5230', wood2: '#5e3d20', green: '#4f9d5d', green2: '#2f6e3b', red: '#d64545', blue: '#3b7dd8',
  yellow: '#f2c14e', purple: '#8c5bd1', teal: '#2fa5a0', white: '#ffffff', black: '#1a1a1f', pink: '#e97fb0',
  orange: '#ef8d3b', gray: '#9a9aa8', skin: '#f5cba7'
};
const BUCKETS = ['space','animals','plants','earth','science','math','technology','tools','transport','geography','history','people','arts','music','stories','food','body','games'];

// decoration table comes from assets/assets.json (same table as the firmware): bucket -> [tier1, tier2, tier3], each [name, slot, frames[]]
let ASSETS = null; const IMG = {};
const DECOR = {};
function assetsReady() { return !!ASSETS; }
async function loadAssets() {
  const base = (typeof location !== 'undefined' && location.href.includes('/artifact/')) ? 'assets/' : 'assets/';
  ASSETS = await (await fetch(base + 'assets.json')).json();
  ASSETS.decor.forEach((tiers, b) => { DECOR[BUCKETS[b]] = tiers.map(t => [t.name, t.slot, t.frames]); });
  const atlas = await new Promise(res => { const im = new Image(); im.onload = () => res(im); im.src = base + ASSETS.atlas; });
  for (const [n, r] of Object.entries(ASSETS.rects)) IMG[n] = { atlas, x: r[0], y: r[1], width: r[2], height: r[3] };
}
// slot positions: [cx, bottom y, scale] in screen px (same numbers as core/wp_ui.cpp SLOT_POS)
const SLOTS = {
  wall_l: [44, 84, 2], wall_c: [120, 84, 2], wall_r: [196, 84, 2],
  shelf_l: [44, 112, 2], shelf_r: [196, 112, 2],
  table: [120, 152, 2], floor_l: [38, 254, 2], floor_r: [204, 254, 2], rug: [120, 260, 2],
  pet_head: [120, 200, 2], pet_hand: [80, 250, 2],
};
const SLOT_ORDER = ['wall_l', 'wall_c', 'wall_r', 'shelf_l', 'shelf_r', 'table', 'floor_l', 'floor_r', 'rug', 'pet_head', 'pet_hand'];
const SLOT_NAMES = { wall_l: 'wall left', wall_c: 'wall centre', wall_r: 'wall right', shelf_l: 'shelf left', shelf_r: 'shelf right', table: 'table', floor_l: 'floor left', floor_r: 'floor right', rug: 'rug', pet_head: 'pet head', pet_hand: 'pet hand' };
const PET_CX = 120, PET_BY = 248, FLOOR_Y = 152;

const DEFAULT_STATE = () => ({
  pet: null,                       // {name, color, eyes, hat}
  hunger: HUNGER_MAX, lastTick: Date.now(),
  counters: Object.fromEntries(BUCKETS.map(b => [b, 0])),
  readIds: {}, dayKey: '', dayReads: 0, totalReads: 0,
  unlocked: [],                    // 'bucket:tier'
  equipped: {},                    // slot -> 'bucket:tier'
  installed: ['Core pack'],   // the rest install from the Packs screen or the side panel
  lastRead: {},                    // packName -> ts (LRU)
  started: Date.now(),
});
let S = DEFAULT_STATE();
let packs = PACKS_BUILTIN.map(p => ({ ...p }));
let userPacks = [];

// The emulator is a demo: every page load starts with a new pet, nothing is kept between visits.
function save() {}
function load() { S = DEFAULT_STATE(); }

function installedPacks() { return [...packs, ...userPacks].filter(p => S.installed.includes(p.name)); }
function allArticles() { return installedPacks().flatMap(p => p.articles.map(a => ({ ...a, pack: p.name }))); }
function articleById(id) { return allArticles().find(a => a.id === id); }
function packBytes(p) { return p.bytes || (p.articles.reduce((n, a) => n + a.text.length * 0.72 + 80, 0) | 0); } // real .wpk size when known, else an LZ4 estimate
function flashUsed() { return installedPacks().reduce((n, p) => n + packBytes(p), 0); }
function todayKey() { const d = new Date(); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }

function tickHunger() {
  const now = Date.now();
  const lost = Math.floor((now - S.lastTick) / HUNGER_DECAY_MS);
  if (lost > 0) { S.hunger = Math.max(0, S.hunger - lost); S.lastTick += lost * HUNGER_DECAY_MS; save(); }
}
function qualifyRead(a) {
  if (S.readIds[a.id]) return [];
  S.readIds[a.id] = 1; S.totalReads++; S.lastReadId = a.id;
  S.hunger = Math.min(HUNGER_MAX, S.hunger + RULES.foodPerRead);
  if (S.dayKey !== todayKey()) { S.dayKey = todayKey(); S.dayReads = 0; }
  const newly = [];
  if (S.dayReads < DAILY_CAP) {
    S.dayReads++;
    S.counters[a.bucket] = (S.counters[a.bucket] || 0) + 1;
    TIERS.forEach((t, i) => {
      const key = a.bucket + ':' + i;
      if (S.counters[a.bucket] >= t && !S.unlocked.includes(key)) {
        S.unlocked.push(key); newly.push(key);
        const d = DECOR[a.bucket][i];
        if (!S.equipped[d[1]]) S.equipped[d[1]] = key;   // auto-fill empty slot
      }
    });
  }
  save();
  return newly;
}

// ---------- rendering helpers ----------
const off = document.createElement('canvas'); off.width = W; off.height = H;
const g = off.getContext('2d');
g.imageSmoothingEnabled = false;
function rect(x, y, w, h, c) { g.fillStyle = c; g.fillRect(x, y, w, h); }
function text(s, x, y, c = PAL.ink, align = 'left') { g.font = FONT; g.fillStyle = c; g.textAlign = align; g.textBaseline = 'top'; g.fillText(s, x, y); }
function textW(s) { g.font = FONT; return g.measureText(s).width; }
function wrap(s, maxW) {
  const words = s.split(/\s+/), lines = []; let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (textW(t) <= maxW) cur = t; else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}
function sprite(name, x, y, scale = 2) { const im = IMG[name]; if (!im) return; g.drawImage(im.atlas, im.x, im.y, im.width, im.height, x, y, im.width * scale, im.height * scale); }
function spriteAt(name, cx, by, scale = 2) { const im = IMG[name]; if (!im) return; g.drawImage(im.atlas, im.x, im.y, im.width, im.height, cx - im.width * scale / 2 | 0, by - im.height * scale, im.width * scale, im.height * scale); }
function tileRow(name, x0, x1, y, scale = 2) { const im = IMG[name]; if (!im) return; for (let x = x0; x < x1; x += im.width * scale) sprite(name, x, y, scale); }
function decorFrames(key) { const [b, t] = key.split(':'); return DECOR[b][+t][2]; }
function equippedFrames(slot) { const k = S.equipped[slot]; return k && S.unlocked.includes(k) ? decorFrames(k) : null; }
function animFrame(frames, speed) { return frames.length > 1 ? frames[(frame / speed | 0) % frames.length] : frames[0]; }
function nav(title, hintL = '', hintR = '') {
  rect(0, 0, W, NAV_H, PAL.nav);
  text(title, W / 2, 1, PAL.navfg, 'center');
  if (hintL) text(hintL, MARGIN, 1, PAL.hi);
  if (hintR) text(hintR, W - MARGIN, 1, PAL.hi, 'right');
}
function footer(s) { rect(0, H - 22, W, 22, PAL.nav); text(s, W / 2, H - 21, PAL.navfg, 'center'); }

// ---------- pet drawing ----------
let frame = 0;
function speciesOf(pet) { return ASSETS.species[pet.species] || ASSETS.species[0]; }
function petFrames(pet) { const sp = speciesOf(pet); return (sp.colours[pet.colour] || sp.colours[0]).frames; }
function drawPet(cx, by, pet, mood, overlays = true) {
  const fr = petFrames(pet); const sp = speciesOf(pet);
  const f = mood === 'sad' ? fr[0] : mood === 'happy' ? fr[(frame / 3 | 0) % fr.length] : fr[(frame / 6 | 0) % fr.length];
  const bob = mood === 'happy' && ((frame / 3 | 0) % 2) ? -4 : 0;
  const sc = sp.scale || 3;
  spriteAt(f, cx, by + bob, sc);
  if (mood === 'sad') text('...', cx + 22, by - 60, PAL.ink);
  if (overlays) { const hand = equippedFrames('pet_hand'); if (hand) { const im = IMG[f]; spriteAt(animFrame(hand, 6), cx - im.width * sc / 2 - 18, by - 2, 2); } }
}

// ---------- screens ----------
let screen = 'boot';
let ctx = {};   // per-screen scratch
let toast = null; // {msg, until}
function showToast(m, ms = 1800) { toast = { msg: m, until: Date.now() + ms }; }

// ---------- speech (mirrors the firmware's say_* functions) ----------
const SAY = { pages: [], i: 0 };
function sayClear() { SAY.pages = []; SAY.i = 0; }
function sayIntro() {
  SAY.pages = [[`Hi! I'm ${S.pet.name}!`, 'I love to learn.'], ['Reading feeds me', 'and helps me grow.'], ['Press UP to read', 'me an article!'], ['The green gels up', 'top are my food.']]; SAY.i = 0;
}
function sayTalk() {
  SAY.i = 0;
  if (!allArticles().length) { SAY.pages = [['I have no books!', 'Plug in USB to add']]; return; }
  if (S.hunger <= 2) { SAY.pages = [["I'm so hungry...", 'Read me something!']]; return; }
  if (!S.totalReads) { SAY.pages = [['Press UP and pick', 'any article for me']]; return; }
  let best = null;
  for (const b of BUCKETS) { const c = S.counters[b] || 0; if (!c) continue; for (let t = 0; t < TIERS.length; t++) if (c < TIERS[t]) { const need = TIERS[t] - c; if (!best || need < best.need) best = { b, t, need }; break; } }
  const r = Math.random() * 3 | 0;
  if (best && r !== 2) { SAY.pages = [[`${best.need} more ${best.b.slice(0, 11)}`, `read${best.need === 1 ? '' : 's'}: ${DECOR[best.b][best.t][0].slice(0, 11)}!`]]; return; }
  const CHAT = [['Try Pick for me', 'in the B menu!'], ["I'm happy! Read", 'me more sometime.'], ['Every article', 'makes me smarter.'], ['Did you know? I', 'remember all I read'],
    ['My room fills up', 'with what we learn'], ['New packs come in', 'through the USB.'], ['I dream about', 'the last article.'], ['Reading at night', 'is my favourite.'],
    ['Ask me again, I', 'always have ideas'], ['Thanks for the', 'pets! Now a story?'],
    ['Which topic is', 'your favourite?'], ['Facts are snacks.', 'Feed me a big one!'], ['I wonder what we', 'will learn today.'], ['The Closet lets', 'you move my stuff'],
    ['Stats shows how', 'much we have read'], ['Search finds any', 'article by name.'], ['At the end of an', 'article, press v'], ['I like it when', 'you read slowly.'],
    ['Is it bedtime?', 'One more article?'], ['Tell a friend what', 'you learned today'], ['Some articles are', 'linked. Follow one'], ['I was tiny once.', 'Look at me now!'],
    ['The more you read', 'the more I decorate']];
  let fav = null; for (const b of BUCKETS) if ((S.counters[b] || 0) > 0 && (!fav || S.counters[b] > S.counters[fav])) fav = b;
  if (fav && Math.random() < 0.25) { SAY.pages = [[`I love ${fav.slice(0, 11)}!`, 'Tell me more?']]; return; }
  if (S.totalReads >= 10 && Math.random() < 0.25) { SAY.pages = [['Look how far we', 'have come:'], [`${S.totalReads} articles read!`, 'You are the best.']]; return; }
  SAY.pages = [CHAT[Math.random() * CHAT.length | 0]];
}
// back in the room after reading: announce new decorations with praise, or just react to the article
let newKeys = [], reactBucket = null;
const PRAISE = [['Wow, you are a', 'great reader!'], ['Look what reading', 'earned us!'], ['Learning looks', 'good on this wall'], ['Every article', 'builds our home.'], ['You did that.', 'I just live here!'], ['Keep reading and', 'the room grows.']];
const REACT = [['That was a good', 'one. Thank you!'], ['Mmm, tasty facts.', 'More like that?'], ['I did not know', 'that before!'], ['My brain feels', 'bigger already.'], ['Reading time is', 'the best time.'],
  ['You read, I grow.', 'Great team.'], ['Can we do another', 'one like that?'], ['I will dream', 'about that one.'], ['Nice! That makes', 'me happy.'], ['Full belly and a', 'full head. Yes!']];
function goRoom(extra) {
  screen = 'room'; ctx = Object.assign({}, extra || {});
  if (newKeys.length) {
    SAY.i = 0; SAY.pages = newKeys.slice(0, 3).map(k => { const [b, t] = k.split(':'); return [`New: ${DECOR[b][+t][0].slice(0, 14)}!`, `from ${b.slice(0, 13)}`]; });
    SAY.pages.push(PRAISE[Math.random() * PRAISE.length | 0]); newKeys = []; reactBucket = null; ctx.happyUntil = Date.now() + 6000;
  } else if (reactBucket) {
    SAY.i = 0; SAY.pages = [Math.random() < 0.5 ? ['That was great.', `More ${reactBucket.slice(0, 13)}?`] : REACT[Math.random() * REACT.length | 0]]; reactBucket = null;
  }
}
function dottedBox(x, y, w, h) { for (let i = 0; i < w; i += 4) { rect(x + i, y, 2, 2, PAL.dim); rect(x + i, y + h - 2, 2, 2, PAL.dim); } for (let j = 0; j < h; j += 4) { rect(x, y + j, 2, 2, PAL.dim); rect(x + w - 2, y + j, 2, 2, PAL.dim); } }
function drawRoom() {
  tickHunger();
  for (let y = NAV_H; y < FLOOR_Y - 8; y += 32) tileRow(ASSETS.base.wall, 0, W, y);
  for (let y = FLOOR_Y - 8; y < H - 24; y += 32) tileRow(ASSETS.base.floor, 0, W, y);
  for (const sl of ['wall_l', 'wall_c', 'wall_r']) { const fr = equippedFrames(sl); if (fr) spriteAt(animFrame(fr, 8), ...SLOTS[sl]); }
  for (const sl of ['shelf_l', 'shelf_r']) { const [cx, by] = SLOTS[sl]; spriteAt(ASSETS.base.bookcase, cx, FLOOR_Y + 8); const fr = equippedFrames(sl); if (fr) spriteAt(animFrame(fr, 8), cx, by); }
  for (const sl of ['wall_l', 'wall_c', 'wall_r', 'table', 'floor_l', 'floor_r']) if (!equippedFrames(sl)) dottedBox(SLOTS[sl][0] - 14, SLOTS[sl][1] - 28, 28, 28);
  const rug = equippedFrames('rug'); spriteAt(rug ? rug[0] : ASSETS.base.rug_green, ...SLOTS.rug);
  spriteAt(ASSETS.base.table, 120, 186);
  { const fr = equippedFrames('table'); if (fr) spriteAt(animFrame(fr, 8), ...SLOTS.table); }
  for (const sl of ['floor_l', 'floor_r']) { const fr = equippedFrames(sl); if (fr) spriteAt(animFrame(fr, 5), ...SLOTS[sl]); }
  const mood = S.hunger <= 2 ? 'sad' : ctx.happyUntil > Date.now() ? 'happy' : 'idle';
  drawPet(PET_CX, PET_BY, S.pet, mood);
  rect(0, 0, W, NAV_H, PAL.nav);
  text(S.pet.name, MARGIN, 1, PAL.navfg);
  for (let i = 0; i < 5; i++) {
    const x = 148 + i * 18;
    if (S.hunger >= (i + 1) * 2) sprite(ASSETS.base.icon_food, x, 4, 1);
    else if (S.hunger === i * 2 + 1) { sprite(ASSETS.base.icon_food, x, 4, 1); rect(x + 8, 4, 8, 16, PAL.nav); }
    else rect(x + 3, 8, 10, 10, PAL.dim);
  }
  if (SAY.pages.length) {   // speech bubble: two lines per page, A advances (same as firmware)
    const [l1, l2] = SAY.pages[SAY.i];
    rect(8, FLOOR_Y - 52, 224, 52, PAL.white); rect(8, FLOOR_Y - 52, 224, 2, PAL.dim); rect(8, FLOOR_Y - 2, 224, 2, PAL.dim);
    text(l1, W / 2, FLOOR_Y - 51, PAL.ink, 'center'); text(l2, W / 2, FLOOR_Y - 28, PAL.ink, 'center');
    footer(SAY.i + 1 < SAY.pages.length ? 'A next' : 'A ok');
  } else {
    if (S.hunger <= 2) { rect(8, FLOOR_Y - 46, 224, 46, PAL.white); rect(8, FLOOR_Y - 46, 224, 2, PAL.dim); text('I am hungry for', W / 2, FLOOR_Y - 45, PAL.ink, 'center'); text('a new article...', W / 2, FLOOR_Y - 22, PAL.ink, 'center'); }
    footer('A talk   B menu   up: read');
  }
}

function menuItems() { return ['Pick for me', 'Library', 'Search', 'Closet', 'Packs', 'Stats', 'New pet']; }
// "Pick for me": same rules as the firmware. 1) an unread article linked from the last one read; 2) otherwise an unread
// article from the least-read topic; 3) nothing left -> say so.
function pickForMe() {
  const all = allArticles(); if (!all.length) { showToast('No packs yet'); return; }
  const byId = Object.fromEntries(all.map(a => [a.id, a]));
  const lastId = S.lastReadId; const last = lastId !== undefined ? byId[lastId] : null;
  let cands = last ? (last.links || []).map(id => byId[id]).filter(a => a && !S.readIds[a.id]) : [];
  if (cands.length) { const a = cands[Math.random() * cands.length | 0]; openReader(a); showToast('Linked: ' + a.title.slice(0, 26)); return; }
  const unreadBuckets = BUCKETS.filter(b => all.some(a => a.bucket === b && !S.readIds[a.id]));
  if (!unreadBuckets.length) { showToast('You read it all! Add packs'); return; }
  const minc = Math.min(...unreadBuckets.map(b => S.counters[b] || 0));
  const least = unreadBuckets.filter(b => (S.counters[b] || 0) === minc);
  const b = least[Math.random() * least.length | 0];
  cands = all.filter(a => a.bucket === b && !S.readIds[a.id]);
  const a = cands[Math.random() * cands.length | 0]; openReader(a); showToast('New topic: ' + b);
}
function drawList(title, items, sel, hint, render) {
  rect(0, 0, W, H, PAL.bg); nav(title, 'B back', '');
  const vis = Math.floor((H - NAV_H - 22) / LINE_H);
  const top = Math.max(0, Math.min(sel - Math.floor(vis / 2), items.length - vis));
  for (let i = 0; i < vis && top + i < items.length; i++) {
    const idx = top + i, y = NAV_H + 2 + i * LINE_H;
    if (idx === sel) rect(0, y, W, LINE_H, PAL.hi);
    render ? render(items[idx], idx, y) : text(items[idx], MARGIN + 6, y, PAL.ink);
  }
  if (items.length > vis) { rect(W - 4, NAV_H, 4, H - NAV_H - 22, PAL.wall2); rect(W - 4, NAV_H + (H - NAV_H - 22) * top / items.length, 4, Math.max(8, (H - NAV_H - 22) * vis / items.length), PAL.dim); }
  footer(hint);
}

let libReturn = null;   // library ctx to return to with B
function openReader(a) {
  if (screen !== 'library' && screen !== 'reader') libReturn = null;
  screen = 'reader';
  const lines = wrap(a.text, W - 2 * MARGIN - 6);
  const rel = [...new Set([...(a.links || []), ...allArticles().filter(x => x.bucket === a.bucket && x.id !== a.id).map(x => x.id)])].slice(0, 6);
  ctx = { a, lines, scroll: 0, opened: Date.now(), maxScroll: 0, rel, relSel: -1, counted: false };
  S.lastRead[a.pack] = Date.now(); save();
}
function drawReader() {
  const { a, lines } = ctx;
  rect(0, 0, W, H, PAL.bg); nav(a.title.length > 19 ? a.title.slice(0, 18) + '~' : a.title);
  const body = lines.length + 1 + ctx.rel.length;
  const vis = Math.floor((H - NAV_H - 22) / LINE_H);
  const totalLines = lines.length + 2 + ctx.rel.length;
  ctx.maxScroll = Math.max(0, totalLines - vis);
  for (let i = 0; i < vis; i++) {
    const li = ctx.scroll + i, y = NAV_H + 2 + i * LINE_H;
    if (li < lines.length) text(lines[li], MARGIN, y, PAL.ink);
    else if (li === lines.length) text('Related:', MARGIN, y, PAL.dim);
    else if (li - lines.length - 1 < ctx.rel.length) {
      const ri = li - lines.length - 1, r = articleById(ctx.rel[ri]);
      if (ctx.relSel === ri) rect(0, y, W, LINE_H, PAL.hi);
      text('> ' + (r ? r.title : '?'), MARGIN, y, PAL.link);
    }
  }
  // progress
  const prog = ctx.maxScroll ? ctx.scroll / ctx.maxScroll : 1;
  rect(W - 4, NAV_H, 4, H - NAV_H - 22, PAL.wall2); rect(W - 4, NAV_H + (H - NAV_H - 26) * prog, 4, 8, PAL.dim);
  // qualify
  if (!ctx.counted && !S.readIds[a.id]) {
    const t = Date.now() - ctx.opened;
    if (t >= READ_QUALIFY_MS || prog >= READ_QUALIFY_SCROLL) {
      ctx.counted = true; const newly = qualifyRead(a); newKeys.push(...newly); reactBucket = a.bucket;
      showToast(newly.length ? 'New: ' + DECOR[newly[0].split(':')[0]][+newly[0].split(':')[1]][0] + '!' : 'Yum! +' + RULES.foodPerRead + ' food', 2200);
      ctx.happyUntil = Date.now() + 4000;
    }
  }
  if (ctx.relSel >= 0) footer('A open  up/down pick  B back'); else if (ctx.scroll >= ctx.maxScroll && ctx.rel.length) footer('down: related   B back'); else footer(S.readIds[a.id] ? 'read   down scroll  B back' : 'reading..  down scroll');
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ ';
function drawSearch() {
  rect(0, 0, W, H, PAL.bg); nav('Search', 'B del', 'A pick');
  rect(MARGIN, NAV_H + 4, W - 2 * MARGIN, LINE_H + 2, PAL.white); rect(MARGIN, NAV_H + 4, W - 2 * MARGIN, 2, PAL.dim);
  text(ctx.q + (frame % 40 < 20 ? '_' : ''), MARGIN + 4, NAV_H + 5, PAL.ink);
  // letter grid 9 x 3
  const gx = 12, gy = NAV_H + 36, cw = 24, ch = 22;
  for (let i = 0; i < LETTERS.length; i++) {
    const x = gx + (i % 9) * cw, y = gy + Math.floor(i / 9) * ch;
    if (!ctx.inList && i === ctx.cur) rect(x - 2, y - 2, cw - 4, ch - 2, PAL.hi);
    text(LETTERS[i] === ' ' ? '_' : LETTERS[i], x + 8, y - 3, PAL.ink, 'center');
  }
  // results
  const res = ctx.q ? allArticles().filter(a => a.title.toUpperCase().startsWith(ctx.q)).concat(allArticles().filter(a => !a.title.toUpperCase().startsWith(ctx.q) && a.title.toUpperCase().includes(ctx.q))).slice(0, 6) : [];
  ctx.res = res;
  const ry = gy + 3 * ch + 6; rect(0, ry - 4, W, 1, PAL.dim);
  if (!ctx.q) text('Pick letters, down: results', MARGIN, ry, PAL.dim);
  res.forEach((a, i) => { const y = ry + i * LINE_H; if (ctx.inList && ctx.sel === i) rect(0, y, W, LINE_H, PAL.hi); text(a.title, MARGIN + 6, y, PAL.link); });
  footer(ctx.inList ? 'A open   up: letters' : 'd-pad move   A add letter');
}

function closetRows() {
  const rows = [];
  for (const slot of SLOT_ORDER) {
    const opts = S.unlocked.filter(k => { const [b, t] = k.split(':'); return DECOR[b][+t][1] === slot; });
    rows.push({ slot, opts });
  }
  return rows;
}
function drawCloset() {
  const rows = closetRows();
  drawList('Closet', rows, ctx.sel, 'left/right choose   B back', (r, i, y) => {
    const cur = S.equipped[r.slot];
    const name = cur ? DECOR[cur.split(':')[0]][+cur.split(':')[1]][0] : (r.opts.length ? '(empty)' : '-');
    text(SLOT_NAMES[r.slot], MARGIN + 4, y, PAL.dim);
    text((r.opts.length > 1 ? '< ' : '') + name + (r.opts.length > 1 ? ' >' : ''), W - MARGIN - 6, y, cur ? PAL.ink : PAL.dim, 'right');
  });
}

function stationRows() { return [...packs, ...userPacks].map(p => ({ p, on: S.installed.includes(p.name) })); }
function drawStation() {
  const rows = stationRows();
  const used = flashUsed();
  drawList('Packs', rows, ctx.sel, 'A install/remove   B back', (r, i, y) => {
    text((r.on ? '[x] ' : '[ ] ') + r.p.name, MARGIN + 4, y, r.on ? PAL.ink : PAL.dim);
    text(Math.round(packBytes(r.p) / 1024) + 'k', W - MARGIN - 6, y, PAL.dim, 'right');
  });
  rect(0, H - 46, W, 24, PAL.bg);
  rect(MARGIN, H - 40, W - 2 * MARGIN, 10, PAL.wall2); rect(MARGIN, H - 40, (W - 2 * MARGIN) * Math.min(1, used / FLASH_BUDGET), 10, used > FLASH_BUDGET * 0.9 ? PAL.red : PAL.green);
  text('flash ' + Math.round(used / 1024) + 'k / ' + Math.round(FLASH_BUDGET / 1024) + 'k', W / 2, H - 46 - 22, PAL.dim, 'center');
}

function drawStats() {
  rect(0, 0, W, H, PAL.bg); nav('Stats', 'B back');
  let y = NAV_H + 4;
  text('Articles read: ' + S.totalReads, MARGIN, y, PAL.ink); y += LINE_H;
  text('Today: ' + S.dayReads + ' / ' + DAILY_CAP, MARGIN, y, PAL.ink); y += LINE_H;
  text('Unlocked: ' + S.unlocked.length + ' / ' + BUCKETS.length * 3, MARGIN, y, PAL.ink); y += LINE_H;
  text('Food: ' + S.hunger + ' / ' + HUNGER_MAX, MARGIN, y, PAL.ink); y += LINE_H + 6;
  const top = BUCKETS.map(b => [b, S.counters[b] || 0]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 6);
  text(top.length ? 'Favourite topics:' : 'Read something to start!', MARGIN, y, PAL.dim); y += LINE_H;
  top.forEach(([b, n]) => { text(b, MARGIN + 8, y, PAL.ink); rect(120, y + 8, Math.min(100, n * 8), 8, PAL.green); text(String(n), 226, y, PAL.ink, 'right'); y += LINE_H; });
  footer('B back');
}

function drawHatch() {
  rect(0, 0, W, H, PAL.bg); nav('Hatch', '', 'A');
  const p = ctx.pet; const sp = speciesOf(p);
  if (p.colour >= sp.colours.length) p.colour = 0;
  spriteAt(ASSETS.eggs[p.colour % 14], 72, 110, 4);
  drawPet(160, 108, p, 'happy', false);
  const rows = [['Kind', sp.name], ['Colour', sp.colours[p.colour].name], ['Name', p.name]];
  rows.forEach(([k, v], i) => {
    const y = 130 + i * (LINE_H + 4);
    if (ctx.row === i) rect(0, y, W, LINE_H, PAL.hi);
    text(k, MARGIN + 4, y, PAL.dim); text('< ' + v + ' >', W - MARGIN - 4, y, PAL.ink, 'right');
  });
  text('<> change   ^v row', W / 2, 232, PAL.dim, 'center');
  footer('A hatch!');
}
const NAMES = ['Pip', 'Mochi', 'Bramble', 'Nova', 'Tofu', 'Zed', 'Wren', 'Biscuit', 'Juniper', 'Quill'];

function drawBoot() {
  rect(0, 0, W, H, PAL.nav);
  spriteAt(ASSETS.eggs[(frame / 20 | 0) % 14], W / 2, 80, 4);
  text('WikiPet', W / 2, 90, PAL.hi, 'center');
  text('offline reading pet', W / 2, 118, PAL.navfg, 'center');
  if (frame % 40 < 25) text('press A', W / 2, 200, PAL.navfg, 'center');
}

function draw() {
  frame++;
  switch (screen) {
    case 'boot': drawBoot(); break;
    case 'hatch': drawHatch(); break;
    case 'room': drawRoom(); break;
    case 'menu': drawList('Menu', menuItems(), ctx.sel, 'A select   B back'); break;
    case 'topics': drawList('Library', ctx.rows, ctx.sel, 'A open   B back', (b, i, y) => { const all = allArticles().filter(a => b === null || a.pack === b); const rd = all.filter(a => S.readIds[a.id]).length; text(topicLabel(b).slice(0, 13), MARGIN + 6, y, rd === all.length ? PAL.dim : PAL.ink); text(rd + '/' + all.length, W - MARGIN - 4, y, PAL.dim, 'right'); }); break;
    case 'library': drawList((ctx.bucket === null ? 'All' : topicLabel(ctx.bucket).slice(0, 12)) + ' (' + ctx.items.length + ')', ctx.items, ctx.sel, 'A read   B back', (a, i, y) => { text((S.readIds[a.id] ? '* ' : '  ') + a.title, MARGIN, y, S.readIds[a.id] ? PAL.dim : PAL.ink); }); break;
    case 'reader': drawReader(); break;
    case 'search': drawSearch(); break;
    case 'closet': drawCloset(); break;
    case 'station': drawStation(); break;
    case 'stats': drawStats(); break;
  }
  if (toast && toast.until > Date.now()) { rect(0, H - 26, W, 26, PAL.hi); rect(0, H - 26, W, 2, PAL.ink); text(toast.msg, W / 2, H - 24, PAL.ink, 'center'); }
  const c = document.getElementById('lcd').getContext('2d');
  c.imageSmoothingEnabled = false; c.drawImage(off, 0, 0, W * SCALE, H * SCALE);
  updatePanel();
}

// ---------- input ----------
function press(btn) {
  const now = Date.now();
  if (screen === 'boot') { if (btn === 'A') { if (S.pet) goRoom(); else { screen = 'hatch'; ctx = { row: 0, pet: { name: NAMES[0], species: 0, colour: 0 } }; } } return; }
  if (screen === 'hatch') {
    const p = ctx.pet;
    if (btn === 'U') ctx.row = (ctx.row + 2) % 3; if (btn === 'D') ctx.row = (ctx.row + 1) % 3;
    const dir = btn === 'L' ? -1 : btn === 'R' ? 1 : 0;
    if (dir) {
      if (ctx.row === 0) { p.species = (p.species + dir + ASSETS.species.length) % ASSETS.species.length; p.colour = 0; }
      if (ctx.row === 1) { const n = speciesOf(p).colours.length; p.colour = (p.colour + dir + n) % n; }
      if (ctx.row === 2) p.name = NAMES[(NAMES.indexOf(p.name) + dir + NAMES.length) % NAMES.length];
    }
    if (btn === 'A') { S = DEFAULT_STATE(); S.pet = p; save(); screen = 'room'; ctx = { happyUntil: now + 3000 }; sayIntro(); }
    return;
  }
  if (screen === 'room') {
    if (SAY.pages.length) { if (btn === 'A') { if (++SAY.i >= SAY.pages.length) sayClear(); } else if (btn === 'B') sayClear(); return; }
    if (btn === 'A') { ctx.happyUntil = now + 2500; sayTalk(); }
    if (btn === 'B') { screen = 'menu'; ctx = { sel: 0 }; }
    if (btn === 'U') openLibrary();
    if (btn === 'D') { screen = 'closet'; ctx = { sel: 0 }; }
    return;
  }
  if (screen === 'menu') {
    const n = menuItems().length;
    if (btn === 'U') ctx.sel = (ctx.sel + n - 1) % n; if (btn === 'D') ctx.sel = (ctx.sel + 1) % n;
    if (btn === 'B') { goRoom(); }
    if (btn === 'A') {
      switch (ctx.sel) {
        case 0: pickForMe(); break;
        case 1: openLibrary(); break;
        case 2: screen = 'search'; ctx = { q: '', cur: 0, inList: false, sel: 0, res: [] }; break;
        case 3: screen = 'closet'; ctx = { sel: 0 }; break;
        case 4: screen = 'station'; ctx = { sel: 0 }; break;
        case 5: screen = 'stats'; ctx = {}; break;
        case 6: screen = 'hatch'; ctx = { row: 0, pet: { name: NAMES[1], species: 0, colour: 1 } }; break;
      }
    }
    return;
  }
  if (screen === 'topics') {
    const n = ctx.rows.length;
    if (btn === 'U') ctx.sel = (ctx.sel + n - 1) % n; if (btn === 'D') ctx.sel = (ctx.sel + 1) % n;
    if (btn === 'A') { topicsSel = ctx.sel; openTopic(ctx.rows[ctx.sel]); }
    if (btn === 'B') { goRoom(); }
    return;
  }
  if (screen === 'library') {
    const n = ctx.items.length;
    if (btn === 'U') ctx.sel = (ctx.sel + n - 1) % n; if (btn === 'D') ctx.sel = (ctx.sel + 1) % n;
    if (btn === 'L') ctx.sel = Math.max(0, ctx.sel - 8); if (btn === 'R') ctx.sel = Math.min(n - 1, ctx.sel + 8);
    if (btn === 'B') openLibrary();
    if (btn === 'A' && n) { libReturn = ctx; openReader(ctx.items[ctx.sel]); }
    return;
  }
  if (screen === 'reader') {
    if (btn === 'U') { if (ctx.relSel > 0) ctx.relSel--; else if (ctx.relSel === 0) ctx.relSel = -1; else ctx.scroll = Math.max(0, ctx.scroll - 3); }
    if (btn === 'D') { if (ctx.scroll < ctx.maxScroll) ctx.scroll = Math.min(ctx.maxScroll, ctx.scroll + 3); else if (ctx.rel.length && ctx.relSel + 1 < ctx.rel.length) ctx.relSel++; }
    if (btn === 'A' && ctx.relSel >= 0) { const r = articleById(ctx.rel[ctx.relSel]); if (r) openReader(r); }
    if (btn === 'B') { if (libReturn) { screen = 'library'; ctx = libReturn; libReturn = null; } else goRoom({ happyUntil: ctx.happyUntil }); }
    return;
  }
  if (screen === 'search') {
    if (!ctx.inList) {
      if (btn === 'L') ctx.cur = (ctx.cur + LETTERS.length - 1) % LETTERS.length;
      if (btn === 'R') ctx.cur = (ctx.cur + 1) % LETTERS.length;
      if (btn === 'U') { if (ctx.cur >= 9) ctx.cur -= 9; }
      if (btn === 'D') { if (ctx.cur + 9 < LETTERS.length) ctx.cur += 9; else if (ctx.res.length) { ctx.inList = true; ctx.sel = 0; } }
      if (btn === 'A' && ctx.q.length < 12) ctx.q += LETTERS[ctx.cur];
      if (btn === 'B') { if (ctx.q) ctx.q = ctx.q.slice(0, -1); else { goRoom(); } }
    } else {
      if (btn === 'U') { if (ctx.sel > 0) ctx.sel--; else ctx.inList = false; }
      if (btn === 'D') ctx.sel = Math.min(ctx.res.length - 1, ctx.sel + 1);
      if (btn === 'A' && ctx.res[ctx.sel]) openReader(ctx.res[ctx.sel]);
      if (btn === 'B') ctx.inList = false;
    }
    return;
  }
  if (screen === 'closet') {
    const rows = closetRows(), n = rows.length;
    if (btn === 'U') ctx.sel = (ctx.sel + n - 1) % n; if (btn === 'D') ctx.sel = (ctx.sel + 1) % n;
    if (btn === 'L' || btn === 'R') {
      const r = rows[ctx.sel]; const opts = [null, ...r.opts]; if (opts.length > 1) {
        let i = opts.indexOf(S.equipped[r.slot] || null); i = (i + (btn === 'R' ? 1 : opts.length - 1)) % opts.length;
        if (opts[i]) S.equipped[r.slot] = opts[i]; else delete S.equipped[r.slot]; save();
      }
    }
    if (btn === 'B') { goRoom(); }
    return;
  }
  if (screen === 'station') {
    const rows = stationRows(), n = rows.length;
    if (btn === 'U') ctx.sel = (ctx.sel + n - 1) % n; if (btn === 'D') ctx.sel = (ctx.sel + 1) % n;
    if (btn === 'A') {
      togglePack(rows[ctx.sel].p);
    }
    if (btn === 'B') { goRoom(); }
    return;
  }
  if (screen === 'stats') { if (btn === 'B' || btn === 'A') { goRoom(); } return; }
}
// Install or remove a pack, with the device's limits (8 packs, 2.4 MB). Used by the Packs screen and the side panel.
function togglePack(p) {
  const on = S.installed.includes(p.name);
  if (p.locked) { showToast('Core pack stays installed'); return; }
  if (on) { S.installed = S.installed.filter(x => x !== p.name); showToast('Removed ' + p.name); }
  else if (S.installed.length >= MAX_PACKS) showToast('Max ' + MAX_PACKS + ' packs: remove one');
  else if (flashUsed() + packBytes(p) > FLASH_BUDGET) showToast('Flash full: remove a pack');
  else { S.installed.push(p.name); showToast('Installed ' + p.name); }
  save(); updateCatalog();
}
function updateCatalog() {
  const el = document.getElementById('catalog'); if (!el) return;
  const used = flashUsed();
  el.innerHTML = `<div class="catbar"><span>${S.installed.length} of ${MAX_PACKS} packs, ${Math.round(used / 1024)} of ${Math.round(FLASH_BUDGET / 1024)} KB flash</span></div>` +
    packs.map(p => { const on = S.installed.includes(p.name); return `<label class="pack ${on ? 'on' : ''}"><input type="checkbox" data-pack="${p.name.replace(/"/g, '&quot;')}" ${on ? 'checked' : ''} ${p.locked ? 'disabled' : ''}> <span class="pn">${p.name}</span> <span class="pm">${p.articles.length} articles, ${Math.round(packBytes(p) / 1024)} KB</span></label>`; }).join('');
}
// Library is two levels: packs (row 0 = everything), then that pack's articles by title. Same as the firmware.
let topicsSel = 0;
function openLibrary() {
  const all = allArticles(); if (!all.length) { screen = 'nopacks'; ctx = {}; return; }
  const rows = [null, ...installedPacks().filter(p => p.articles.length).map(p => p.name)];
  screen = 'topics'; ctx = { rows, sel: Math.min(topicsSel, rows.length - 1) };
}
function openTopic(b) {
  const items = allArticles().filter(a => b === null || a.pack === b).sort((x, y) => x.title.localeCompare(y.title));
  screen = 'library'; ctx = { items, sel: 0, bucket: b };
}
function topicLabel(b) { return b === null ? 'Everything' : b; }

// ---------- host page glue ----------
function updatePanel() {
  const el = document.getElementById('panel'); if (!el) return;
  if (updatePanel.n !== S.installed.length) { updatePanel.n = S.installed.length; updateCatalog(); }
  const used = flashUsed();
  el.innerHTML = `<b>Device state</b><br>screen: ${screen}<br>food: ${S.hunger}/${HUNGER_MAX}<br>reads: ${S.totalReads} (today ${S.dayReads}/${DAILY_CAP})<br>unlocked: ${S.unlocked.length}<br>packs: ${S.installed.join(', ')}<br>flash: ${(used / 1024).toFixed(0)} KB of ${(FLASH_BUDGET / 1024).toFixed(0)} KB<br><br><b>Counters</b><br>` +
    BUCKETS.filter(b => S.counters[b]).map(b => `${b}: ${S.counters[b]}`).join('<br>');
}
function bindButtons() {
  document.querySelectorAll('[data-btn]').forEach(b => {
    const fire = e => { e.preventDefault(); b.classList.add('down'); press(b.dataset.btn); setTimeout(() => b.classList.remove('down'), 120); };
    b.addEventListener('pointerdown', fire);
  });
  const map = { ArrowUp: 'U', ArrowDown: 'D', ArrowLeft: 'L', ArrowRight: 'R', z: 'A', Z: 'A', Enter: 'A', x: 'B', X: 'B', Escape: 'B', Backspace: 'B' };
  window.addEventListener('keydown', e => { const k = map[e.key]; if (k) { e.preventDefault(); press(k); } });
  const cat = document.getElementById('catalog');
  if (cat) cat.addEventListener('change', e => { const n = e.target.dataset.pack; const p = packs.find(x => x.name === n); if (p) togglePack(p); });
  document.getElementById('packfile').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    const r = new FileReader(); r.onload = () => {
      try { const p = JSON.parse(r.result); if (!p.name || !Array.isArray(p.articles)) throw 0; userPacks = userPacks.filter(x => x.name !== p.name); userPacks.push(p); showToast('Pack on USB: ' + p.name, 2500); screen = 'station'; ctx = { sel: 0 }; }
      catch (err) { showToast('Not a pack file'); }
    }; r.readAsText(f);
  });
  document.getElementById('reset').addEventListener('click', () => { try { localStorage.removeItem('wikipet'); } catch (e) {} S = DEFAULT_STATE(); screen = 'hatch'; ctx = { row: 0, pet: { name: NAMES[0], species: 0, colour: 0 } }; updateCatalog(); });
  document.getElementById('starve').addEventListener('click', () => { S.hunger = Math.max(0, S.hunger - 3); save(); });
}
async function main() {
  await loadAssets();
  if (typeof document !== 'undefined' && document.fonts && document.fonts.load) { try { await document.fonts.load(FONT); } catch (e) {} }   // canvas text needs the pixel font ready
  load(); bindButtons();
  if (S.pet && S.pet.species === undefined) S.pet = { name: S.pet.name, species: 0, colour: 0 };   // pets saved by the old emulator
  for (const k of Object.keys(S.equipped || {})) if (!SLOTS[k]) delete S.equipped[k];
  if (S.pet) screen = 'boot'; else { screen = 'hatch'; ctx = { row: 0, pet: { name: NAMES[0], species: 0, colour: 0 } }; }   // first visit: make your pet
  const embedded = typeof location !== 'undefined' && /[?&]embed=1/.test(location.search);
  if (embedded) { const t = document.querySelector('details.tuning'); if (t) t.remove(); }
  bindTuning(); updateCatalog();
  setInterval(draw, 1000 / 30);
}
// ---------- tuning panel (dial in gameplay without editing code) ----------
function bindTuning() {
  const box = document.getElementById('tuning'); if (!box) return;
  const fields = [
    ['readSeconds', 'Seconds on an article before it counts', 5, 300, 5],
    ['readScroll', 'Or % scrolled before it counts', 10, 100, 5],
    ['foodPerRead', 'Food per article', 1, 5, 1],
    ['decayMinutes', 'Minutes per food point lost', 5, 1440, 5],
    ['dailyCap', 'Reads per day that count toward decorations', 1, 50, 1],
    ['tier0', 'Reads in a topic for its 1st decoration', 1, 50, 1],
    ['tier1', '2nd decoration', 1, 100, 1],
    ['tier2', '3rd decoration', 1, 200, 1],
  ];
  const get = k => k.startsWith('tier') ? RULES.tiers[+k[4]] : RULES[k];
  const set = (k, v) => { if (k.startsWith('tier')) RULES.tiers[+k[4]] = v; else RULES[k] = v; };
  box.innerHTML = '<label class="tune"><input type="checkbox" id="demospeed" checked> Demo speed (20 s reads, food drops every 2 min)</label>' +
    fields.map(([k, label, min, max, step]) => `<label class="tune"><span>${label}</span><input type="number" data-rule="${k}" min="${min}" max="${max}" step="${step}" value="${get(k)}"></label>`).join('') +
    '<div class="tunebtns"><button id="tune-reset" class="sm">Pet defaults</button><button id="tune-send" class="sm">Use these on a real pet</button></div><p id="tune-out"><small></small></p>';
  const refresh = () => { box.querySelectorAll('input[data-rule]').forEach(i => { i.value = get(i.dataset.rule); }); };
  box.addEventListener('input', e => { const k = e.target.dataset.rule; if (k) { const v = +e.target.value; if (!isNaN(v) && v > 0) set(k, v); } });
  document.getElementById('demospeed').addEventListener('change', e => { DEMO_SPEED = e.target.checked; });
  document.getElementById('tune-reset').addEventListener('click', () => { Object.assign(RULES, RULES_FIRMWARE, { tiers: [...RULES_FIRMWARE.tiers] }); refresh(); });
  document.getElementById('tune-send').addEventListener('click', () => {
    // hand the eight numbers to the loader page's Gameplay rules box (same order as the pet's RULES command)
    const t = RULES.tiers; const v = [RULES.readSeconds, RULES.readScroll, RULES.foodPerRead, RULES.decayMinutes, RULES.dailyCap, t[0], t[1], t[2]];
    window.open('../#rules=' + v.join(','), '_blank');
    document.getElementById('tune-out').innerHTML = '<small>Opened the Loader with these rules filled in. There: connect the pet, then Send to pet.</small>';
  });
}
if (typeof document !== 'undefined' && document.getElementById('lcd')) main();
if (typeof module !== 'undefined') module.exports = { press, qualifyRead, DECOR, SLOTS, BUCKETS, loadAssets, get S() { return S; }, set S(v) { S = v; }, get screen() { return screen; }, get ctx() { return ctx; }, SAY, allArticles, flashUsed, DEFAULT_STATE, openReader, draw, wrap };
