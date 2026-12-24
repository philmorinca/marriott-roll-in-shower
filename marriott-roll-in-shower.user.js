// ==UserScript==
// @name         Marriott roll-in shower tagger
// @namespace    marriott-roll-in-shower
// @version      2.6.1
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

  const CACHE_KEY = 'rollin-shower-cache-v4';
  const CACHE_MS = 24 * 60 * 60 * 1000;
  const MAX_PARALLEL = 5;

  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { /* start empty */ }
  for (const code of Object.keys(cache)) {
    if (!(Date.now() - cache[code].time < CACHE_MS)) delete cache[code];
  }

  const hotels = {};            // answers received on this page, complete or not
  const requested = new Set();  // hotels queued or being looked up
  const queue = [];
  const distance = {};          // how far each hotel's card is from the screen, in pixels
  let active = 0;
  const refused = new Set();    // kinds of request Marriott refused: stop sending those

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
    if (refused.has(kind)) throw new Error(`${kind}: refused earlier`);
    const response = await fetch(url);
    if (response.status === 403 || response.status === 429) refused.add(kind);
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

  // rooms:  level per room code, or null if the lookup failed
  // listed: whether the overview page lists roll-in showers; null if that failed or wasn't needed.
  // The room service leaves out some hotels' accessible rooms, so its "no" is never trusted alone.
  async function fetchHotel(code) {
    const note = (error) => { console.info(`[roll-in shower] ${code}: ${error.message}`); return null; };
    const rooms = await fetchRooms(code).catch(note);
    const listed = anyRollIn(rooms) ? null : await fetchListed(code).catch(note);
    return { time: Date.now(), rooms, listed };
  }

  function pump() {
    while (active < MAX_PARALLEL && queue.length) {
      // Closest to the screen first, so fast scrolling is not stuck behind hotels already passed.
      const code = queue.reduce((a, b) => ((distance[b] ?? 0) < (distance[a] ?? 0) ? b : a));
      queue.splice(queue.indexOf(code), 1);
      active++;
      fetchHotel(code).then((hotel) => {
        hotels[code] = hotel;
        // Remember complete answers only, so failures are retried on the next page.
        if (anyRollIn(hotel.rooms) || (hotel.rooms && hotel.listed !== null)) {
          cache[code] = hotel;
          try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* storage full or off */ }
        }
      }).finally(() => { active--; scan(); pump(); });
    }
  }

  const known = (code) => hotels[code.toUpperCase()] || cache[code.toUpperCase()];

  // Returns what is known about the hotel, or undefined while waiting for it.
  function lookup(code) {
    const hotel = known(code);
    code = code.toUpperCase();
    if (!hotel && !requested.has(code)) { requested.add(code); queue.push(code); pump(); }
    return hotel;
  }

  function hotelBadge(code) {
    const hotel = lookup(code);
    if (!hotel) return null;
    if (anyRollIn(hotel.rooms)) return 'hotel';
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
      if (title) tag(card, title, hotelBadge(card.dataset.marsha));
    }
  }

  // Search results on the map: pin number N is the Nth hotel of the list, which stays in the page.
  function tagMapPins() {
    const pins = document.querySelectorAll('.m-map-pin');
    if (!pins.length) return;
    const cards = document.querySelectorAll('.property-card[data-map="true"][data-marsha]');
    for (const pin of pins) {
      const number = pin.className.match(/\bpin-(\d+)\b/)?.[1];
      const code = number && cards[number]?.dataset.marsha;
      setAttr(pin, PIN, code ? hotelBadge(code) : null);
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

  scan();
})();
