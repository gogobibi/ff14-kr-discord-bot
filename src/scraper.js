import { fetch } from 'undici';
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_URL, EVENT_LIST_URL, ENDED_EVENT_LIST_URL, OPEN_END_DATE } from './constants.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchHtml(url) {
  const attempt = async () => {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,*/*' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.text();
  };
  try {
    return await attempt();
  } catch (err) {
    await sleep(1000);
    return await attempt();
  }
}

export function toIsoDate(str) {
  if (typeof str !== 'string') return null;
  const m = str.trim().match(/(?:^|\D)(\d{4}|\d{2})[-./]\s*(\d{2})[-./]\s*(\d{2})/);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  const monthN = Number(mm);
  const dayN = Number(dd);
  if (monthN < 1 || monthN > 12 || dayN < 1 || dayN > 31) return null;
  return `${yy.length === 2 ? `20${yy}` : yy}-${mm}-${dd}`;
}

function absUrl(href, baseUrl) {
  if (!href) return null;
  try {
    const u = new URL(href, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

export function parseCard($, el, baseUrl) {
  try {
    const $a = $(el).children('a').first();
    const absHref = absUrl($a.attr('href'), baseUrl);
    if (!absHref) return null;
    const idMatch = new URL(absHref).pathname.match(/\/news\/event\/view\/(\d+)(?:\/|$)/);
    const id = idMatch ? idMatch[1] : absHref;
    const title = $a.find('strong.title').first().text().trim();
    if (!title) return null;

    const terms = $a.find('.period .term');
    const selected = terms.filter((_, term) => $(term).find('.lbl').first().text().trim() === '이벤트 기간').first();
    const $em = (selected.length ? selected : terms.first()).find('em').first();
    // Split the HTML so each side retains its own time element.
    const parts = ($em.html() || '').split('~');
    const parseDate = (part) => {
      const fragment = cheerio.load(part || '', null, false);
      return toIsoDate(fragment('time').first().attr('datetime')) || toIsoDate(fragment.text());
    };
    const start_date = parseDate(parts[0]);
    if (!start_date) return null;
    const end_date = parts.length === 1 ? start_date : (parseDate(parts[1]) || OPEN_END_DATE);
    const description = $a.find('p.desc').first().text().trim() || '';
    const image_url = absUrl($a.find('.thumb img').first().attr('src'), baseUrl);
    const url = idMatch ? `${BASE_URL}/news/event/view/${id}` : absHref;
    return { id, title, description, start_date, end_date, url, image_url };
  } catch (err) {
    console.warn('[scraper] parseCard error:', err?.message || err);
    return null;
  }
}

export function parsePage(html, baseUrl) {
  const $ = cheerio.load(html);
  const cards = $('ul.list_event > li');
  const results = [];
  cards.each((_, el) => {
    try {
      const obj = parseCard($, el, baseUrl);
      if (obj) results.push(obj);
    } catch (err) {
      console.warn('[scraper] card parse fail:', err?.message || err);
    }
  });
  return results;
}

export async function scrapeEvents({ includeEnded = false } = {}) {
  const all = [];
  const seen = new Set();
  const baseUrls = includeEnded
    ? [EVENT_LIST_URL, ENDED_EVENT_LIST_URL]
    : [EVENT_LIST_URL];
  for (const baseUrl of baseUrls) {
    for (let page = 1; page <= (baseUrl === EVENT_LIST_URL ? 10 : 3); page++) {
      const url = `${baseUrl}&page=${page}`;
      try {
        const html = await fetchHtml(url);
        const events = parsePage(html, BASE_URL);
        const cardCount = cheerio.load(html)('ul.list_event > li').length;
        for (const ev of events) {
          if (!seen.has(ev.id)) {
            seen.add(ev.id);
            all.push(ev);
          }
        }
        if (cardCount < 10) break;
      } catch (err) {
        console.warn(`[scraper] ${baseUrl} page ${page} failed:`, err?.message || err);
        break;
      }
    }
  }
  return all;
}

// ---------- ESM 단독 실행 블록 / self-test ----------

if (import.meta.url === `file://${process.argv[1]}`) {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const fixturePath = resolve(__dirname, '..', 'tests', 'fixtures', 'event-page.html');

  const results = [];
  const record = (name, pass, detail = '') => {
    results.push({ name, pass, detail });
    const tag = pass ? 'PASS' : 'FAIL';
    console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // S-T1: toIsoDate
  {
    const a = toIsoDate('26-04-13');
    const b = toIsoDate('');
    const c = toIsoDate('abc');
    const d = toIsoDate('  26-04-27 ');
    const ok =
      a === '2026-04-13' && b === null && c === null && d === '2026-04-27';
    record('S-T1 toIsoDate', ok, `a=${a} b=${b} c=${c} d=${d}`);
  }

  // Ensure fixture exists (download if missing)
  if (!existsSync(fixturePath)) {
    try {
      await mkdir(dirname(fixturePath), { recursive: true });
      const html = await fetchHtml(`${EVENT_LIST_URL}&page=1`);
      await writeFile(fixturePath, html, 'utf8');
      console.log(`[info] fixture downloaded → ${fixturePath}`);
    } catch (err) {
      console.warn('[info] fixture download failed:', err?.message || err);
    }
  }

  let fixtureHtml = null;
  try {
    fixtureHtml = await readFile(fixturePath, 'utf8');
  } catch {
    console.warn('[info] fixture not available; skipping S-T2~4,7');
  }

  // S-T2: parseCard (first card, with image)
  if (fixtureHtml) {
    const $ = cheerio.load(fixtureHtml);
    const firstLi = $('ul.list_event > li').first();
    const card = parseCard($, firstLi[0], BASE_URL);
    const ok =
      card &&
      typeof card.id === 'string' && card.id.length > 0 &&
      typeof card.title === 'string' && card.title.length > 0 &&
      typeof card.description === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(card.start_date) &&
      /^\d{4}-\d{2}-\d{2}$/.test(card.end_date) &&
      card.url.startsWith('http') &&
      (card.image_url === null || card.image_url.startsWith('http'));
    record('S-T2 parseCard (first card)', !!ok, card ? JSON.stringify(card) : 'null');
  }

  // S-T3: missing image
  if (fixtureHtml) {
    const $ = cheerio.load(fixtureHtml);
    const first = $('ul.list_event > li').first();
    first.find('.thumb img').remove();
    const card = parseCard($, first[0], BASE_URL);
    record('S-T3 missing image', !!card && card.image_url === null);
  }

  // S-T4: parsePage
  if (fixtureHtml) {
    const events = parsePage(fixtureHtml, BASE_URL);
    const allShape = events.every(
      (e) =>
        e && e.id && e.title && e.url && e.start_date && e.end_date &&
        (e.image_url === null || typeof e.image_url === 'string') &&
        typeof e.description === 'string'
    );
    record('S-T4 parsePage', events.length >= 3 && allShape, `count=${events.length}`);
  }

  // S-T5: fetchHtml retry on unreachable URL (measure elapsed)
  {
    const t0 = Date.now();
    let threw = false;
    try {
      await fetchHtml('http://127.0.0.1:1/nope');
    } catch {
      threw = true;
    }
    const elapsed = Date.now() - t0;
    record('S-T5 fetchHtml retry', threw && elapsed >= 1000, `threw=${threw} elapsed=${elapsed}ms`);
  }

  // S-T7: new card structure and date exceptions
  {
    const card = (href, period, image = '//static.ff14.co.kr/a.png') => `<li><a href="${href}"><div class="thumb"><img src="${image}"></div><strong class="title">Synthetic</strong><p class="desc">syn</p><div class="period">${period}</div></a></li>`;
    const term = (label, dates) => `<span class="term"><span class="lbl">${label}</span><em>${dates}</em></span>`;
    const start = '<time datetime="2026-12-04 17:30">wrong</time>';
    const html = `<ul class="list_event">${card('/news/event/view/999?page=1', term('보상 수령 기간', '26-01-01 ~ 30-01-01') + term('이벤트 기간', `${start} ~ 27. 04. 04 16:00`))}${card('/news/event/view/998', term('이벤트 기간', `${start} ~ V8.0 업데이트 점검 전까지`))}${card('/other?x=1', term('other', '26-04-01'))}</ul>`;
    const events = parsePage(html, BASE_URL);
    const ok = events.length === 3 && events[0].start_date === '2026-12-04' && events[0].end_date === '2027-04-04' && events[0].url === `${BASE_URL}/news/event/view/999` && events[0].image_url === 'https://static.ff14.co.kr/a.png' && events[1].end_date === OPEN_END_DATE && events[2].start_date === events[2].end_date && events[2].id === `${BASE_URL}/other?x=1`;
    record('S-T7 date exceptions and URLs', ok, JSON.stringify(events));
  }

  // S-T8: reject non-http(s) URLs
  {
    const html = `<ul class="list_event"><li><a href="javascript:alert(1)"><strong class="title">bad</strong><div class="period"><span class="term"><em>26-04-01</em></span></div></a></li><li><a href="/news/event/view/777"><div class="thumb"><img src="javascript:alert(1)"></div><strong class="title">legit</strong><div class="period"><span class="term"><em>26-04-01</em></span></div></a></li></ul>`;
    const events = parsePage(html, BASE_URL);
    record('S-T8 non-http(s) URL rejected', events.length === 1 && events[0].image_url === null);
  }

  // S-T6: real-network end-to-end (best-effort)
  console.log('\n[info] S-T6 fetching live FF14 pages…');
  try {
    const events = await scrapeEvents();
    const withImg = events.filter((e) => e.image_url).length;
    console.log(`\n총 ${events.length}건, image_url 있음 ${withImg}건`);
    if (events.length > 0) {
      console.table(
        events.slice(0, 3).map((e) => ({
          id: e.id,
          title: e.title.slice(0, 30),
          start: e.start_date,
          end: e.end_date,
          hasImg: !!e.image_url,
        }))
      );
    }
    record('S-T6 scrapeEvents (live)', events.length > 0, `count=${events.length}`);
  } catch (err) {
    record('S-T6 scrapeEvents (live)', false, err?.message || String(err));
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`);
  if (failed.length) {
    console.log('FAILED:', failed.map((f) => f.name).join(', '));
    process.exit(1);
  }
}
