// ==UserScript==
// @name         Marriott roll-in shower tagger
// @namespace    marriott-roll-in-shower
// @version      2.7.0
// @description  Tags hotels and room types with roll-in showers on marriott.com, including search results and the booking flow
// @match        https://www.marriott.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ---------- Reading Marriott's wording ---------- */

  const ROLL_IN = /roll[\s-]*in\s+shower|shower[\s:(-]+roll[\s-]*in\b|douches?\s+(?:\S+\s+){0,3}(?:fauteuils?\s+roulants?|plain[\s-]pied|sans\s+(?:seuil|rebord))/i;
  const NEGATIVE = /\b(?:no|not|without|pas|aucune?|unavailable)\b|\bsans\s+douche/i;

  // Judge each clause alone: Marriott also writes "This room type does not offer
  // accessible rooms with roll-in showers", often in one long comma-separated text.
  const mentionsRollIn = (text) => ROLL_IN.test(text) &&
    text.split(/[,.;\n]/).some((clause) => ROLL_IN.test(clause) && !NEGATIVE.test(clause));

  /* ---------- Marriott's own room information, per hotel ---------- */

  const CACHE_KEY = 'rollin-shower-cache-v5';
  const PAUSE_KEY = 'rollin-shower-pause-v1';
  const HOUR = 60 * 60 * 1000;
  const CACHE_MS = 7 * 24 * HOUR;
  const MAX_ROOMS = 10;         // room lookups at a time
  const MAX_OVERVIEW = 2;       // overview pages at a time: they are heavy, and Marriott may refuse them
  const PAUSE_MS = { rooms: HOUR, overview: 24 * HOUR };  // how long to stop asking after a refusal

  const load = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
  const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ } };

  // What is known per hotel. In both fields, undefined = not known yet and null = the lookup failed.
  // rooms:  level per room code
  // listed: whether the overview page lists roll-in showers; only asked when no room shows one,
  //         because the room service leaves out some hotels' accessible rooms.
  const hotels = {};
  for (const [code, hotel] of Object.entries(load(CACHE_KEY))) {
    if (Date.now() - hotel.time < CACHE_MS) hotels[code] = hotel;
  }
  const distance = {};          // how far each hotel's card is from the screen, in pixels

  // Remember answers only, so failures are retried on the next page.
  function saveHotels() {
    const answers = load(CACHE_KEY);
    for (const [code, { time, rooms, listed }] of Object.entries(hotels)) {
      if (rooms) answers[code] = { time, rooms, listed: listed ?? undefined };
    }
    for (const code of Object.keys(answers)) if (!(Date.now() - answers[code].time < CACHE_MS)) delete answers[code];
    save(CACHE_KEY, answers);
  }

  // 'all'  = the room itself is described as having a roll-in shower
  // 'some' = some rooms of this type have one
  // 'twin' = some do, and they are listed separately, behind the accessibility filter
  function roomLevel(room) {
    if ([room.name, room.description].some((s) => s && mentionsRollIn(s))) return 'all';
    const details = (room.details || []).flatMap((d) => d.descriptions || []);
    return details.some((s) => s && mentionsRollIn(s)) ? 'some' : 'none';
  }

  // What a room is, apart from its accessibility: the same for a room and its roll-in version.
  const roomKind = (room) => [room.name, room.description].join(',').toLowerCase().split(',')
    .map((part) => part.trim()).filter((part) => part && !/accessible/.test(part)).sort().join(',');

  async function get(kind, url) {
    if (Date.now() < load(PAUSE_KEY)[kind]) throw new Error(`${kind}: paused after a refusal`);
    const response = await fetch(url);
    if (response.status === 403 || response.status === 429) save(PAUSE_KEY, { ...load(PAUSE_KEY), [kind]: Date.now() + PAUSE_MS[kind] });
    if (!response.ok) throw new Error(`${kind}: HTTP ${response.status}`);
    return response;
  }

  // Always ask in English, so this works whatever language the site is shown in.
  async function fetchRooms(code) {
    const response = await get('rooms', `/services/marriott-hws/roomCards?marsha=${encodeURIComponent(code)}&locale=en-US&acrsEnabled=false`);
    const edges = (await response.json())?.data?.property?.roomTypes?.edges;
    if (!edges?.length) throw new Error('rooms: no information');
    const rooms = {};
    const kindsWithRollIn = new Set(edges.filter(({ node }) => roomLevel(node) === 'all').map(({ node }) => roomKind(node)));
    for (const { node } of edges) {
      const level = roomLevel(node);
      rooms[node.roomTypeCode.toUpperCase()] = level === 'none' && kindsWithRollIn.has(roomKind(node)) ? 'twin' : level;
    }
    return rooms;
  }

  // The hotel's overview page lists "Roll-in Shower" under "Guest Room Accessibility".
  async function fetchListed(code) {
    const response = await get('overview', `/en-us/hotels/travel/${encodeURIComponent(code.toLowerCase())}`);
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const features = [...page.querySelectorAll('.accordion-content p, .accordion-content li, .accordion-content b')]
      .map((el) => el.textContent.trim());
    if (!features.some((text) => /accessib/i.test(text))) throw new Error('overview: no accessibility section');
    return features.some((text) => text.length < 200 && mentionsRollIn(text));
  }

  const anyRollIn = (rooms) => Object.values(rooms || {}).some((level) => level !== 'none');

  // Asks for each hotel once, a few at a time, closest to the screen first.
  function lane(max, work) {
    const asked = new Set();
    const queue = [];
    let active = 0;
    function pump() {
      while (active < max && queue.length) {
        const code = queue.reduce((a, b) => ((distance[b] ?? 0) < (distance[a] ?? 0) ? b : a));
        queue.splice(queue.indexOf(code), 1);
        active++;
        work(code).finally(() => { active--; saveHotels(); scan(); pump(); });
      }
    }
    return (code) => { if (!asked.has(code)) { asked.add(code); queue.push(code); pump(); } };
  }

  const failed = (code) => (error) => { console.info(`[roll-in shower] ${code}: ${error.message}`); return null; };
  const askRooms = lane(MAX_ROOMS, async (code) => {
    const rooms = await fetchRooms(code).catch(failed(code));
    hotels[code] = { time: Date.now(), rooms };
  });
  const askListed = lane(MAX_OVERVIEW, async (code) => {
    hotels[code].listed = await fetchListed(code).catch(failed(code));
  });

  // Returns what is known about the hotel, or undefined while waiting for its rooms.
  function lookup(code) {
    const hotel = hotels[code.toUpperCase()];
    if (!hotel) askRooms(code.toUpperCase());
    return hotel;
  }

  // near: whether the hotel is on or close to the screen. Overview pages are only loaded for those.
  function hotelBadge(code, near) {
    const hotel = lookup(code);
    if (!hotel) return null;
    if (anyRollIn(hotel.rooms)) return 'hotel';
    if (hotel.listed === undefined && near) askListed(code.toUpperCase());
    if (hotel.listed) return 'listed';
    return hotel.listed === null ? 'unknown' : null;
  }

  // groupCode: the broader room type whose text Marriott shows under Room Details.
  function roomBadge(hotelCode, roomCode, roomName, groupCode = '') {
    if (mentionsRollIn(roomName)) return 'all';
    const hotel = lookup(hotelCode);
    if (!hotel) return null;
    const level = hotel.rooms?.[roomCode.toUpperCase()];
    const groupLevel = hotel.rooms?.[groupCode.toUpperCase()];
    if (level && level !== 'none') return level;
    if (groupLevel && groupLevel !== 'none') return 'some';
    return level || groupLevel ? null : 'unknown';
  }

  /* ---------- Tagging the page ---------- */

  // Tags are attributes + CSS only: no nodes are added, so the site's own rendering is not disturbed.
  const BADGE = 'data-rollin-badge';
  const CARD = 'data-rollin-card';
  const TEXT = 'data-rollin-text';
  const PIN = 'data-rollin-pin';
  const SKIP = 'script, style, noscript, template, textarea, option';

  const style = document.createElement('style');
  style.textContent = `
    [${CARD}] { outline: 4px solid #0a7d33 !important; outline-offset: 0; }
    [${BADGE}]::before, [${TEXT}]::before {
      content: "\\267F  ROLL-IN SHOWER";
      padding: 3px 8px;
      border-radius: 4px;
      background: #0a7d33;
      color: #fff;
      font: 700 12px/1.3 sans-serif;
      letter-spacing: .3px;
      white-space: nowrap;
    }
    [${BADGE}]::before { display: table; margin: 0 0 6px; }
    [${TEXT}]::before { display: inline-block; margin: 0 8px 4px 0; }
    [${BADGE}="hotel"]::before { content: "\\267F  HAS ROLL-IN SHOWER ROOMS"; }
    .property-card[${CARD}] { border-radius: 14px; }
    [${CARD}="listed"] { outline-color: #ffd500 !important; }
    [${BADGE}="listed"]::before { content: "\\267F  ROLL-IN SHOWER LISTED: ASK HOTEL"; background: #ffd500; color: #111; }
    [${BADGE}="some"]::before { content: "\\267F  ROLL-IN SHOWER: SOME ROOMS"; }
    [${BADGE}="twin"]::before { content: "\\267F  ROLL-IN SHOWER: SOME ROOMS, USE ACCESSIBILITY FILTER"; white-space: normal; }
    @media (max-width: 600px) { [${BADGE}="twin"]::before { content: "\\267F  SOME ROOMS: USE ACCESSIBILITY FILTER"; } }
    [${BADGE}="unknown"]::before { content: "ROLL-IN SHOWER: COULD NOT CHECK"; background: #666; }
    [${PIN}]::before { content: "\\267F"; margin: 0 5px 0 -1px; padding: 1px 3px; border-radius: 3px; background: #0a7d33; color: #fff; font: 700 12px/1.2 sans-serif; }
    [${PIN}="listed"]::before { background: #ffd500; color: #111; }
    .m-map-pin[${PIN}="hotel"]:not(:hover):not(.active) { background-color: #0a7d33; }
    .m-map-pin[${PIN}="hotel"]:not(:hover):not(.active)::after { border-top-color: #0a7d33; }
    .m-map-pin[${PIN}="listed"]:not(:hover):not(.active) { background-color: #ffd500; color: #111 !important; }
    .m-map-pin[${PIN}="listed"]:not(:hover):not(.active)::after { border-top-color: #ffd500; }
    [${PIN}="unknown"]::before { content: "\\267F?"; background: #666; }
    [${TEXT}] { background: #fff3a3 !important; color: #111 !important; }
  `;
  document.head.appendChild(style);

  function setAttr(el, name, value) {
    if (value === null) { if (el.hasAttribute(name)) el.removeAttribute(name); }
    else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }

  function tag(card, title, badge) {
    if (title) setAttr(title, BADGE, badge);
    if (card) setAttr(card, CARD, badge && badge !== 'unknown' ? badge : null);
  }

  // Search results: one card per hotel. The whole page is looked up ahead of scrolling.
  function tagSearchResults() {
    const cards = [...document.querySelectorAll('.property-card[data-marsha]')].filter((card) => card.dataset.marsha);
    // Measure every card before asking for any hotel, so the first requests go to the closest ones.
    for (const card of cards) {
      const box = card.getBoundingClientRect();
      // Cards the site has not revealed yet have no size or position: they come last.
      distance[card.dataset.marsha.toUpperCase()] = box.height ? Math.max(0, box.top - innerHeight, -box.bottom) : 1e6;
    }
    cards.sort((a, b) => distance[a.dataset.marsha.toUpperCase()] - distance[b.dataset.marsha.toUpperCase()]);
    for (const card of cards) {
      const title = card.querySelector('.title-container') || card.querySelector('.t-subtitle-xl');
      if (title) tag(card, title, hotelBadge(card.dataset.marsha, distance[card.dataset.marsha.toUpperCase()] < 600));
    }
    if (cards.length) rememberList();
  }

  // On phones the map replaces the list, so remember the list's order and hotel positions for it.
  let list = null;
  const searchId = () => location.pathname + location.search.replace(/[?&](?:view|deviceType)=[^&]*/g, '');
  function rememberList() {
    const spots = [...document.querySelectorAll('.property-card[data-map="true"][data-marsha]')].map((card) => {
      let spot = {};
      try { spot = JSON.parse(card.dataset.property); } catch { /* no position: the check below fails */ }
      return { code: card.dataset.marsha, x: Number(spot.lat && spot.long), y: Math.log(Math.tan(Math.PI / 4 + spot.lat * Math.PI / 360)) };
    });
    list = { search: searchId(), spots };
  }

  const pinNumber = (pin) => Number(pin.className.match(/\bpin-(\d+)\b/)?.[1] ?? NaN);

  // Largest gap, in pixels, between where the pins are and where the remembered hotels should be.
  function misfit(points) {
    const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
    const from = mean(points.map((p) => p[0]));
    const to = mean(points.map((p) => p[1]));
    const scale = points.reduce((sum, p) => sum + (p[0] - from) * (p[1] - to), 0) / points.reduce((sum, p) => sum + (p[0] - from) ** 2, 0);
    return Math.max(...points.map((p) => Math.abs(p[1] - to - scale * (p[0] - from))));
  }

  // A wrong tag is worse than none: use the remembered list only for the same search, with the
  // same number of hotels, all in the right places.
  let checkedPin = null;
  let retries = 0;
  function listMatches(pins) {
    if (!list || list.search !== searchId() || list.spots.length !== pins.length) return false;
    if (checkedPin === pins[0]) return true;
    const placed = pins.map((pin) => ({ box: pin.getBoundingClientRect(), spot: list.spots[pinNumber(pin)] }));
    const ok = pins.length > 2 && placed.every(({ box, spot }) => spot && box.height)
      && misfit(placed.map(({ box, spot }) => [spot.x, box.x + box.width / 2])) < 4
      && misfit(placed.map(({ box, spot }) => [spot.y, box.bottom])) < 4;
    if (ok) { checkedPin = pins[0]; retries = 0; }
    else if (retries++ < 10) setTimeout(scheduleScan, 500);  // the map may still be moving
    return ok;
  }

  // Search results on the map: pin number N is the Nth hotel of the list.
  function tagMapPins() {
    const pins = [...document.querySelectorAll('.m-map-pin')];
    if (!pins.length) { checkedPin = null; retries = 0; return; }
    const cards = document.querySelectorAll('.property-card[data-map="true"][data-marsha]');
    const remembered = !cards.length && listMatches(pins);
    for (const pin of pins) {
      const code = remembered ? list.spots[pinNumber(pin)].code : cards[pinNumber(pin)]?.dataset.marsha;
      const box = pin.getBoundingClientRect();
      const near = box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
      setAttr(pin, PIN, code ? hotelBadge(code, near) : null);
    }
  }

  // productId is encoded text such as "YULMD|MAWV|GENR|2026-12-24|...": hotel, rate, room group.
  function groupCodeFrom(productId) {
    try { return atob(productId).split('|')[2] || ''; } catch { return ''; }
  }

  // "Select a Room and Rate": the Room Details link holds the hotel and room codes.
  function tagRates() {
    for (const link of document.querySelectorAll('a[href*="roomPoolCode="][href*="marshaCode="]')) {
      const params = new URL(link.href).searchParams;
      const card = link.closest('[data-testid="RateCardV2"]');
      const title = card?.querySelector('.room-name') || link;
      tag(card, title, roomBadge(params.get('marshaCode'), params.get('roomPoolCode'), title.textContent,
        groupCodeFrom(params.get('productId') || '')));
    }
  }

  // A hotel's own "Rooms" page.
  function tagHotelRooms() {
    const hotel = location.pathname.match(/\/hotels\/(?:travel\/)?([a-z0-9]{5})-/i)?.[1];
    if (!hotel) return;
    for (const card of document.querySelectorAll('.marriott-room-card-container')) {
      const room = card.querySelector('[data-room-type-code]')?.dataset.roomTypeCode;
      const title = card.querySelector('.marriott-room-card-title');
      if (room && title) tag(card, title, roomBadge(hotel, room, title.parentElement.querySelector('.marriott-room-card-detail')?.textContent || ''));
    }
  }

  // Any other mention, such as the accessible room choices at checkout.
  function tagText() {
    for (const el of document.querySelectorAll(`[${TEXT}]`)) {
      if (el.closest(`[${BADGE}]`) || ![...el.childNodes].some((n) => n.nodeType === 3 && mentionsRollIn(n.data))) {
        el.removeAttribute(TEXT);
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (el && mentionsRollIn(walker.currentNode.data) && !el.closest(`${SKIP}, [${BADGE}]`)) setAttr(el, TEXT, '');
    }
  }

  function scan() {
    tagSearchResults();
    tagMapPins();
    tagRates();
    tagHotelRooms();
    tagText();
  }

  // The site loads and swaps content without page loads, so rescan after changes and
  // scrolling, at most every 100 ms. Attribute changes are not observed, so our own
  // tags never trigger a rescan.
  let timer = null;
  function scheduleScan() {
    if (timer === null) timer = setTimeout(() => { timer = null; scan(); }, 100);
  }
  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true, characterData: true });
  addEventListener('scroll', scheduleScan, { passive: true, capture: true });

  localStorage.removeItem('rollin-shower-cache-v4');  // left by older versions
  scan();
})();
