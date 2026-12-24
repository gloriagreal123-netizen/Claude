(() => {
  const Q = window.QUEST, C = window.CITY, N = Q.stops.length;
  const $ = (s, r = document) => r.querySelector(s);
  const app = $('#app'), view = $('#view'), body = $('#body'), map = $('#map');
  const lens = $('#lens'), photo = $('#photo'), ring = $('#ring'), org = $('#org');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const clamp = (v, a, b) => (a > b ? (a + b) / 2 : Math.min(b, Math.max(a, v)));
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------- сохранение: можно закрыть страницу и вернуться ---------- */
  const KEY = 'kirov-quest-1';
  const fresh = { stage: 'start', i: 0, hint: false, wide: 0 };
  let S = { ...fresh, name: '', letter: Q.letter, gifts: Q.stops.map(() => '') };
  try { S = { ...S, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch {}
  S.i = clamp(Number(S.i) || 0, 0, N - 1);
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} };

  /* ---------- карта ---------- */
  const X = lon => (lon - 49.67) * 57994, Y = lat => (58.602 - lat) * 111320; // метры
  const d = (pts, close) => 'M' + pts.map(p => `${X(p[0]).toFixed(0)} ${Y(p[1]).toFixed(0)}`).join('L') + (close ? 'Z' : '');
  const at = s => [X(s.lon), Y(s.lat)];

  // Подписи улиц идут слева направо или снизу вверх, чтобы не читать вниз головой.
  const readable = l => (l[0][0] <= l[l.length - 1][0] && Math.abs(X(l[0][0]) - X(l[l.length - 1][0])) > 200) ? l
    : (l[0][1] < l[l.length - 1][1] ? l : [...l].reverse());

  let streets = [];
  function drawMap() {
    streets = C.streets.map((s, i) => ({ ...s, id: 's' + i, line: readable(s.line) }));
    map.innerHTML = `
      <defs>
        <pattern id="trees" width="58" height="58" patternUnits="userSpaceOnUse" patternTransform="rotate(18)">
          <circle cx="15" cy="15" r="9" fill="#a9d7bb"/><circle cx="44" cy="44" r="9" fill="#a9d7bb"/></pattern>
        <path id="river" d="${d([...C.river].reverse())}"/>
        ${streets.map(s => `<path id="${s.id}" d="${d(s.line)}"/>`).join('')}
      </defs>
      <g fill="none" stroke="#8ccaeb" stroke-linecap="round" stroke-linejoin="round">
        ${C.streams.map(s => `<path d="${d(s)}" stroke-width="16"/>`).join('')}
        <use href="#river" stroke-width="215"/>
        <use href="#river" stroke="#b5dff4" stroke-width="120"/>
      </g>
      ${C.parks.map(p => `<path d="${d(p.ring, 1)}" fill="#d5ebdd"/><path d="${d(p.ring, 1)}" fill="url(#trees)"/>`).join('')}
      ${C.water.map(w => `<path d="${d(w, 1)}" fill="#8ccaeb"/>`).join('')}
      ${streets.map(s => `<use href="#${s.id}" class="street${s.major ? ' major' : ''}"/>`).join('')}
      <g class="names"></g>
      <circle class="zone" r="330" visibility="hidden"/>
      <path class="trail"/>
      <g class="pins"></g>`;
  }

  let cam = null, camRaf = 0, flying = false, seen = null;
  function setCam(c) {
    cam = c;
    const W = view.clientWidth || 1, H = view.clientHeight || 1;
    const k = Math.max(c.w / W, c.h / H); // метров в пикселе
    map.setAttribute('viewBox', `${c.x - W * k / 2} ${c.y - H * k / 2} ${W * k} ${H * k}`);
    map.style.setProperty('--k', k);
    map.style.setProperty('--f', W > 700 ? 14 : 12);
    seen = { x: c.x - W * k / 2, y: c.y - H * k / 2, k, W, H };
    for (const g of map.querySelectorAll('.pin')) g.setAttribute('transform', `translate(${g.dataset.x} ${g.dataset.y}) scale(${k})`);
  }
  function fly(to, ms = 1900) {
    cancelAnimationFrame(camRaf);
    if (!cam || calm.matches || document.hidden) return land(to);
    flying = true;
    map.classList.add('moving');
    const a = { ...cam }, t0 = performance.now();
    const far = Math.hypot(to.x - a.x, to.y - a.y);
    const step = t => {
      const p = Math.min(1, (t - t0) / ms), e = p < .5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      const lift = Math.sin(Math.PI * e) * far * .35; // приподнимаемся на длинных перелётах
      const mix = (u, v) => u + (v - u) * e;
      setCam({ x: mix(a.x, to.x), y: mix(a.y, to.y), w: mix(a.w, to.w) + lift, h: mix(a.h, to.h) + lift });
      if (p < 1) camRaf = requestAnimationFrame(step); else land(to);
    };
    camRaf = requestAnimationFrame(step);
  }
  function land(c) {
    cancelAnimationFrame(camRaf);
    flying = false;
    setCam(c);
    placeNames();
    map.classList.remove('moving');
  }

  /* Подписи ставятся, когда камера остановилась: каждая ищет место, где влезает целиком и никому не мешает. */
  const ruler = document.createElement('canvas').getContext('2d');
  const widthOf = (text, font) => { ruler.font = font; return ruler.measureText(text).width; };
  const hit = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const crosses = (box, line) => line.some((p, i) => { // проходит ли ломаная через прямоугольник
    if (!i) return false;
    const q = line[i - 1], n = Math.ceil(Math.hypot(p[0] - q[0], p[1] - q[1]) / 5) || 1;
    if (Math.max(p[0], q[0]) < box[0] || Math.min(p[0], q[0]) > box[2] || Math.max(p[1], q[1]) < box[1] || Math.min(p[1], q[1]) > box[3]) return false;
    for (let j = 0; j <= n; j++) {
      const x = q[0] + (p[0] - q[0]) * j / n, y = q[1] + (p[1] - q[1]) * j / n;
      if (x > box[0] && x < box[2] && y > box[1] && y < box[3]) return true;
    }
    return false;
  });
  function placeNames() {
    const { x: vx, y: vy, k, W, H } = seen, f = W > 700 ? 14 : 12;
    const px = p => [(p[0] - vx) / k, (p[1] - vy) / k], geo = p => px([X(p[0]), Y(p[1])]);
    const inside = b => b[0] > 5 && b[1] > 5 && b[2] < W - 5 && b[3] < H - 20;
    const trail = [...map.querySelectorAll('.pin')].map(g => px([+g.dataset.x, +g.dataset.y]));
    const osm = $('#osm'), taken = [[osm.offsetLeft - 4, 0, W, osm.offsetTop + osm.offsetHeight + 4]];
    const pinBoxes = trail.map(([x, y]) => [x - 20, y - 20, x + 20, y + 20]);
    let out = '';

    map.querySelectorAll('.pin').forEach((g, i) => {
      const t = $('text', g);
      if (!t) return;
      const fs = W > 700 ? 19 : S.stage === 'final' ? 15 : 17, w = widthOf(t.textContent, `400 ${fs}px Yeseva`), [x, y] = trail[i], h = fs * .62;
      const best = [
        ['start', 25, h * .55, [x + 23, y - h, x + 27 + w, y + h]],
        ['end', -25, h * .55, [x - 27 - w, y - h, x - 23, y + h]],
        ['middle', 0, -27, [x - w / 2 - 2, y - 27 - fs, x + w / 2 + 2, y - 21]],
        ['middle', 0, 27 + fs * .7, [x - w / 2 - 2, y + 21, x + w / 2 + 2, y + 27 + fs]],
      ].map((o, n) => [n + (inside(o[3]) ? 0 : 99) + 40 * [...taken, ...pinBoxes].filter(b => hit(o[3], b)).length + (crosses(o[3], trail) ? 12 : 0), o])
        .sort((a, b) => a[0] - b[0])[0][1];
      t.setAttribute('text-anchor', best[0]); t.setAttribute('x', best[1]); t.setAttribute('y', best[2]);
      t.style.fontSize = fs + 'px';
      taken.push(best[3]);
    });
    taken.push(...pinBoxes);

    const flat = (text, at, cls, font) => {
      const w = widthOf(text, font), [x, y] = geo(at), b = [x - w / 2 - 3, y - 13, x + w / 2 + 3, y + 6];
      if (!inside(b) || taken.some(t => hit(b, t)) || crosses(b, trail)) return;
      taken.push(b);
      out += `<text class="${cls}" x="${X(at[0])}" y="${Y(at[1])}" text-anchor="middle">${esc(text)}</text>`;
    };
    C.labels.forEach(l => flat(l.text, l.at, 'place', '400 17px Yeseva'));
    if (k < 3.4) C.parks.forEach(p => p.name && flat(p.name, p.at, 'park-name', `400 ${f}px Golos`));

    const lines = streets.map(s => s.line.map(geo));
    const along = (id, text, line, font, cls, fs, self) => {
      const w = widthOf(text, font), sum = [0];
      for (let i = 1; i < line.length; i++) sum.push(sum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
      const len = sum[sum.length - 1];
      const point = d => {
        let i = 1;
        while (i < line.length - 1 && sum[i] < d) i++;
        const e = (d - sum[i - 1]) / (sum[i] - sum[i - 1] || 1), a = line[i - 1], b = line[i];
        return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e];
      };
      let best = null;
      for (let m = w / 2 + 4; m < len - w / 2 - 4; m += 9) {
        const ps = [-.5, -.25, 0, .25, .5].map(e => point(m + e * w)), xs = ps.map(p => p[0]), ys = ps.map(p => p[1]), r = fs * .7;
        const b = [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r];
        if (!inside(b) || taken.some(t => hit(b, t))) continue;
        const bend = w - Math.hypot(ps[4][0] - ps[0][0], ps[4][1] - ps[0][1]);
        const cost = lines.filter((l, i) => i !== self && crosses(b, l)).length * 6 + bend
          + Math.hypot(ps[2][0] - W / 2, ps[2][1] - H / 2) / 60;
        if (!crosses(b, trail) && (!best || cost < best[0])) best = [cost, m, b];
      }
      if (!best) return;
      taken.push(best[2]);
      out += `<text class="${cls}" dy=".35em"><textPath href="#${id}" startOffset="${(best[1] * k).toFixed(0)}" text-anchor="middle">${esc(text)}</textPath></text>`;
    };
    along('river', 'Вятка', [...C.river].reverse().map(geo), '400 21px Yeseva', 'water-name', 21, -1);
    streets.forEach((s, i) => { if (s.name && (s.major || k < 3.4)) along(s.id, s.name, lines[i], `400 ${f}px Golos`, '', f, i); });
    $('.names', map).innerHTML = out;
  }

  const frame = (pts, pad, bottom = 0) => {
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad + bottom;
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
  };
  const whole = frame(Q.stops.map(at), 260, 120);
  const zoneOf = i => { const [x, y] = at(Q.stops[i]); return [x + (i % 2 ? 130 : -110), y + (i % 3 ? -90 : 100)]; };

  const pinArt = (s, label, now) => `
    ${now ? `<circle r="20" fill="none" stroke="${s.paint}" stroke-width="3"><animate attributeName="r" from="17" to="38" dur="1.8s" repeatCount="indefinite"/><animate attributeName="opacity" from=".8" to="0" dur="1.8s" repeatCount="indefinite"/></circle>` : ''}
    <circle r="17" fill="${s.paint}"/><circle r="12" fill="#fff"/><circle r="7.5" fill="${s.second}"/><circle r="3" fill="#1b1a33"/>
${label ? `<text>${esc(s.name)}</text>` : ''}`;

  function markMap() {
    const done = S.stage === 'final' ? N : S.i + (S.stage === 'found' ? 1 : 0);
    const shown = Math.max(done, ['go', 'hunt', 'found'].includes(S.stage) ? S.i + 1 : 0);
    $('.pins', map).innerHTML = Q.stops.slice(0, shown).map((s, i) => {
      const [x, y] = at(s), now = i === S.i && S.stage === 'go';
      return `<g class="pin" data-x="${x}" data-y="${y}">${pinArt(s, now || S.stage === 'final', now)}</g>`;
    }).join('');
    $('.trail', map).setAttribute('d', shown > 1 ? 'M' + Q.stops.slice(0, shown).map(s => at(s).join(' ')).join('L') : '');
    const z = $('.zone', map), zone = zoneOf(S.i);
    z.setAttribute('cx', zone[0]); z.setAttribute('cy', zone[1]);
    z.setAttribute('visibility', S.stage === 'riddle' && S.hint ? 'visible' : 'hidden');
  }
  function goalCam() {
    if (S.stage === 'riddle' && S.hint) return frame([zoneOf(S.i)], 620);
    if (S.stage === 'go') return frame([at(Q.stops[S.i])], 430);
    return whole;
  }

  /* ---------- фото: кусочек в кружке, потом камера отъезжает ---------- */
  let L = null, lensRaf = 0, lensBusy = false;
  const showing = () => S.stage === 'hunt' || S.stage === 'found';

  // Куда должна прийти камера: k — экранных пикселей в пикселе фото, (cx, cy) — центр кадра, r — радиус окошка.
  function lensGoal() {
    const s = Q.stops[S.i], [w, h] = s.size, f = s.frag;
    const W = view.clientWidth, H = view.clientHeight - (innerWidth < 860 ? 12 : 0);
    if (S.stage === 'hunt') {
      const r = Math.min(W, H) * .4, side = Math.min(f.s * [1, 1.8, 3][S.wide], w, h);
      return { W, H, r, k: 2 * r / side, cx: clamp(f.x, side / 2, w - side / 2), cy: clamp(f.y, side / 2, h - side / 2) };
    }
    const k = Math.max(W / w, (H + 12) / h), R = Math.max(30, f.s * k * .56);
    const m = (R + 14) / k, hw = W / k / 2, hh = H / k / 2; // обводка вся в кадре, а кадр весь в фото
    return {
      W, H, k, R, r: Math.hypot(W, H) / 2 + 20,
      cx: clamp(clamp(s.show[0], f.x + m - hw, f.x - m + hw), hw, w - hw),
      cy: clamp(clamp(s.show[1], f.y + m - hh, f.y - m + hh), hh, h - hh),
    };
  }
  function drawLens(v) {
    L = v;
    photo.style.transform = `translate(${v.W / 2 - v.cx * v.k}px,${v.H / 2 - v.cy * v.k}px) scale(${v.k})`;
    lens.style.clipPath = `circle(${v.r}px at ${v.W / 2}px ${v.H / 2}px)`;
  }
  function moveLens(ms, goal, done) {
    cancelAnimationFrame(lensRaf);
    const a = { ...L }, t0 = performance.now(), size = [photo.width, photo.height];
    lensBusy = true;
    const step = t => {
      const g = goal(), p = clamp((t - t0) / ms, 0, 1), e = p < .5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      const k = a.k * (g.k / a.k) ** e, r = a.r + (g.r - a.r) * e;
      const hw = Math.min(r, g.W / 2) / k, hh = Math.min(r, g.H / 2 + 12) / k; // край фото не должен показаться в окошке
      const mix = (u, v) => u + (v - u) * e;
      if (!g.r) drawLens({ ...g, r }); // закрываемся: фото стоит на месте
      else drawLens(p < 1 ? { ...g, k, r, cx: clamp(mix(a.cx, g.cx), hw, size[0] - hw), cy: clamp(mix(a.cy, g.cy), hh, size[1] - hh) } : g);
      if (p < 1) lensRaf = requestAnimationFrame(step); else { lensBusy = false; done?.(); }
    };
    lensRaf = requestAnimationFrame(step);
  }
  function drawRing(g, still) {
    const s = Q.stops[S.i], f = s.frag, { W, H, r } = g;
    if (S.stage === 'hunt') {
      const n = 26, dots = [...Array(n)].map((_, j) => {
        const a = j / n * Math.PI * 2, big = j % 2;
        return `<circle cx="${W / 2 + Math.cos(a) * r * 1.13}" cy="${H / 2 + Math.sin(a) * r * 1.13}" r="${r * (big ? .042 : .024)}" fill="${big ? s.second : '#fff'}"/>`;
      }).join('');
      ring.innerHTML = `<circle cx="${W / 2}" cy="${H / 2}" r="${r}" fill="none" stroke="#fff" stroke-width="${r * .045}"/>${dots}`;
      return;
    }
    const x = W / 2 + (f.x - g.cx) * g.k, y = H / 2 + (f.y - g.cy) * g.k, len = 2 * Math.PI * g.R;
    const c = (color, width) => `<circle cx="${x}" cy="${y}" r="${g.R}" stroke="${color}" stroke-width="${width}" stroke-dasharray="${len}" stroke-dashoffset="${still ? 0 : len}"/>`;
    ring.innerHTML = `<g fill="none" stroke-linecap="round">${c('#fff', 9)}${c(s.paint, 4.5)}</g>`;
    if (!still) for (const el of ring.querySelectorAll('circle')) {
      el.getBoundingClientRect();
      el.style.transition = 'stroke-dashoffset .8s 1.45s var(--ease)';
      el.style.strokeDashoffset = 0;
    }
  }
  function setLens(still) {
    if (!showing()) {
      ring.innerHTML = '';
      const hide = () => { cancelAnimationFrame(lensRaf); lensBusy = false; L = null; lens.style.visibility = 'hidden'; };
      if (still || !L) hide(); else moveLens(650, () => ({ ...L, r: 0 }), hide); // окошко схлопывается, под ним карта
      return;
    }
    const s = Q.stops[S.i], g = lensGoal(), cut = still || calm.matches;
    if (photo.getAttribute('src') !== s.photo) photo.src = s.photo;
    photo.width = s.size[0]; photo.height = s.size[1];
    lens.style.visibility = 'visible';
    drawRing(g, cut);
    if (cut) { cancelAnimationFrame(lensRaf); lensBusy = false; return drawLens(g); }
    if (!L) drawLens({ ...g, r: 0 });
    moveLens(S.stage === 'hunt' && !S.wide ? 650 : 1500, lensGoal);
  }
  function burst() {
    if (calm.matches) return;
    const s = Q.stops[S.i], cols = [s.paint, s.second, '#fff', '#f7b417', '#d42a22', '#1d4fa8'];
    $('#burst').innerHTML = [...Array(46)].map((_, j) => {
      const a = Math.random() * 6.28, R = 90 + Math.random() * view.clientWidth * .5, z = 7 + Math.random() * 17;
      return `<i style="left:calc(50% - ${z / 2}px);top:calc(50% - ${z / 2}px);width:${z}px;height:${z}px;background:${cols[j % cols.length]};--x:${Math.cos(a) * R}px;--y:${Math.sin(a) * R}px;--t:${1.1 + Math.random() * .9}s"></i>`;
    }).join('');
    setTimeout(() => { $('#burst').innerHTML = ''; }, 2200);
  }
  const thumb = (s, px) => { // кусочек фото фоном, px — сторона кружка
    const k = px / s.frag.s;
    return `background-image:url('${s.photo}');background-size:${s.size[0] * k}px;background-position:${px / 2 - s.frag.x * k}px ${px / 2 - s.frag.y * k}px`;
  };

  /* ---------- призы: рисуем сами, обёртка в горошек, как дымковская юбка ---------- */
  const ownPrize = i => (S.gifts[i] || '').trim();
  const prizeName = i => ownPrize(i) || Q.stops[i].prize?.name || '';
  function prizeArt(i) {
    const p = Q.stops[i].prize || {}, [a, b] = p.wrap || ['#d42a22', '#f7b417'], own = ownPrize(i), name = prizeName(i);
    const dot = (x, y, r = 6) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff"/><circle cx="${x}" cy="${y}" r="${r * .55}" fill="${b}"/>`;
    if (!own && p.art === 'bar') {
      const w = Math.max(104, name.length * 16 + 42), teeth = x => [0, 1, 2, 3, 4].map(n => `L${x + (x ? 7 : -7)} ${12 + n * 12}L${x} ${18 + n * 12}`).join('');
      return `<svg class="prize bar" viewBox="-12 0 ${w + 24} 72" width="${w + 24}" height="72" aria-hidden="true">
        <path d="M0 6${teeth(0)}V66H${w}V6Z" fill="${b}"/><path d="M${w} 6${teeth(w)}V66" fill="${b}"/>
        <rect x="11" y="4" width="${w - 22}" height="64" rx="9" fill="${a}"/>
        ${Array.from({ length: Math.floor((w - 30) / 17) }, (_, n, m = Math.floor((w - 30) / 17)) => { const x = w / 2 + (n - (m - 1) / 2) * 17; return dot(x, 15, 4.6) + dot(x, 57, 4.6); }).join('')}
        <text x="${w / 2}" y="44.5" text-anchor="middle" fill="#fff">${esc(name)}</text></svg>`;
    }
    if (!own && p.art === 'lolly') return `<svg class="prize lolly" viewBox="0 0 84 116" width="84" height="116" aria-hidden="true">
      <path d="M42 70V110" stroke="#fff" stroke-width="13" stroke-linecap="round"/><path d="M42 70V110" stroke="#8fd0f0" stroke-width="7" stroke-linecap="round"/>
      <circle cx="42" cy="42" r="40" fill="#fff"/><circle cx="42" cy="42" r="34" fill="${a}"/>
      <path d="M42 42c0-9 13-9 13 1 0 14-24 15-25-2-1-20 32-23 36 0" fill="none" stroke="${b}" stroke-width="6.5" stroke-linecap="round"/>
      <path d="M30 78l12-8 12 8-4 9H34Z" fill="${b}" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>`;
    return `<svg class="prize box" viewBox="0 0 92 92" width="92" height="92" aria-hidden="true">
      <rect x="8" y="32" width="76" height="56" rx="6" fill="${a}" stroke="#fff" stroke-width="4"/><path d="M46 32v56M8 58h76" stroke="${b}" stroke-width="11"/>
      <path d="M46 32C16 28 12 2 32 4c12 2 14 18 14 28Zm0 0c30-4 34-30 14-28-12 2-14 18-14 28Z" fill="${b}" stroke="#fff" stroke-width="3"/></svg>`;
  }

  /* ---------- экраны ---------- */
  const steps = () => `<ol class="steps" aria-label="Место ${S.i + 1} из ${N}">${Q.stops.map((s, i) =>
    `<li style="--c:${s.paint}" class="${i < S.i || i === S.i && S.stage === 'found' ? 'done' : i === S.i ? 'now' : ''}"></li>`).join('')}</ol>`;
  const btn = (act, text, cls = '') => `<button type="button" class="btn ${cls}" data-act="${act}"><span>${text}</span></button>`;
  const route = s => `https://yandex.ru/maps/?rtext=~${s.lat},${s.lon}&rtt=${s.go}`;

  const screens = {
    start: () => `
      <h1 tabindex="-1">${S.name ? esc(S.name) + ', это тебе' : esc(Q.title)}</h1>
      <p>${esc(Q.intro)}</p>
      <div class="row">${btn('begin', 'Начать')}</div>`,
    riddle: s => `${steps()}
      <h1 class="riddle" tabindex="-1">${esc(s.riddle)}</h1>
      ${S.hint ? `<p class="hint">${esc(s.hint)}</p>` : ''}
      <div class="row">${S.hint ? '' : btn('hint', 'Подсказка', 'ghost')}${btn('go', 'Знаю, поехали')}</div>`,
    go: s => `${steps()}
      <h1 tabindex="-1">${esc(s.name)}</h1>
      <p class="where">${esc(s.where)}</p>
      <div class="row"><a class="btn ghost" href="${route(s)}" target="_blank" rel="noopener"><span>Маршрут</span></a>${btn('arrive', 'Мы на месте')}</div>`,
    hunt: () => `${steps()}
      <h1 tabindex="-1">Найди этот кусочек</h1>
      <p>Он где-то рядом. Увидишь — покажи на него.</p>
      <div class="row">${S.wide < 2 ? btn('wider', 'Показать шире', 'ghost') : ''}${btn('hold', 'Нашла!', 'hold')}</div>
      <p class="note">«Нашла!» держит пару секунд тот, у кого призы</p>`,
    found: s => `${steps()}${prizeArt(S.i)}
      <h1 tabindex="-1">${prizeName(S.i) ? `Твой приз: ${esc(prizeName(S.i))}` : 'Есть! Приз твой'}</h1>
      <p>${esc(s.story)}${!ownPrize(S.i) && s.prize?.say ? ' ' + esc(s.prize.say) : ''}</p>
      <div class="row">${btn('next', S.i < N - 1 ? 'Следующая загадка' : 'Что дальше?')}</div>`,
    final: () => `
      <h1 tabindex="-1">${S.name ? esc(S.name) + ', ты нашла всё' : 'Ты нашла всё'}</h1>
      <ol class="medals" aria-label="Все пять находок">${Q.stops.map(s => `<li style="--c:${s.paint}" aria-label="${esc(s.name)}"></li>`).join('')}</ol>
      <p class="letter">${esc(S.letter)}</p>`,
  };

  function paintSheet() {
    const s = Q.stops[S.i], solo = S.stage === 'start' || S.stage === 'final';
    const paint = S.stage === 'start' ? '#1d4fa8' : S.stage === 'final' ? '#b81a56' : s.paint, second = solo ? '#f7b417' : s.second;
    app.style.setProperty('--paint', paint);
    app.style.setProperty('--second', second);
    $('meta[name=theme-color]').content = paint;
    const uri = svg => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    const scallop = (cx, cy) => `<circle cx="${cx}" cy="${cy}" r="17" fill="#fff"/><circle cx="${cx}" cy="${cy}" r="10" fill="${paint}"/><circle cx="${cx}" cy="${cy}" r="4.5" fill="${second}"/>`;
    app.style.setProperty('--frill', uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 30" width="36" height="30"><path d="M0 15h36v15H0z" fill="#fff"/>${scallop(18, 17)}</svg>`));
    app.style.setProperty('--frill-v', uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 36" width="30" height="36"><path d="M15 0h15v36H15z" fill="#fff"/>${scallop(17, 18)}</svg>`));
  }

  function render(still) {
    app.dataset.stage = S.stage;
    paintSheet();
    body.innerHTML = screens[S.stage](Q.stops[S.i]);
    body.querySelectorAll('.medals li').forEach((li, i) => { li.style.cssText += ';' + thumb(Q.stops[i], li.clientWidth); });
    markMap();
    setLens(still);
    if (still) land(goalCam()); else fly(goalCam());
    if (!still) { $('h1', body)?.focus({ preventScroll: true }); scrollTo(0, 0); }
    save();
  }

  const go = patch => { Object.assign(S, patch); render(); };
  const actions = {
    begin: () => go({ stage: 'riddle', i: 0, hint: false, wide: 0 }),
    hint: () => go({ hint: true }),
    go: () => go({ stage: 'go' }),
    arrive: () => go({ stage: 'hunt', wide: 0 }),
    wider: () => go({ wide: S.wide + 1 }),
    found: () => { go({ stage: 'found' }); burst(); navigator.vibrate?.([60, 50, 140]); },
    next: () => go(S.i < N - 1 ? { stage: 'riddle', i: S.i + 1, hint: false, wide: 0 } : { stage: 'final' }),
  };
  body.addEventListener('click', e => { const a = e.target.closest('[data-act]')?.dataset.act; if (a !== 'hold') actions[a]?.(); });

  /* ---------- кнопки, которые надо держать ---------- */
  function holdable(root, pick, ms, done) {
    let t = 0, el = null;
    const stop = () => { clearTimeout(t); el?.classList.remove('on'); el = null; };
    const start = target => {
      stop();
      el = target; el.classList.add('on');
      t = setTimeout(() => { stop(); done(); }, ms);
    };
    root.addEventListener('pointerdown', e => { const b = e.target.closest(pick); if (b) start(b); });
    for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, stop);
    root.addEventListener('pointerleave', stop);
    root.addEventListener('contextmenu', e => { if (e.target.closest(pick)) e.preventDefault(); });
    root.addEventListener('keydown', e => { const b = e.target.closest(pick); if (b && !e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); start(b); } });
    root.addEventListener('keyup', stop);
  }
  holdable(body, '.hold', 1150, () => actions.found());
  holdable(view, '#doll', 1500, () => openOrg());

  /* ---------- режим организатора: удержать барышню на первом экране или #org в адресе ---------- */
  function openOrg() {
    org.innerHTML = `<form method="dialog">
      <header><h2>Для того, кто вручает призы</h2><button class="link">Закрыть</button></header>
      <p>Она этого видеть не должна. Всё сохраняется само, на этом телефоне. Название приза появится на экране, когда она найдёт деталь.</p>
      <p id="offline" hidden>Квест скачан: он откроется и без интернета. Сеть нужна только кнопке «Маршрут».</p>
      <label>Как её зовут<input name="name" value="${esc(S.name)}" autocomplete="off" placeholder="Можно оставить пустым"></label>
      <label>Слова в конце<textarea name="letter">${esc(S.letter)}</textarea></label>
      ${Q.stops.map((s, i) => `<article style="--paint:${s.paint}">
        <div class="pic" style="${thumb(s, 86)}"></div>
        <h3>${i + 1}. ${esc(s.name)}</h3>
        <p>${esc(s.look)}</p>
        <label>Приз<input name="gift${i}" value="${esc(prizeName(i))}" autocomplete="off" placeholder="${esc(s.prize?.name || '')}"></label>
        <button class="link" value="jump${i}">Начать квест отсюда</button>
      </article>`).join('')}
      <button class="link danger" value="reset">Начать заново с первого экрана</button>
    </form>`;
    org.showModal();
    if (saved) $('#offline').hidden = false;
    org.scrollTop = 0;
  }
  org.addEventListener('input', e => {
    const { name, value } = e.target;
    if (name.startsWith('gift')) { const i = +name.slice(4); S.gifts[i] = value.trim() === Q.stops[i].prize?.name ? '' : value; } else S[name] = value;
    save();
  });
  // Enter в поле не должен закрывать окно
  org.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); e.target.blur(); } });
  org.addEventListener('close', () => {
    const v = org.returnValue;
    org.returnValue = '';
    if (location.hash === '#org') history.replaceState(null, '', location.pathname + location.search);
    if (v === 'reset') Object.assign(S, fresh);
    else if (v.startsWith('jump')) Object.assign(S, fresh, { stage: 'riddle', i: +v.slice(4) });
    S.name = S.name.trim();
    render(true);
  });

  /* ---------- старт ---------- */
  let saved = false; // весь квест лежит в телефоне и открывается без сети
  navigator.serviceWorker?.register('sw.js').then(() => navigator.serviceWorker.ready).then(() => {
    saved = true;
    if (org.open) $('#offline').hidden = false;
  }).catch(() => {});
  $('#frill').innerHTML = [...Array(11)].map((_, i) => {
    const t = i / 10, x = 54 + 292 * t, y = 464 + Math.sin(Math.PI * t) * 22;
    return `<circle cx="${x}" cy="${y}" r="16.5" fill="${i % 2 ? '#1d4fa8' : '#f7b417'}" stroke="#fff" stroke-width="4"/><circle cx="${x}" cy="${y}" r="5" fill="${i % 2 ? '#fff' : '#d42a22'}"/>`;
  }).join('');
  drawMap();
  render(true);
  new ResizeObserver(() => { // высота листа меняется от экрана к экрану
    if (flying) setCam(cam); else land(goalCam());
    if (!lensBusy) setLens(true); else if (showing()) drawRing(lensGoal(), false);
  }).observe(view);
  document.fonts?.ready.then(() => { if (!flying) placeNames(); });
  Q.stops.forEach(s => { new Image().src = s.photo; });
  if (location.hash === '#org') openOrg();
  addEventListener('hashchange', () => { if (location.hash === '#org' && !org.open) openOrg(); });
})();
