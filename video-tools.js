/* Media layer, no library. The source File is only ever read, in slices; nothing is uploaded.
   open()   reads the index of an .mp4 or .mov: every frame's exact time, place in the file and size
   Reader   hands out one exact frame by its number (decodes from the full picture before it)
   Encoder choice is proven by a real trial encode at the asked size, because browsers can answer "supported" and then stall
   write()  makes the finished MP4 */
const Media = (() => {
  class Problem extends Error { constructor(code, info) { super(code + (info ? ': ' + info : '')); this.code = code; this.info = info; } }
  const read = async (f, a, b) => new Uint8Array(await f.slice(a, b).arrayBuffer());
  const u32at = (d, p) => d[p] * 2 ** 24 + (d[p + 1] << 16) + (d[p + 2] << 8) + d[p + 3], i32at = (d, p) => u32at(d, p) | 0, u16at = (d, p) => (d[p] << 8) | d[p + 1];
  const tag = (d, p) => String.fromCharCode(d[p], d[p + 1], d[p + 2], d[p + 3]);
  const kids = (d, from = 0) => { const o = []; for (let p = from; p + 8 <= d.length;) { const n = u32at(d, p); if (n < 8) break; o.push([tag(d, p + 4), d.subarray(p + 8, p + n), d.subarray(p, p + n)]); p += n; } return o; };
  const at = (d, ...path) => path.reduce((x, k) => x && kids(x).find(e => e[0] === k)?.[1], d);
  const concat = parts => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); n = 0; for (const p of parts) { o.set(p, n); n += p.length; } return o; };
  const wait = ms => new Promise(r => setTimeout(r, ms));

  /* ---------- reading ---------- */
  const RATES = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [48, 1], [50, 1], [60000, 1001], [60, 1], [120000, 1001], [120, 1], [240000, 1001], [240, 1]];
  function rateOf(fps) { let best = null; for (const r of RATES) { const d = Math.abs(r[0] / r[1] / fps - 1); if (d < 0.02 && (!best || d < best.d)) best = { d, r }; } return best ? best.r : [Math.max(1, Math.round(fps * 1000)), 1000]; }
  const hex = v => v.toString(16).padStart(2, '0');
  function codecString(kind, c) {
    if (kind === 'h264') return 'avc1.' + hex(c[1]) + hex(c[2]) + hex(c[3]);
    const p = c.subarray(1, 13); let v = 0; for (let i = 0; i < 32; i++) if ((p[1 + (i >> 3)] >> (7 - (i & 7))) & 1) v += 2 ** i;
    const k = [...p.subarray(5, 11)]; while (k.length && !k[k.length - 1]) k.pop();
    return 'hvc1.' + ['', 'A', 'B', 'C'][p[0] >> 6] + (p[0] & 31) + '.' + v.toString(16).toUpperCase() + '.' + (p[0] & 32 ? 'H' : 'L') + p[11] + k.map(b => '.' + b.toString(16).toUpperCase()).join('');
  }
  const NAMES = { apcn: 'ProRes', apch: 'ProRes', apcs: 'ProRes', apco: 'ProRes', ap4h: 'ProRes', av01: 'AV1', vp09: 'VP9', mp4v: 'MPEG-4 Part 2', apv1: 'APV' };

  async function open(file) {
    if (!file.size) throw new Problem('empty');
    let moov = null, boxes = 0;
    for (let p = 0; p + 8 <= file.size;) {
      const h = await read(file, p, p + 16); let n = u32at(h, 0); const t = tag(h, 4);
      if (n === 1 && h.length === 16) n = u32at(h, 8) * 2 ** 32 + u32at(h, 12); else if (n === 0) n = file.size - p;
      if (n < 8 || !boxes && !['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'styp', 'moof'].includes(t)) break;
      if (t === 'moof') throw new Problem('fragmented');
      if (t === 'moov') { moov = await read(file, p + 8, p + n); break; }
      boxes++; p += n;
    }
    if (!moov) throw new Problem(boxes ? 'broken' : 'kind');
    if (kids(moov).some(k => k[0] === 'mvex')) throw new Problem('fragmented');
    const mvhd = at(moov, 'mvhd'), mvScale = u32at(mvhd, mvhd[0] ? 20 : 12), tracks = [], odd = [];
    let soundOdd = null;
    for (const [k, trak] of kids(moov)) {
      if (k !== 'trak') continue;
      const mdia = at(trak, 'mdia'), hdlr = mdia && at(mdia, 'hdlr'), kind = hdlr && { vide: 'video', soun: 'audio' }[tag(hdlr, 8)], stbl = kind && at(mdia, 'minf', 'stbl'); if (!stbl) continue;
      const stsd = at(stbl, 'stsd'), entry = stsd && kids(stsd, 8)[0]; if (!entry) continue;
      const [name, e] = entry, tkhd = at(trak, 'tkhd'), mdhd = at(mdia, 'mdhd'), t = { kind, scale: u32at(mdhd, mdhd[0] ? 20 : 12), on: tkhd[3] & 1 };
      if (kind === 'video') {
        t.codec = { avc1: 'h264', avc3: 'h264', hvc1: 'h265', hev1: 'h265', dvh1: 'h265', dvhe: 'h265' }[name];
        const parts = kids(e, 78), conf = t.codec && parts.find(x => x[0] === (t.codec === 'h264' ? 'avcC' : 'hvcC'))?.[1];
        if (!conf) { odd.push(NAMES[name] || name.trim()); continue; }
        t.conf = conf.slice(); t.cw = u16at(e, 24); t.ch = u16at(e, 26);
        const c = parts.find(x => x[0] === 'colr')?.[1], tr = c && /ncl/.test(tag(c, 0)) ? u16at(c, 6) : 0; t.hdr = tr === 16 || tr === 18; t.pq = tr === 16;
        const m = tkhd[0] ? 52 : 40, a = i32at(tkhd, m), b = i32at(tkhd, m + 4); t.mir = a * i32at(tkhd, m + 16) - b * i32at(tkhd, m + 12) < 0; /* a front camera that mirrors writes it here */ t.rot = b > 0 ? 90 : b < 0 ? 270 : (t.mir ? -a : a) < 0 ? 180 : 0;
      } else {
        const ver = u16at(e, 8); let es = null;
        if (name === 'mp4a') for (let i = 28; i + 8 < e.length; i++) if (tag(e, i) === 'esds') { es = e.slice(i - 4, i - 4 + u32at(e, i - 4)); break; }
        const cfg = es && config(es);
        if (!cfg) { soundOdd ||= name.trim() === 'mp4a' ? 'MP4 audio' : name.trim(); continue; }
        t.asc = cfg; t.rate = t.scale; t.ch = ver === 2 ? 2 : u16at(e, 16) || 2; t.esds = es;
      }
      const stts = at(stbl, 'stts'), ctts = at(stbl, 'ctts'), stsz = at(stbl, 'stsz'), stsc = at(stbl, 'stsc'), stss = at(stbl, 'stss'), co = at(stbl, 'stco'), co64 = at(stbl, 'co64'); if (!stsz || !stts || !stsc || !(co || co64)) continue;
      let n = u32at(stsz, 8); const same = u32at(stsz, 4); if (!n) continue;
      t.size = Array.from({ length: n }, (_, i) => same || u32at(stsz, 12 + i * 4));
      const spread = (d, get) => { const o = []; for (let i = 0, c = u32at(d, 4); i < c; i++) { const v = get(d, 12 + i * 8); for (let j = u32at(d, 8 + i * 8); j-- && o.length < n;) o.push(v); } while (o.length < n) o.push(o.length ? o[o.length - 1] : 0); return o; };
      t.dur = spread(stts, u32at); const comp = ctts ? spread(ctts, i32at) : null;
      t.key = new Array(n).fill(!stss); if (stss) for (let i = 0; i < u32at(stss, 4); i++) { const s = u32at(stss, 8 + i * 4); if (s <= n) t.key[s - 1] = true; }
      const box = co || co64, count = u32at(box, 4), chunk = i => co ? u32at(co, 8 + i * 4) : u32at(co64, 8 + i * 8) * 2 ** 32 + u32at(co64, 12 + i * 8), rules = u32at(stsc, 4); t.at = [];
      for (let c = 0, r = 0, i = 0; c < count && i < n; c++) { while (r + 1 < rules && u32at(stsc, 8 + (r + 1) * 12) <= c + 1) r++; for (let j = u32at(stsc, 12 + r * 12), p = chunk(c); j-- && i < n;) { t.at.push(p); p += t.size[i++]; } }
      let ok = 0; while (ok < t.at.length && t.at[ok] + t.size[ok] <= file.size) ok++; if (!ok) continue;
      if (ok < n) { t.short = true; n = ok; for (const l of [t.size, t.dur, t.key, t.at]) l.length = ok; }
      // edit list: how long the track waits, and how much of its beginning is hidden
      const elst = at(trak, 'edts', 'elst'); let delay = 0, skip = 0, shown = Infinity;
      if (elst) { const v1 = elst[0], st = v1 ? 20 : 12; for (let i = 0; i < u32at(elst, 4); i++) { const p = 8 + i * st, d = v1 ? u32at(elst, p) * 2 ** 32 + u32at(elst, p + 4) : u32at(elst, p), m = v1 ? i32at(elst, p + 8) * 2 ** 32 + u32at(elst, p + 12) : i32at(elst, p + 4); if (m < 0) delay += d / mvScale; else { skip = m; if (d) shown = d / mvScale; break; } } }
      let d = 0; t.pts = t.dur.map((v, i) => { const p = delay + (d + (comp ? comp[i] : 0) - skip) / t.scale; d += v; return p; }); t.start = delay; t.stop = delay + shown;
      tracks.push(t);
    }
    const v = tracks.find(x => x.kind === 'video' && x.on) || tracks.find(x => x.kind === 'video'), a = tracks.filter(x => x.kind === 'audio').sort((x, y) => y.on - x.on)[0] || null;
    if (!v) throw odd.length ? new Problem('codec', odd[0]) : new Problem('no-video');
    // frames in the order they are shown; ones hidden by the edit list stay out
    const half = 0.5 * v.dur[0] / v.scale; let order = v.pts.map((_, i) => i).sort((x, y) => v.pts[x] - v.pts[y]);
    const seen = order.filter(i => v.pts[i] > v.start - half && v.pts[i] < v.stop - 1e-4); if (seen.length) order = seen;
    const pts = order.map(i => v.pts[i]), N = pts.length, step = N > 1 ? (pts[N - 1] - pts[0]) / (N - 1) : v.dur[0] / v.scale || 1 / 30, rank = new Map(order.map((s, i) => [s, i]));
    /* phones slow down in poor light, so the average rate can be lower than the real one and pictures would be left out. Then the clip counts as fast as its usual quickest step (the mean of all steps near it, because phone clocks wobble) */
    const gaps = pts.slice(1).map((p, i) => p - pts[i]).filter(g => g > 1e-4).sort((x, y) => x - y), g0 = gaps[Math.floor(gaps.length * 0.1)], near = gaps.filter(g => g > g0 * 0.85 && g < g0 * 1.15), q = near.reduce((x, y) => x + y, 0) / near.length, quick = gaps.length > 5 && q < step * 0.985 ? q : step;
    return {
      file, video: v, audio: a, order, rank, pts, n: N, fps: 1 / step, rate: rateOf(1 / quick), end: pts[N - 1] + step, codec: v.codec, rot: v.rot, mir: v.mir, hdr: v.hdr, pq: v.pq, short: !!v.short, soundOdd: a ? null : soundOdd,
      bitrate: v.size.reduce((x, y) => x + y, 0) * 8 / Math.max(0.05, v.dur.reduce((x, y) => x + y, 0) / v.scale),
      config: { codec: codecString(v.codec, v.conf), codedWidth: v.cw, codedHeight: v.ch, description: v.conf }
    };
  }
  // AAC settings out of the esds box
  function config(es) {
    let p = 12; const len = () => { let v = 0, b; do { b = es[p++]; v = v * 128 + (b & 127); } while (b & 128); return v; };
    if (es[p++] !== 3) return null; len(); p += 2; const f = es[p++]; if (f & 128) p += 2; if (f & 64) p += 1 + es[p]; if (f & 32) p += 2;
    if (es[p++] !== 4) return null; len(); if (es[p] !== 0x40) return null; p += 13; if (es[p++] !== 5) return null; const n = len(); return es.slice(p, p + n);
  }

  /* ---------- one exact frame at a time ---------- */
  class Reader {
    constructor(clip) { this.c = clip; this.ready = new Map(); this.next = -1; this.want = 0; this.gen = 0; this.buf = null; this.bufAt = 0; this.lean = false; this.lag = 0; this.chain = Promise.resolve(); }
    keyFor(d) { const v = this.c.video, p = this.c.pts[d], s = this.c.order[d]; let k = -1; for (let i = s; i >= 0; i--) if (v.key[i] && v.pts[i] <= p + 1e-6) { k = i; break; } return Math.max(0, k); }
    reset(k) {
      this.drop(); this.gen++; const gen = this.gen; this.failed = null; this.flushed = false; this.next = k;
      this.dec = new VideoDecoder({
        error: e => { if (gen === this.gen) { this.failed = e; this.wake?.(); } },
        output: f => { const d = Math.round(f.timestamp / 1000); if (gen !== this.gen || d < this.want) f.close(); else { this.ready.get(d)?.close(); this.ready.set(d, f); this.top = Math.max(this.top, d); } this.wake?.(); }
      });
      this.top = -1; this.dec.configure(this.c.config);
    }
    drop() { this.gen++; for (const f of this.ready.values()) f.close(); this.ready.clear(); if (this.dec && this.dec.state !== 'closed') try { this.dec.close(); } catch { } this.dec = null; }
    async data(s) {
      const a = this.c.video.at[s], n = this.c.video.size[s];
      if (!this.buf || a < this.bufAt || a + n > this.bufAt + this.buf.length) { this.buf = await read(this.c.file, a, Math.min(this.c.file.size, a + Math.max(n, 3 << 20))); this.bufAt = a; }
      if (a - this.bufAt + n > this.buf.length) throw new Problem('read');
      return this.buf.subarray(a - this.bufAt, a - this.bufAt + n);
    }
    // calls run one after another; `stale` lets a newer request overtake an old one
    frame(d, stale) { const r = this.chain.then(() => this.get(d, stale)); this.chain = r.catch(() => { }); return r; }
    async get(d, stale, again) {
      const V = this.c.video, s = this.c.order[d], key = this.keyFor(d);
      // carry on when the frame is still ahead in this run; start over from the full picture otherwise
      if (!this.dec || this.dec.state !== 'configured' || this.failed || (!this.ready.has(d) && (d < this.want || this.flushed || key > this.next + 4))) { this.want = d; this.reset(key); }
      this.want = d; for (const [k, f] of this.ready) if (k < d) { f.close(); this.ready.delete(k); }
      const gen = this.gen, t0 = performance.now(); let last = t0, fed = 0;
      while (!this.ready.has(d)) {
        if (stale?.() || gen !== this.gen) return null;
        if (this.failed) { if (again) throw new Problem('decode', this.failed.message); this.drop(); return this.get(d, stale, true); }
        if (this.top > d || this.flushed) return null; // the frame itself is damaged or missing
        /* lean: hand over only as many pieces as this decoder needs before it answers, so few decoded pictures lie waiting */
        const over = this.next - s - 1, hold = this.lean && over >= this.lag && performance.now() - fed < 60;
        if (this.next < V.size.length && this.dec.decodeQueueSize < (this.lean ? 1 : 6) && !hold) { if (this.lean && over >= this.lag) this.lag = over + 1; await this.feed(); last = fed = performance.now(); }
        else if (this.next >= V.size.length && !this.flushing) { this.flushing = true; const dec = this.dec; await Promise.race([dec.flush().catch(() => { }), wait(15000)]); this.flushing = false; if (gen === this.gen) this.flushed = true; }
        else { await new Promise(r => { this.wake = r; setTimeout(r, 12); }); if (performance.now() - last > 15000) throw new Problem('decode', 'no answer'); }
      }
      const f = this.ready.get(d); this.ready.delete(d); this.want = d + 1; return f;
    }
    // how many frames have to be decoded to reach d, and the full picture shown before it
    cost(d) { const s = this.c.order[d], k = this.keyFor(d), on = this.dec && !this.failed && !this.flushed && d >= this.want && k <= this.next + 4; return { n: this.ready.has(d) ? 0 : on ? s - this.next + 1 : s - k + 1, key: this.c.rank.get(k) ?? d }; }
    async feed() {
      const s = this.next, V = this.c.video, dec = this.dec, bytes = await this.data(s); if (dec !== this.dec || dec.state !== 'configured') return;
      const r = this.c.rank.get(s); this.next++;
      dec.decode(new EncodedVideoChunk({ type: V.key[s] ? 'key' : 'delta', timestamp: (r ?? -1) * 1000, data: bytes }));
    }
    // decode a little ahead, so the next frames are waiting when they are asked for
    ahead(n = 3) { this.chain = this.chain.then(async () => { while (this.dec && !this.failed && this.next < this.c.video.size.length && this.ready.size < n && this.dec.decodeQueueSize < 3 && this.next - (this.c.order[Math.min(this.want, this.c.n - 1)] ?? 0) < n + 8) await this.feed(); }).catch(() => { }); }
  }

  /* ---------- writing ---------- */
  const u8 = (...a) => new Uint8Array(a), u16 = v => u8(v >> 8, v), u32 = v => u8(v >>> 24, v >>> 16, v >>> 8, v), u64 = v => concat([u32(Math.floor(v / 2 ** 32)), u32(v % 2 ** 32)]);
  const str = s => Uint8Array.from(s, c => c.charCodeAt(0)), zero = n => new Uint8Array(n);
  const box = (type, ...k) => { const b = concat(k); return concat([u32(b.length + 8), str(type), b]); }, full = (type, v, flags, ...k) => box(type, u32(v * 2 ** 24 + flags), ...k);
  const words = l => { const o = new Uint8Array(l.length * 4), v = new DataView(o.buffer); l.forEach((x, i) => v.setUint32(i * 4, x)); return o; };
  const runs = l => { const o = []; for (const v of l) { if (o.length && o[o.length - 1] === v) o[o.length - 2]++; else o.push(1, v); } return o; };
  const ONE = 65536, MATRIX = words([ONE, 0, 0, 0, ONE, 0, 0, 0, 0x40000000]), MV = 90000;
  const COLOR = { p: { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 }, t: { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13, pq: 16, hlg: 18 }, m: { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 } };
  const colr = c => c && COLOR.p[c.primaries] && COLOR.t[c.transfer] && COLOR.m[c.matrix] ? box('colr', str('nclx'), u16(COLOR.p[c.primaries]), u16(COLOR.t[c.transfer]), u16(COLOR.m[c.matrix]), u8(c.fullRange ? 128 : 0)) : zero(0);
  const videoEntry = (codec, w, h, conf, color) => box(codec === 'h264' ? 'avc1' : 'hvc1', zero(6), u16(1), zero(16), u16(w), u16(h), u32(0x480000), u32(0x480000), u32(0), u16(1), zero(32), u16(24), u16(0xffff), box(codec === 'h264' ? 'avcC' : 'hvcC', conf), colr(color));
  const esds = asc => { const d = (t, ...k) => { const b = concat(k); return concat([u8(t, 0x80, 0x80, 0x80, b.length), b]); }; return full('esds', 0, 0, d(3, u16(0), u8(0), d(4, u8(0x40, 0x15, 0, 0, 0), u32(0), u32(0), d(5, asc)), d(6, u8(2)))); };
  const audioEntry = (rate, ch, es) => box('mp4a', zero(6), u16(1), zero(8), u16(ch), u16(16), zero(4), u32(rate * 65536), es);

  // tracks: [{kind, entry, w, h, scale, dur[], comp[]|null, key[], size[], at[], skip, delay, length}]; delay and length in seconds, skip in track units
  function write(list, store) {
    const whole = Math.max(...list.map(t => t.delay + t.length)), big = store.size > 0xffffffff - 64e6;
    const build = base => {
      const traks = list.map((t, k) => {
        const chunks = [], per = []; let n = 0;
        t.at.forEach((a, i) => { if (!i || a !== t.at[i - 1] + t.size[i - 1] || n >= 64) { if (i) per.push(n); chunks.push(a + base); n = 0; } n++; }); per.push(n);
        const stsc = []; per.forEach((v, i) => { if (!i || v !== per[i - 1]) stsc.push(i + 1, v, 1); });
        const stts = runs(t.dur), ctts = t.comp && t.comp.some(v => v) ? runs(t.comp) : null, keys = []; t.key.forEach((v, i) => { if (v) keys.push(i + 1); });
        const V = t.kind === 'video', len = Math.round(t.length * MV), hold = Math.round(t.delay * MV), edits = [...(hold > 0 ? [[hold, 0xffffffff]] : []), [len, Math.round(t.skip)]];
        return box('trak', full('tkhd', 0, 3, u32(0), u32(0), u32(k + 1), u32(0), u32(hold + len), zero(8), u16(0), u16(0), u16(V ? 0 : 0x100), u16(0), MATRIX, u32(V ? t.w * 65536 : 0), u32(V ? t.h * 65536 : 0)),
          box('edts', full('elst', 0, 0, u32(edits.length), ...edits.map(([a, b]) => words([a, b, 0x10000])))),
          box('mdia', full('mdhd', 0, 0, u32(0), u32(0), u32(t.scale), u32(t.dur.reduce((a, b) => a + b, 0)), u16(0x55c4), u16(0)), full('hdlr', 0, 0, u32(0), str(V ? 'vide' : 'soun'), zero(12), str(V ? 'VideoHandler\0' : 'SoundHandler\0')),
            box('minf', V ? full('vmhd', 0, 1, zero(8)) : full('smhd', 0, 0, zero(4)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
              box('stbl', full('stsd', 0, 0, u32(1), t.entry), full('stts', 0, 0, u32(stts.length / 2), words(stts)), ctts ? full('ctts', 0, 0, u32(ctts.length / 2), words(ctts)) : zero(0), V ? full('stss', 0, 0, u32(keys.length), words(keys)) : zero(0),
                full('stsc', 0, 0, u32(stsc.length / 3), words(stsc)), full('stsz', 0, 0, u32(0), u32(t.size.length), words(t.size)), big ? full('co64', 0, 0, u32(chunks.length), ...chunks.map(u64)) : full('stco', 0, 0, u32(chunks.length), words(chunks))))));
      });
      return concat([box('ftyp', str('isom'), u32(512), str('isom'), str('iso2'), str(list[0].kind === 'video' ? tag(list[0].entry, 4) : 'M4A '), str('mp41')),
      box('moov', full('mvhd', 0, 0, u32(0), u32(0), u32(MV), u32(Math.round(whole * MV)), u32(ONE), u16(0x100), zero(10), MATRIX, zero(24), u32(list.length + 1)), ...traks), big ? concat([u32(1), str('mdat'), u64(store.size + 16)]) : concat([u32(store.size + 8), str('mdat')])]);
    };
    const head = build(build(0).length); return new Blob([head, ...store.parts], { type: 'video/mp4' });
  }

  /* output bytes: a private temporary file on this device where the browser has one, memory otherwise */
  class Store {
    constructor() { this.parts = []; this.buf = new Uint8Array(4 << 20); this.n = 0; this.size = 0; this.io = Promise.resolve(); }
    async disk() {
      try {
        const root = await navigator.storage.getDirectory(); for await (const k of root.keys()) if (k.startsWith('mcollage-')) await root.removeEntry(k).catch(() => { });
        const name = 'mcollage-' + Date.now().toString(36), h = await root.getFileHandle(name, { create: true }), out = await h.createWritable(); this.file = { root, name, h, out };
      } catch { this.file = null; } return this;
    }
    put(a) { const p = this.size; let i = 0; this.size += a.length; while (i < a.length) { const k = Math.min(a.length - i, this.buf.length - this.n); this.buf.set(a.subarray(i, i + k), this.n); this.n += k; i += k; if (this.n === this.buf.length) this.flush(); } return p; }
    flush() { if (!this.n) return; const b = this.buf.slice(0, this.n); this.n = 0; if (this.file) { this.io = this.io.then(() => this.file.out.write(b)); this.io.catch(() => { }); } else this.parts.push(new Blob([b])); }
    async close() { this.flush(); if (this.file) try { await this.io; await this.file.out.close(); this.parts = [await this.file.h.getFile()]; } catch (e) { throw new Problem('space', String(e)); } }
    async drop() { this.parts = []; if (this.file) { try { await this.file.out.abort(); } catch { } try { await this.file.root.removeEntry(this.file.name); } catch { } } }
  }

  /* ---------- what this device can really encode ---------- */
  const AVC = [[40, 8192, 245760], [42, 8704, 522240], [50, 22080, 589824], [51, 36864, 983040], [52, 36864, 2073600], [60, 139264, 4177920], [61, 139264, 8355840], [62, 139264, 16711680]];
  // the most each HEVC level allows, in Mbit/s (Main tier), and each H.264 level (High profile); a higher level is asked for when the bitrate needs it
  const AVCMAX = { 40: 25, 42: 62, 50: 168, 51: 300, 52: 300, 60: 300, 61: 600, 62: 960 };
  const HEVMAX = { 120: 12, 123: 20, 150: 25, 153: 40, 156: 60, 180: 60, 183: 120, 186: 240 };
  const HEV = [[120, 2228224, 133693440], [123, 2228224, 267386880], [150, 8912896, 267386880], [153, 8912896, 534773760], [156, 8912896, 1069547520], [180, 35651584, 1069547520], [183, 35651584, 2139095040], [186, 35651584, 4278190080]];
  function configs(kind, w, h, fps, bitrate) {
    const base = { width: w, height: h, framerate: fps, bitrate, latencyMode: 'quality' };
    if (kind === 'h264') { const mb = Math.ceil(w / 16) * Math.ceil(h / 16), fit = AVC.filter(x => mb <= x[1] && mb * fps <= x[2]).map(x => x[0]), l = fit.find(l => AVCMAX[l] * 1e6 >= bitrate) ?? fit[fit.length - 1]; return l ? ['6400', '4d00', '42e0'].map(p => ({ ...base, codec: 'avc1.' + p + hex(l), avc: { format: 'avc' } })) : []; }
    const px = Math.ceil(w / 8) * Math.ceil(h / 8) * 64, fit = HEV.filter(x => px <= x[1] && px * fps <= x[2]).map(x => x[0]); if (!fit.length) return [];
    const need = fit.find(l => HEVMAX[l] * 1e6 >= bitrate) ?? fit[fit.length - 1]; return [...new Set([need, fit[0]])].map(l => ({ ...base, codec: 'hvc1.1.6.L' + l + '.B0', hevc: { format: 'hevc' } }));
  }
  /* `trial(config)` belongs to the editor, because it has to send real pictures down the very path the finished video takes */
  async function pick(kind, w, h, fps, bitrate, trial) { for (const c of configs(kind, w, h, fps, bitrate)) if (await trial(c)) return { ...c, kind }; return null; }

  /* ---------- sound ---------- */
  // where the clip's sound sits between two times of that clip, as untouched AAC packets
  function packets(clip, from, to) {
    const a = clip.audio; if (!a) return null; const D = i => a.dur[i] / a.scale; let i = 0; while (i < a.size.length && a.pts[i] + D(i) <= from) i++; if (i >= a.size.length || a.pts[i] >= to) return null;
    const first = Math.max(0, i - 1); let last = i; while (last + 1 < a.size.length && a.pts[last + 1] < to) last++;
    const start = Math.max(from, a.start, a.pts[first]), stop = Math.min(to, a.stop, a.pts[last] + D(last)); if (stop <= start) return null;
    return { first, last, skip: Math.round((start - a.pts[first]) * a.scale), delay: start - from, length: stop - start };
  }
  // the whole sound of a clip as samples; the browser may drop the encoder's run-in, so the length tells how much
  async function pcm(clip, ctx) {
    const a = clip.audio; if (!a) return null;
    const parts = []; for (let i = 0; i < a.size.length;) { let k = i; while (k + 1 < a.size.length && a.at[k + 1] === a.at[k] + a.size[k]) k++; parts.push(clip.file.slice(a.at[i], a.at[k] + a.size[k])); i = k + 1; }
    let p = 0; const where = a.size.map(n => (p += n) - n), total = a.dur.reduce((x, y) => x + y, 0);
    const m4a = write([{ kind: 'audio', entry: audioEntry(a.rate, a.ch, a.esds), scale: a.scale, dur: a.dur, comp: null, key: a.key, size: a.size, at: where, skip: 0, delay: 0, length: total / a.scale }], { size: p, parts });
    const buffer = await ctx.decodeAudioData(await m4a.arrayBuffer()), cut = total / a.scale - buffer.duration;
    return { buffer, at: a.pts[0] + (cut > 0.002 && cut < 0.09 ? cut : 0) }; // clip time of the first sample
  }
  // AAC from samples, with its run-in measured on a click so that the sound stays in step
  async function aac(buffer) {
    const cfg = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 256000 }, out = []; let asc = null, bad = null;
    const enc = new AudioEncoder({ error: e => { bad = e; }, output: (c, m) => { const d = m?.decoderConfig?.description; if (d) asc ??= new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0)); const b = new Uint8Array(c.byteLength); c.copyTo(b); out.push(b); } });
    enc.configure(cfg); const more = x => { const o = new Float32Array(x.length + 4096); o.set(x); return o; }, L = more(buffer.getChannelData(0)), R = more(buffer.getChannelData(buffer.numberOfChannels > 1 ? 1 : 0)), S = 4800; /* a little silence after the end pushes the last sound out of the encoder */
    for (let i = 0; i < L.length && !bad; i += S) { const n = Math.min(S, L.length - i), d = new Float32Array(n * 2); d.set(L.subarray(i, i + n)); d.set(R.subarray(i, i + n), n); const x = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(i / 0.048), data: d }); enc.encode(x); x.close(); while (enc.encodeQueueSize > 20 && !bad) await wait(4); }
    await enc.flush(); if (enc.state !== 'closed') enc.close(); if (bad || !out.length) throw new Problem('sound', String(bad)); if (asc && asc[0] === 3) asc = config(concat([zero(12), asc])) || asc;
    return { out, asc: asc || u8(0x11, 0x90) };
  }
  const canAac = async () => { try { return typeof AudioEncoder !== 'undefined' && (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 256000 })).supported; } catch { return false; } };
  const aacTrack = r => ({ entry: audioEntry(48000, 2, esds(r.asc)), scale: 48000, dur: r.out.map(() => 1024) });
  let runIn = null;
  async function delay() { // in samples
    if (runIn != null) return runIn; const N = 48000, ctx = new OfflineAudioContext(2, N, 48000), b = ctx.createBuffer(2, N, 48000); for (const c of [0, 1]) for (let i = 0; i < 48; i++) b.getChannelData(c)[24000 + i] = Math.sin(i / 48 * Math.PI) * 0.9;
    const r = await aac(b), t = aacTrack(r); let p = 0; const at = r.out.map(x => (p += x.length) - x.length), blob = write([{ kind: 'audio', ...t, comp: null, key: r.out.map(() => true), size: r.out.map(x => x.length), at, skip: 0, delay: 0, length: r.out.length * 1024 / 48000 }], { size: p, parts: r.out });
    const d = await ctx.decodeAudioData(await blob.arrayBuffer()), cut = r.out.length * 1024 - d.length, x = d.getChannelData(0); let k = 0; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > Math.abs(x[k])) k = i;
    const v = k - 24024 + (cut > 90 && cut < 4400 ? cut : 0); return runIn = v >= 0 && v < 4400 ? v : 0;
  }
  return { open, Reader, Store, write, pick, configs, packets, pcm, aac, aacTrack, canAac, delay, videoEntry, audioEntry, rateOf, Problem };
})();

/* The video engine: exact frames, sync, trim, sound, and the finished MP4. Taken over from the Video Collage app; the way a video is made is unchanged.
   New here: a photo can stand in a cell (a "still"), and the lines that connect it to core.js. Runs after media.js, the first time a video is chosen. */
(()=>{
const wait=ms=>new Promise(r=>setTimeout(r,ms));
/* Each cell holds its clip, its framing, and `a`: the clip's own time (seconds) at the shared moment.
   Output frame n shows every clip at a + n/fps, so frame 0 is exactly the frame chosen in each clip. */
const clips=new Map();let nextId=1,N=0,BUSY=false; /* N: the output frame on screen */
const clipOf=c=>clips.get(c.cid),nameOf=i=>(clipOf(S.cells[i])?.still?'Photo ':'Clip ')+(i+1);
const me={kind:'video'},vc={level:null,drop:null}; /* vc: for the tests */

/* ---------------- time ---------------- */
function rateOut(){let b=[30,1];let first=true;S.cells.forEach(c=>{const p=clipOf(c),r=p&&!p.still&&p.rate;if(r&&(first||r[0]/r[1]>b[0]/b[1])){b=r;first=false}});return b[0]/b[1]>60.5?(b[1]===1001?[60000,1001]:[60,1]):b}
const fpsOut=()=>{const r=rateOut();return r[0]/r[1]};
/* the clip frame on screen at output frame n: the newest one that has started, with half an output frame of slack so tiny timing wobble in phone clips never drops or repeats a picture */
function idxAt(cell,n){const p=clipOf(cell).pts,f=fpsOut(),t=cell.a+(n+.5)/f;let lo=0,hi=p.length-1;while(lo<hi){const m=(lo+hi+1)>>1;if(p[m]<=t+1e-7)lo=m;else hi=m-1}return lo}
function span(cell){const c=clipOf(cell),f=fpsOut();return{lo:Math.ceil((c.pts[0]-cell.a)*f-.501),hi:Math.max(Math.ceil((c.pts[0]-cell.a)*f-.501),Math.ceil((c.end-cell.a)*f-.501)-1)}}
/* t0 and t1 count output frames at S.tf frames a second. Another clip can change the rate: the same moments then have other numbers */
const trimAt=(n,end)=>{const f=fpsOut(),o=S.tf||f;return o===f?n:end?Math.round((n+1)*f/o)-1:Math.round(n*f/o)};
function tune(){if(S.t0!=null)S.t0=trimAt(S.t0);if(S.t1!=null)S.t1=trimAt(S.t1,1);S.tf=fpsOut()}
let NF=0;function tuneN(){const f=fpsOut();if(NF!==f){if(NF)N=Math.round(N*f/NF);NF=f}} /* so does the frame on screen */
function range(){ /* lo..hi: what the length setting allows. a..b: what is kept after trimming */
  const move=S.cells.filter(c=>!clipOf(c).still);if(!move.length)return{lo:0,hi:0,a:0,b:0}; /* photos have no time of their own */
  const s=move.map(span),full=S.len==='full',lo=(full?Math.min:Math.max)(...s.map(x=>x.lo)),hi=Math.max(lo,(full?Math.max:Math.min)(...s.map(x=>x.hi)));
  const a=S.t0==null?lo:clamp(trimAt(S.t0),lo,hi),b=S.t1==null?hi:clamp(trimAt(S.t1,1),a,hi);return{lo,hi,a,b};
}
const clock=s=>{s=Math.max(0,s);const m=Math.floor(s/60+1e-9);return m+':'+(s-m*60).toFixed(2).padStart(5,'0')};
/* move one clip: what is on screen now in every clip becomes the shared moment, then clip i goes to its frame d */
function setSync(i,d){
  const f=fpsOut();tuneN();tune();
  if(N!==0){S.cells.forEach(c=>{if(clipOf(c).still)return;const s=span(c);c.a=N>=s.lo&&N<=s.hi?clipOf(c).pts[idxAt(c,N)]:c.a+N/f});if(S.t0!=null)S.t0-=N;if(S.t1!=null)S.t1-=N;N=0}
  const c=S.cells[i],p=clipOf(c).pts;c.a=p[clamp(d,0,p.length-1)];
}

/* ---------------- WebGL ---------------- */
/* An HDR clip (HLG, what an iPhone records, or PQ) in ordinary range, for a browser that hands over its numbers as they are: they would look grey and flat.
   What is as bright as skin in ordinary light or darker stays as it was seen; from 70% of ordinary white (203 nits) up to the brightest an iPhone records (1000 nits) it is eased in, so shine and sky keep their shape. HDR: 1 HLG, 2 PQ, +4 when the browser used the colour formula of BT.709 instead of BT.2020. */
const TOSDR=`vec3 sdr(vec3 c){
#if HDR==0
  return c;
#else
#if HDR>3
  {float y=dot(c,vec3(.2126,.7152,.0722)),b=(c.b-y)/1.8556,r=(c.r-y)/1.5748;c=clamp(vec3(y+1.4746*r,y-.16455*b-.57135*r,y+1.8814*b),0.,1.);}
#endif
  vec3 l;
#if (HDR&3)==1
  {l=mix(c*c/3.,(exp((c-.55991073)/.17883277)+.28466892)/12.,step(.5,c));l*=pow(max(dot(l,vec3(.2627,.678,.0593)),1e-6),.2)/.203;}
#else
  {vec3 q=pow(c,vec3(1./78.84375));l=pow(max(q-.8359375,0.)/(18.8515625-18.6875*q),vec3(1./.1593017578125))*10000./203.;}
#endif
  l=max(mat3(1.6605,-.1246,-.0182,-.5876,1.1329,-.1006,-.0728,-.0083,1.1187)*l,0.);
  float m=max(l.r,max(l.g,l.b));if(m>.7){float t=min((m-.7)/4.23,1.);l*=(.7+.3*t*1.0763/(t+.0763))/m;}
  return mix(12.92*l,1.055*pow(l,vec3(1./2.4))-.055,step(.0031308,l));
#endif
}`;
const REF={rgb:[[128,128,128],[200,200,200],[60,60,60],[198,134,103],[224,172,140],[175,54,60],[70,148,73],[56,61,150]],hlg:'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAA9W1kYXQAAAAGTgGTARKAAAAA3ygBrwS0fnCWi3x6est+LNzWK4YdzmdlD9HKWyryc577BcPyqX2W1vaptn65PkffXn2snJMH91b6kGloJfWEf83EIXz6H6fT902Eycszlk1kXUAFILOH6fwDHv//qiz1/r2KCOD3vsSPyxN8v+sD3rL0G6onW8Bbe2hZ4FSqJFS0r97DUAAwhPj0QWkba/9nb87AGPcV0Phood84xcG1vDGYfevT4NuQoX8YvYVh6C+nEaP48aWQl2vh8CtwfNiR9RoBQ/w9Wh/2BUIo+Crvv/tYE4EQlBH6Zgzf+3D3p0wAAANCbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACIAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAApF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAACIAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAQAAAACAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAAiAAAAAAABAAAAAAIJbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAA8AAAAAgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABtG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAXRzdGJsAAABEHN0c2QAAAAAAAAAAQAAAQBodmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAQAAgABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NQAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAeWh2Y0MBAiAAAACQAAAAAAA88AD8/fr6AAAPA6AAAQAYQAEMAf//AiAAAAMAkAAAAwAAAwA8lZgJoQABACxCAQECIAAAAwCQAAADAAADADygCAgIE2WVmkkyuahIkEggAAADACAAAAMDwaIAAQAHRAHBcrRiQAAAAApmaWVsAQAAAAATY29scm5jbHgACQASAAkAAAAAFGJ0cnQAAAAAAADeMAAA3jAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAA7QAAAAEAAAAUc3RjbwAAAAAAAAABAAAALAAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAACGlsc3Q=',sdr:'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAA8RtZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTQgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAEHZYiEAL/+99S3zK3uK2C6j3op4TGB6DhQdHZJTznnZZX+UtA1AvXAtLSvY9P01VE9xYWKcQt+Yw9f2lfOKW8xjZrmZCAyKQADwCrKQ/x/f0X/exf5+zNydufV5B48blPwZycOs3kGRKi2rHOrHUner6Z3FN5nqpLEkTA+BlwSbS20Ssk+jefy/RjKsou//ytmmB1c3W6uH4xFtd6W19RV9zM9UdgWdiNQ+LepHM7vkiJFAGGHV9KRqead3yhmmnzyXZBKvsTtCxTaPA64HdatWimDXfBTqNEC7aUUjE8JvlT49foeL9NMGbVgu6XP9Uec7JdmMkdLL5z5v3TRS0IkKEEgVxhVCdcAAAL2bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACIAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAkV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAACIAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAQAAAACAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAAiAAAAAAABAAAAAAG9bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAA8AAAAAgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABaG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAShzdGJsAAAAxHN0c2QAAAAAAAAAAQAAALRhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAQAAgABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAN2F2Y0MBZAAM/+EAGmdkAAys2UEBGmoCAgKAAAADAIAAAB4HihTLAQAGaOvgYyyL/fj4AAAAABNjb2xybmNseAABAAEAAQAAAAAUYnRydAAAAAAAA4BAAAOAQAAAABhzdHRzAAAAAAAAAAEAAAABAAACAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAAO8AAAAAQAAABRzdGNvAAAAAAAAAAEAAAAwAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA=='};
let cv=null,gl=null,prog=null,shade=null,conv=null,CU={},strip=null;
const VS=`#version 300 es
const vec2 P[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));
void main(){gl_Position=vec4(P[gl_VertexID],0.,1.);}`;
const FS=defs=>`#version 300 es
${defs}precision highp float;
uniform sampler2D u_tex;
uniform float u_H;uniform float u_y0;uniform bool u_up;uniform int u_turn;
uniform vec4 u_cell;uniform float u_radius;uniform vec2 u_center;uniform vec2 u_rs;uniform vec2 u_imgPt;uniform vec2 u_imgSize;
uniform float u_flip;uniform float u_invS;uniform float u_sharpR;uniform float u_clarR;
uniform float u_a[13];uniform float u_k;uniform int u_lod;
out vec4 o;
${SHARP}
${TOSDR}
const vec3 LW=vec3(.2126,.7152,.0722);
vec2 turn(vec2 v){return u_turn==1?vec2(v.y,1.-v.x):u_turn==2?1.-v:u_turn==3?vec2(1.-v.y,v.x):v;}
vec2 toUV(vec2 p){vec2 v=p-u_center;vec2 q=u_imgPt+vec2(u_rs.x*v.x+u_rs.y*v.y,-u_rs.y*v.x+u_rs.x*v.y);if(u_flip>.5)q.x=u_imgSize.x-q.x;return q/u_imgSize;}
vec3 at(vec2 uv){return sdr(texture(u_tex,turn(uv)).rgb);}
float lt(vec2 uv){return dot(at(uv),LW);}
void main(){
  vec2 p=vec2(gl_FragCoord.x,u_up?gl_FragCoord.y+u_y0:u_H-gl_FragCoord.y);
  vec2 hc=u_cell.zw*.5;vec2 d=abs(p-(u_cell.xy+hc))-hc+vec2(u_radius);
  float sd=length(max(d,0.))+min(max(d.x,d.y),0.)-u_radius;
  float al=u_radius>0.?clamp(.5-sd,0.,1.):step(sd,0.);if(al<=0.)discard;
  vec2 uv=toUV(p);
  vec3 c=sdr(pixel(u_tex,turn(uv),u_k,u_lod));
#if PLAIN==1
  o=vec4(c,al);
#else
  vec2 ux=vec2(u_invS)/u_imgSize;
  float L0=dot(c,LW),dS=0.,dC=0.;
  if(u_a[6]>0.){vec2 r=ux*u_sharpR;dS=L0-(lt(uv+vec2(r.x,0.))+lt(uv-vec2(r.x,0.))+lt(uv+vec2(0.,r.y))+lt(uv-vec2(0.,r.y)))*.25;}
  if(u_a[11]!=0.){float m=0.;for(int i=0;i<8;i++){float an=float(i)*.785398;vec2 dir=vec2(cos(an),sin(an))*ux*u_clarR;m+=lt(uv+dir)+lt(uv+dir*.5);}dC=L0-m/16.;}
  vec3 l=pow(max(c,0.),vec3(2.2));
  l*=exp2(u_a[7]*1.5);
  l*=vec3(1.+u_a[4]*.16+u_a[9]*.05,1.-u_a[9]*.10,1.-u_a[4]*.16+u_a[9]*.05);
  c=pow(max(l,0.),vec3(1./2.2));
  float bp=u_a[10]*.12;c=bp>=0.?(c-bp)/(1.-bp):c*(1.+bp)-bp;
  c=pow(clamp(c,0.,1.),vec3(exp2(-u_a[0]*.75)));
  c=(c-.5)*(1.+u_a[5]*.6)+.5;
  c=clamp(c,0.,1.);
  float L=dot(c,LW),iL=1.-L;
  float aS=u_a[2]*(.6+.4*abs(u_a[2])),aH=u_a[1]*(.6+.4*abs(u_a[1]));
  c*=1.+aS*(aS<0.?.9:2.4)*iL*iL*iL*iL+aH*(aH<0.?2.4:.9)*L*L*L*iL;
  L=clamp(dot(c,LW),0.,1.);
  c+=u_a[11]*1.2*dC*(4.*L*(1.-L));
  c+=u_a[6]*1.6*dS;
  L=dot(c,LW);
  c=mix(vec3(L),c,1.+u_a[3]);
  float mx=max(c.r,max(c.g,c.b)),mn=min(c.r,min(c.g,c.b));
  c=mix(vec3(L),c,1.+u_a[8]*clamp(1.-(mx-mn)*1.5,0.,1.));
  vec2 vc=(p-(u_cell.xy+hc))/hc;float vw=smoothstep(.35,1.25,length(vc));
  c*=1.-u_a[12]*.65*vw;
  o=vec4(clamp(c,0.,1.),al);
#endif
}`;
/* second step of the low-memory way: a strip of the finished picture becomes the brightness and colour bytes that video is made of (BT.709), four to a pixel */
const FS2=`#version 300 es
precision highp float;precision highp int;
uniform highp sampler2D u_src;uniform int u_w;uniform bool u_uv;
out vec4 o;
const vec3 LW=vec3(.2126,.7152,.0722);
vec3 at(int x,int y){return texelFetch(u_src,ivec2(min(x,u_w-1),y),0).rgb;}
float Y(vec3 c){return(16.+219.*dot(c,LW))/255.;}
vec2 UV(int x,int y){vec3 c=(at(x,y)+at(x+1,y)+at(x,y+1)+at(x+1,y+1))*.25;float l=dot(c,LW);return(128.+224.*vec2((c.b-l)/1.8556,(c.r-l)/1.5748))/255.;}
void main(){int x=int(gl_FragCoord.x)*4,y=int(gl_FragCoord.y);o=u_uv?vec4(UV(x,y*2),UV(x+2,y*2)):vec4(Y(at(x,y)),Y(at(x+1,y)),Y(at(x+2,y)),Y(at(x+3,y)));}`;
/* a clip's own numbers (brightness and colour planes) turned into a picture here, for a browser whose own way changes them */
const FS3=`#version 300 es
precision highp float;
uniform sampler2D u_Y;uniform sampler2D u_U;uniform sampler2D u_V;uniform bool u_nv;uniform vec2 u_fit;uniform vec2 u_size;uniform vec4 u_m;uniform bool u_full;uniform bool u_near;
out vec4 o;
void main(){vec2 q=gl_FragCoord.xy/u_size;float y=texelFetch(u_Y,ivec2(gl_FragCoord.xy),0).r;vec2 k=q*u_fit,c;ivec2 z=ivec2(gl_FragCoord.xy)/2;
  if(u_near)c=u_nv?texelFetch(u_U,z,0).rg:vec2(texelFetch(u_U,z,0).r,texelFetch(u_V,z,0).r);else c=u_nv?texture(u_U,k).rg:vec2(texture(u_U,k).r,texture(u_V,k).r);
  c=c*255.-128.;y*=255.;if(!u_full){y=(y-16.)*255./219.;c*=255./224.;}
  o=vec4(clamp(vec3(y+u_m.x*c.y,y-u_m.y*c.x-u_m.z*c.y,y+u_m.w*c.x)/255.,0.,1.),1.);}`;
const yuvOf=m=>/bt470bg|smpte170m/.test(m)?[1.402,.344136,.714136,1.772]:/2020/.test(m)?[1.4746,.164553,.571353,1.8814]:[1.5748,.187324,.468124,1.8556];
let own3=null,O3={};
async function planesOf(c,f,near){ /* the frame's own bytes; the frame itself is let go at once, like after an upload */
  try{const v=f.visibleRect,nv=f.format==='NV12';if(!nv&&f.format!=='I420'&&f.format!=='NV12')throw Error('format '+f.format);const n=f.allocationSize();if(c.bytes?.length!==n)c.bytes=new Uint8Array(n);
    const L=await f.copyTo(c.bytes),cs=f.colorSpace||{},w=v?.width||f.codedWidth,h=v?.height||f.codedHeight;return{raw:{near:!!near,b:c.bytes,L,nv,w,h,full:!!cs.fullRange,m:yuvOf(cs.matrix||(Math.min(w,h)<720?'smpte170m':'bt709'))},displayWidth:f.displayWidth,displayHeight:f.displayHeight,close(){}}}finally{f.close()}
}
/* the next frame of a clip, ready for upload() */
/* near: this clip is copied at its own size into the finished video. A video keeps one colour value for each four pixels; read as they are, those values come out of the next halving unchanged, while any smoothing in between softens thin red lines */
const frameOf=async(c,rd,d,near)=>{const f=await rd.frame(d);if(!f||!c.raw&&!near)return f;if(c.raw)return planesOf(rd,f,near);const g=f.clone();try{const x=await planesOf(rd,f,near);g.close();return x}catch(e){return g}}; /* each reader has its own bytes, so the preview can never write into a picture being saved */
function putPlanes(c,{b,L,nv,w,h,full,m,near}){
  if(!own3){own3=program(FS3);if(!own3)throw Error('planes program');for(const n of['u_Y','u_U','u_V','u_nv','u_fit','u_size','u_m','u_full','u_near'])O3[n]=gl.getUniformLocation(own3,n)}
  const tex=[],one=(i,o,W,H,fmt,int,px)=>{const t=gl.createTexture();tex.push(t);gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,t);gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);gl.pixelStorei(gl.UNPACK_ROW_LENGTH,o.stride/px);gl.texImage2D(gl.TEXTURE_2D,0,int,W,H,0,fmt,gl.UNSIGNED_BYTE,b,o.offset);for(const[k,v]of[[gl.TEXTURE_MIN_FILTER,gl.LINEAR],[gl.TEXTURE_MAG_FILTER,gl.LINEAR],[gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE],[gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE]])gl.texParameteri(gl.TEXTURE_2D,k,v)},cw=w+1>>1,ch=h+1>>1;
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);while(gl.getError()&&!gl.isContextLost());
  const fb=gl.createFramebuffer();
  try{
    one(0,L[0],w,h,gl.RED,gl.R8,1);if(nv)one(1,L[1],cw,ch,gl.RG,gl.RG8,2);else{one(1,L[1],cw,ch,gl.RED,gl.R8,1);one(2,L[2],cw,ch,gl.RED,gl.R8,1)}
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH,0);gl.pixelStorei(gl.UNPACK_ALIGNMENT,4);gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,c.tex);if(c.size!==w+'x'+h){gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,null);c.size=w+'x'+h}gl.bindTexture(gl.TEXTURE_2D,null);
    gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,c.tex,0);gl.viewport(0,0,w,h);gl.disable(gl.SCISSOR_TEST);gl.disable(gl.BLEND);gl.useProgram(own3);
    gl.uniform1i(O3.u_Y,0);gl.uniform1i(O3.u_U,1);gl.uniform1i(O3.u_V,nv?1:2);gl.uniform1i(O3.u_nv,nv?1:0);gl.uniform1i(O3.u_full,full?1:0);gl.uniform1i(O3.u_near,near?1:0);gl.uniform2f(O3.u_size,w,h);gl.uniform2f(O3.u_fit,w/2/cw,h/2/ch);gl.uniform4f(O3.u_m,...m);gl.drawArrays(gl.TRIANGLES,0,3);if(gl.getError())throw Error('texture');
  }finally{gl.pixelStorei(gl.UNPACK_ROW_LENGTH,0);gl.pixelStorei(gl.UNPACK_ALIGNMENT,4);gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.deleteFramebuffer(fb);tex.forEach((t,i)=>{gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,null);gl.deleteTexture(t)});gl.activeTexture(gl.TEXTURE0)}
}
function program(fs){
  const sh=(t,s)=>{const o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);if(!gl.getShaderParameter(o,gl.COMPILE_STATUS))console.error(gl.getShaderInfoLog(o));return o};
  const p=gl.createProgram();gl.attachShader(p,sh(gl.VERTEX_SHADER,VS));gl.attachShader(p,sh(gl.FRAGMENT_SHADER,fs));gl.linkProgram(p);return gl.getProgramParameter(p,gl.LINK_STATUS)?p:null;
}
function glSetup(){
  conv=strip=own3=null;shade=shades(gl,d=>program(FS(d)),['u_tex','u_H','u_y0','u_up','u_turn','u_cell','u_radius','u_center','u_rs','u_imgPt','u_imgSize','u_flip','u_invS','u_sharpR','u_clarR','u_a','u_k','u_lod']);prog=shade(0,0,1)?.p;if(!prog){toast('The picture engine could not start on this device',8000);return}
}
const forgetTextures=()=>clips.forEach(c=>{c.tex=c.size=null;c.on=-1});
function openGL(c){
  cv=c;gl=c.getContext('webgl2',{alpha:false,antialias:false,premultipliedAlpha:false,preserveDrawingBuffer:false,powerPreference:'high-performance'});prog=null;if(!gl)return;
  glSetup();
  c.addEventListener('webglcontextlost',e=>{e.preventDefault();if(c!==cv)return;prog=conv=strip=own3=null;forgetTextures()});
  c.addEventListener('webglcontextrestored',()=>{if(c!==cv)return;glSetup();if(E===me)seek(N)});
}
openGL($('vcv'));
const lostGL=()=>!prog||gl.isContextLost();
/* after a graphics reset: let go of everything, wait for the browser to bring the graphics back, and otherwise start with a new canvas. The collage itself lives in S and is not touched */
async function recover(){
  tidy();clips.forEach(c=>c.reader.drop());for(let i=0;i<40&&lostGL();i++)await wait(100);
  if(lostGL()){const c=document.createElement('canvas');c.id='vcv';c.setAttribute('aria-label','Collage preview');c.hidden=cv.hidden;cv.replaceWith(c);forgetTextures();openGL(c);me.cv=c;if(E===me)swapCanvas(c)}
  await wait(800);
}
/* A 48 x 48 summary of a picture. mapGL reads the graphics chip's own pixels, so it does not lean on the browser calls it is used to check. */
const MN=48;
function mapper(W,H){ /* which rows to read, and what to do with each */
  const o=new Float32Array(MN*MN*3),n=Math.max(1,Math.floor(H/MN/4)),rows=[];for(let j=0;j<MN;j++)for(let q=0;q<4;q++)rows.push([Math.min(H-1,Math.floor(j*H/MN+(q+.5)*n)),j]);
  const add=(j,buf)=>{for(let i=0;i<MN;i++){const a=Math.floor(i*W/MN),b=Math.max(a+1,Math.floor((i+1)*W/MN));let r=0,g=0,l=0;for(let x=a;x<b;x++){r+=buf[x*4];g+=buf[x*4+1];l+=buf[x*4+2]}const k=(j*MN+i)*3;o[k]+=r/(b-a)/4;o[k+1]+=g/(b-a)/4;o[k+2]+=l/(b-a)/4}};
  return{o,rows,add};
}
function mapGL(W,H,topFirst){const m=mapper(W,H),buf=new Uint8Array(W*4);for(const[y,j]of m.rows){gl.readPixels(0,topFirst?y:H-1-y,W,1,gl.RGBA,gl.UNSIGNED_BYTE,buf);m.add(j,buf)}return m.o}
function map2D(f){
  const w=f.displayWidth,h=f.displayHeight,k=Math.max(MN*4,Math.min(768,w,h)),c=document.createElement('canvas');c.width=c.height=k;const x=c.getContext('2d',{alpha:false,willReadFrequently:true});x.imageSmoothingQuality='high';x.drawImage(f,0,0,k,k);
  const d=x.getImageData(0,0,k,k).data,o=new Float32Array(MN*MN*3),n=new Float32Array(MN*MN);for(let y=0;y<k;y++)for(let i=0;i<k;i++){const q=Math.floor(y*MN/k)*MN+Math.floor(i*MN/k),p=(y*k+i)*4;n[q]++;o[q*3]+=d[p];o[q*3+1]+=d[p+1];o[q*3+2]+=d[p+2]}
  for(let q=0;q<n.length;q++)for(let z=0;z<3;z++)o[q*3+z]/=n[q];return o;
}
/* A summary of 48 x 48 cannot see rows that slipped sideways in a smooth picture. This looks at five small spots pixel by pixel: `read(x,y,n)` gives the brightness there, and it has to have the same
   fine structure as the picture the browser itself draws. A steady difference in brightness is no fault here. */
function fine(f,read){
  const w=f.displayWidth,h=f.displayHeight,n=Math.min(64,w,h)&~1,c=document.createElement('canvas');c.width=c.height=n;const x=c.getContext('2d',{alpha:false,willReadFrequently:true});
  for(const[i,j]of[[.5,.5],[.08,.1],[.9,.12],[.1,.9],[.92,.88]]){
    const X=Math.floor((w-n)*i)&~1,Y=Math.floor((h-n)*j)&~1;x.drawImage(f,-X,-Y,w,h);const d=x.getImageData(0,0,n,n).data,b=read(X,Y,n),a=new Float32Array(n*n);let ma=0,mb=0,off=0,own=0;
    for(let k=0;k<a.length;k++){a[k]=.2126*d[k*4]+.7152*d[k*4+1]+.0722*d[k*4+2];ma+=a[k];mb+=b[k]}ma/=a.length;mb/=a.length;for(let k=0;k<a.length;k++){off+=Math.abs(a[k]-ma-b[k]+mb);own+=Math.abs(a[k]-ma)}
    off/=a.length;own/=a.length;if(off>1.2&&off>.3*own)return false;
  }return true;
}
/* the same five spots of a finished picture, taken from the graphics chip before it goes to the encoder, and looked for again in the coded one. A coded picture may have lost some of its fine grain, but what it has must lie in the same place */
const spotsOf=(W,H)=>{const n=Math.min(64,W,H)&~1;return[[.5,.5],[.08,.1],[.9,.12],[.1,.9],[.92,.88]].map(([i,j])=>({n,x:Math.floor((W-n)*i)&~1,y:Math.floor((H-n)*j)&~1,z:new Float32Array(n*n)}))};
function spotRow(s,y,row){for(let i=0;i<s.n;i++)s.z[(y-s.y)*s.n+i]=.2126*row[i*4]+.7152*row[i*4+1]+.0722*row[i*4+2]}
function torn(f,spots){
  let seen=0,wrong=0;const w=f.displayWidth,h=f.displayHeight,c=document.createElement('canvas');c.width=c.height=spots[0].n;const g=c.getContext('2d',{alpha:false,willReadFrequently:true});
  for(const s of spots){g.drawImage(f,-s.x,-s.y,w,h);const d=g.getImageData(0,0,s.n,s.n).data,N=s.z.length;let ma=0,mb=0,aa=0,bb=0,ab=0;for(let k=0;k<N;k++){ma+=s.z[k];mb+=.2126*d[k*4]+.7152*d[k*4+1]+.0722*d[k*4+2]}ma/=N;mb/=N;
    for(let k=0;k<N;k++){const a=s.z[k]-ma,b=.2126*d[k*4]+.7152*d[k*4+1]+.0722*d[k*4+2]-mb;aa+=a*a;bb+=b*b;ab+=a*b}aa/=N;bb/=N;ab/=N;if(aa<4||bb<.25*aa)continue;seen++;if(ab<.3*Math.sqrt(aa*bb))wrong++}
  return seen>0&&wrong*2>seen;
}
/* the same summary from the numbers a coded picture really holds (by the colour formula it names), so that the browser's own way of showing video cannot hide or invent a change of colour */
async function mapCoded(f){
  const seen=map2D(f);try{
    const w=f.codedWidth,h=f.codedHeight,v=f.visibleRect,two=f.format==='NV12';if(!two&&f.format!=='I420')return seen;
    const b=new Uint8Array(f.allocationSize()),L=await f.copyTo(b),full=!!f.colorSpace?.fullRange,W=v?.width||w,H=v?.height||h,o=new Float32Array(MN*MN*3),k=6,[kr,gu,gr,kb]=yuvOf(f.colorSpace?.matrix);
    for(let j=0;j<MN;j++)for(let i=0;i<MN;i++){let y=0,u=0,r=0,n=0;for(let a=0;a<k;a++)for(let q=0;q<k;q++){const X=Math.min(W-1,Math.floor((i+(q+.5)/k)*W/MN))&~1,Y=Math.min(H-1,Math.floor((j+(a+.5)/k)*H/MN))&~1,p=L[0].offset+Y*L[0].stride+X;y+=(b[p]+b[p+1]+b[p+L[0].stride]+b[p+L[0].stride+1])/4;const c=Y/2*L[1].stride+(two?X:X/2);u+=b[L[1].offset+c];r+=two?b[L[1].offset+c+1]:b[L[2].offset+Y/2*L[2].stride+X/2];n++}
      y/=n;u=u/n-128;r=r/n-128;if(!full){y=(y-16)*255/219;u*=255/224;r*=255/224}const g=(j*MN+i)*3;o[g]=clamp(y+kr*r,0,255);o[g+1]=clamp(y-gu*u-gr*r,0,255);o[g+2]=clamp(y+kb*u,0,255)}
    const spot=(x,y,n)=>{const z=new Float32Array(n*n);for(let q=0;q<n;q++)for(let i=0;i<n;i++)z[q*n+i]=(b[L[0].offset+(y+q)*L[0].stride+x+i]-(full?0:16))*(full?1:255/219);return z};
    if(differs(seen,o)||!fine(f,spot))return seen;o.sure=true;return o; /* a browser that hands the numbers over in another order than it says: go by what it shows */
  }catch(e){return seen}
}
/* same picture, the right way up? 0 = fine, otherwise how far apart */
/* how far the colours moved as a whole, in steps of 0 to 255: the average shift of the dark and of the bright half of each of red, green and blue, the largest of the six */
const apart=(a,b)=>{let top=0;for(let z=0;z<3;z++){const v=[];for(let i=z;i<a.length;i+=3)v.push(a[i]);const mid=v.sort((x,y)=>x-y)[v.length>>1];for(const hi of[0,1]){let t=0,n=0;for(let i=z;i<a.length;i+=3)if((a[i]>mid)==hi){t+=b[i]-a[i];n++}if(n)top=Math.max(top,Math.abs(t/n))}}return top};
function differs(a,b,most=16){
  const d=(fx,fy)=>{let t=0;for(let y=0;y<MN;y++)for(let x=0;x<MN;x++)for(let z=0;z<3;z++)t+=Math.abs(a[(y*MN+x)*3+z]-b[((fy?MN-1-y:y)*MN+(fx?MN-1-x:x))*3+z]);return t/a.length};
  const s=d(0,0),turned=Math.min(d(1,0),d(0,1),d(1,1));return s>most||(s>2.5&&turned<s*.7)?Math.max(s,.1):0;
}
/* put one decoded frame on the graphics chip; the whole frame goes up and the shader cuts it, because Safari ignores crop areas given to its drawing calls */
let flat=null;
function upload(c,f,mip){
  c.mip=!!mip;c.full=c.still?f.displayWidth/c.w:1; /* c.full: how much of a photo's own size this copy has */
  if(!c.tex){c.tex=gl.createTexture();c.size=null}
  if(f.raw){putPlanes(c,f.raw);gl.bindTexture(gl.TEXTURE_2D,c.tex)}else{
  gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,c.tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
  const put=s=>{while(gl.getError());gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,s.still||s);if(gl.getError())throw Error('texture')};
  try{if(c.flat)throw 0;put(f)}catch(e){if(e&&c.tosdr)throw e;c.flat=true; /* a browser that cannot take video frames directly gets a picture of the same size */
    flat??=document.createElement('canvas');const w=f.displayWidth,h=f.displayHeight;if(flat.width!==w||flat.height!==h){flat.width=w;flat.height=h}
    flat.getContext('2d',{alpha:false}).drawImage(f.still||f,0,0,w,h);put(flat);
  }finally{f.close()}c.size=null}
  if(mip)gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,mip?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
}

/* ---------------- clips ---------------- */
/* How does this browser hand over the colours of a clip? A one-picture clip with eight known colours goes down each road, and the road that brings them back best is used for real clips. */
const roads={};
function roadFor(kind){return roads[kind]??=(async()=>{
  const list=kind==='sdr'?[[false,0],[true,0],['raw',0]]:[[false,0],[true,0],[false,1],[true,1],[false,5],[true,5]];let best={flat:false,tosdr:0,off:99};
  try{
    const c=await Media.open(new File([Uint8Array.from(atob(REF[kind]),x=>x.charCodeAt(0))],'ref.mp4')),rd=new Media.Reader(c),f=await rd.frame(0);if(!f)throw Error('no picture');c.w=256;c.h=128;
    const t=gl.createTexture(),fb=gl.createFramebuffer(),px=new Uint8Array(4);gl.bindTexture(gl.TEXTURE_2D,t);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,256,128,0,gl.RGBA,gl.UNSIGNED_BYTE,null);gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,t,0);
    try{for(const[flat,tosdr]of list){
      c.flat=flat===true;c.tosdr=0;gl.bindFramebuffer(gl.FRAMEBUFFER,null);if(flat==='raw'&&best.off<=1)break;
      try{upload(c,flat==='raw'?await planesOf(c,f.clone()):f.clone(),false)}catch(e){continue}if(c.flat!==(flat===true))continue;gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.viewport(0,0,256,128);gl.disable(gl.SCISSOR_TEST);gl.disable(gl.BLEND);
      c.tosdr=tosdr;drawCell([0,0,256,128],{z:1,ox:0,oy:0,rot:0,st:0,flip:false,adj:zeroAdj()},c,{H:128,up:true,y0:0,radius:0,short:128,exact:true});
      let off=0;REF.rgb.forEach((want,i)=>{gl.readPixels(i%4*64+32,(i>>2)*64+32,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);off+=(Math.abs(px[0]-want[0])+Math.abs(px[1]-want[1])+Math.abs(px[2]-want[2]))/24});
      if(off<best.off-.5)best={flat,tosdr,off};
    }}finally{f.close();rd.drop();gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.deleteFramebuffer(fb);gl.deleteTexture(t);if(c.tex)gl.deleteTexture(c.tex)}
  }catch(e){console.warn('colour check',e);delete roads[kind]} /* asked again for the next clip */
  return best;
})()}
const WHY={empty:'is empty',kind:'is not an MP4 or MOV video',broken:'is not complete, so it cannot be read',fragmented:'is a streamed MP4, which this app cannot read yet','no-video':'has no picture in it',decode:'could not be decoded on this device',read:'could not be read to the end'};
const explain=(e,name)=>`${name} ${e?.code==='codec'?`uses ${e.info} video, which this browser cannot open`:WHY[e?.code]||'could not be opened'}.`;
const spotGL=(x,y,n)=>{const p=new Uint8Array(n*n*4),z=new Float32Array(n*n);gl.readPixels(x,y,n,n,gl.RGBA,gl.UNSIGNED_BYTE,p);for(let i=0;i<z.length;i++)z[i]=.2126*p[i*4]+.7152*p[i*4+1]+.0722*p[i*4+2];return z};
async function importFile(file){
  const c=await Media.open(file);
  if(!(await VideoDecoder.isConfigSupported(c.config).catch(()=>({}))).supported)throw new Media.Problem('codec',c.codec==='h265'?'HEVC (H.265)':'this kind of H.264');
  c.id='c'+nextId++;c.name=file.name;c.on=-1;c.goal=0;c.reader=new Media.Reader(c);
  let f=null;for(let i=0;i<Math.min(c.n,5)&&!f;i++){f=await c.reader.frame(i);c.on=i}
  if(!f)throw new Media.Problem('decode');
  const w=f.displayWidth,h=f.displayHeight;[c.w,c.h]=c.rot%180?[h,w]:[w,h];
  const road=await roadFor(c.hdr?'hlg':'sdr');c.flat=road.flat===true;c.raw=road.flat==='raw';c.tosdr=road.tosdr&&c.pq?road.tosdr+1:road.tosdr;
  const spare=c.flat?null:f.clone(),seen=map2D(f);try{upload(c,c.raw?await planesOf(c,f):f,true)}catch(e){if(!c.raw||!spare)throw e;c.raw=false;upload(c,spare.clone(),true)}
  if(spare){ /* did the frame reach the graphics chip whole and upright? if not, this clip goes through a plain canvas */
    const fb=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,c.tex,0);
    const bad=!road.tosdr&&(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE||differs(seen,mapGL(w,h,true))||c.raw&&!fine(spare,spotGL));gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.deleteFramebuffer(fb);
    if(bad){if(c.raw){c.raw=false;upload(c,spare,true)}else{c.flat=true;upload(c,spare,true)}}else spare.close();
  }
  c.own=c.raw||!c.hdr&&await ownBytes(c,w,h);
  clips.set(c.id,c);return c;
}
/* can this clip's own bytes be read here, and do they give the same picture and colours as the way it is shown? Then they are used where it is copied at its own size */
async function ownBytes(c,w,h){
  const f=await c.reader.frame(c.on);if(!f)return false;const back=f.clone(),fb=gl.createFramebuffer(),look=fn=>{gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,c.tex,0);try{return gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE&&fn()}finally{gl.bindFramebuffer(gl.FRAMEBUFFER,null)}};let ok=false;
  try{const a=look(()=>mapGL(w,h,true));if(a){upload(c,await planesOf(c,f),false);ok=!!look(()=>{const b=mapGL(w,h,true);return!differs(a,b)&&apart(a,b)<=1&&fine(back,spotGL)})}}catch(e){}
  f.close();gl.deleteFramebuffer(fb);try{upload(c,back,true)}catch(e){back.close();throw e}finally{if(!c.raw)c.bytes=null}return ok;
}
const newCell=c=>({cid:c.id,a:c.pts[0],z:1,ox:0,oy:0,rot:0,st:0,flip:false,adj:zeroAdj()});
/* a photo beside clips: one picture that lasts as long as the video. Its pixels are made again for each use, at the size that use needs */
function stillReader(p,scale){return{frame:async()=>{const c=await p.draw(Math.min(1,typeof scale==='function'?scale():scale));return{still:c,displayWidth:c.width,displayHeight:c.height,close(){c.width=c.height=1}}},cost:()=>({n:1,key:0}),drop(){},ahead(){}}}
async function importStill(file){
  const s=await ENG.photo.still(file),c={id:'c'+nextId++,name:file.name,still:true,on:-1,goal:0,w:s.w,h:s.h,ow:s.ow,oh:s.oh,draw:s.draw,n:1,pts:[0],end:0,fps:0,rate:[1,1],rot:0,audio:null,bitrate:0};
  c.reader=stillReader(c,Math.min(1,2048/Math.max(c.w,c.h)));upload(c,await c.reader.frame(0),true);c.on=0;clips.set(c.id,c);return c;
}

/* ---------------- showing the right frame ---------------- */
function seek(n){const same=n===N;tuneN();if(same)n=N;const r=range();N=clamp(Math.round(n),r.lo,r.hi);S.cells.forEach(c=>{const p=clipOf(c);if(p){p.goal=idxAt(c,N);pump(p)}});renderBar();requestRender()}
async function pump(c){ /* one frame at a time per clip: a long jump first shows the nearest full picture, then the exact frame */
  if(c.busy||BUSY||PLAY)return;c.busy=true;
  try{while(c.on!==c.goal&&!BUSY&&!PLAY&&clips.has(c.id)){
    const g=c.goal,k=c.reader.cost(g);
    if(k.n>10&&k.key!==c.on&&k.key<g){const f=await frameOf(c,c.reader,k.key);if(f&&prog){upload(c,f,true);c.on=k.key;requestRender()}else f?.close();if(c.goal!==g)continue}
    const f=await frameOf(c,c.reader,g);if(f&&prog)upload(c,f,true);else f?.close();c.on=g;requestRender();
  }}catch(e){console.error(e);c.on=c.goal;toast(explain(e,c.name),6000)}finally{c.busy=false;setTimeout(()=>{if(!BUSY&&!PLAY&&E===me)requestRender()},150)} /* drawn once more: WebKit can leave the last drawing after a graphics reset unshown */
}
const settled=async()=>{while([...clips.values()].some(c=>c.busy))await wait(5)};

/* ---------------- playing ---------------- */
let PLAY=null,actx=null;
const sounding=()=>{const has=S.cells.filter(c=>clipOf(c)?.audio);if(S.sound==='off'||!has.length)return[];if(S.sound==='mix')return has;return[has.find(c=>c.cid===S.sound)||has[0]]};
function pcmOf(c){return c.pcm??=Media.pcm(c,new OfflineAudioContext(2,1,48000)).catch(e=>{console.error(e);return null})}
async function play(){
  if(PLAY||BUSY||!S.cells.length)return;const r=range();let n=N>=r.b||N<r.a?r.a:N;
  try{actx??=new(window.AudioContext||window.webkitAudioContext)();actx.resume?.()}catch(e){}
  const me=PLAY={src:[]};$('playIc').setAttribute('d','M6 4h4v16H6zM14 4h4v16h-4z');$('playBtn').setAttribute('aria-label','Pause');
  await settled();const f=fpsOut();let t0=performance.now()-(n-r.a)/f*1000;
  const hush=()=>{for(const s of me.src)try{s.stop()}catch(e){}me.src=[]};
  const sing=async()=>{if(!actx)return;const mine=me.tag={};for(const c of sounding()){const s=await pcmOf(clipOf(c));if(!s||PLAY!==me||me.tag!==mine)continue;
    const src=actx.createBufferSource(),g=actx.createGain();src.buffer=s.buffer;g.gain.value=sounding().length>1?.7:1;src.connect(g).connect(actx.destination);
    const now=(performance.now()-t0)/1000+r.a/f+c.a-s.at,left=(r.b+1)/f+c.a-s.at-now;if(left>0)src.start(actx.currentTime+Math.max(0,-now),Math.max(0,now),Math.max(0,left+Math.min(0,now)));me.src.push(src)}};
  sing();
  while(PLAY===me){
    n=r.a+Math.floor((performance.now()-t0)*f/1000);
    if(n>r.b){n=r.a;t0=performance.now();hush();sing()} /* loops */
    try{await Promise.all(S.cells.map(async c=>{const p=clipOf(c),d=idxAt(c,n);if(p.on===d)return;const fr=await frameOf(p,p.reader,d);if(fr&&prog)upload(p,fr,false);else fr?.close();p.on=d;p.goal=d;p.reader.ahead(3)}))}catch(e){console.error(e);break}
    if(PLAY!==me)break;N=n;render();renderBar();
    const late=(performance.now()-t0)*f/1000+r.a-n;if(late>f*.3){t0+=(late-1)/f*1000;hush();sing()} /* the device cannot keep up: play slower, never skip out of step */
    await new Promise(q=>requestAnimationFrame(q));
  }
  hush();if(PLAY===me)PLAY=null;$('playIc').setAttribute('d','M7 4l13 8-13 8z');$('playBtn').setAttribute('aria-label','Play');me.done=true;
  if(!BUSY){seek(N);renderSync()}
}
function pause(){const p=PLAY;PLAY=null;return p}
async function stopAll(){const p=pause();while(p&&!p.done)await wait(5)}

/* ---------------- drawing ---------------- */
function drawCell(r,cell,p,o){
  const g=geom(cell,r,p),a=o.compare?ZERO:new Float32Array(ADJ.map(x=>cell.adj[x[0]]/100));let ix=p.w/2+cell.ox,iy=p.h/2+cell.oy;
  if(o.exact&&Math.abs(cell.st%90)<1e-9){ /* at real size, land every output pixel exactly on one source pixel, so nothing is blurred */
    g.c=Math.round(g.c);g.s=Math.round(g.s);
    if(ownSize(g.S,p)){g.S=1;const vx=.5-g.C[0],vy=.5-g.C[1],qx=ix+g.c*vx+g.s*vy,qy=iy-g.s*vx+g.c*vy;ix+=Math.round(qx-.5)+.5-qx;iy+=Math.round(qy-.5)+.5-qy;
      if(!p.still&&!(p.w%2||p.h%2)){ /* and every group of four pixels that shares a colour value on one group of the clip: a crop that starts on an odd pixel moves by one, if there is a pixel to spare */
        const wx=Math.abs(g.c)*r[2]+Math.abs(g.s)*r[3],wy=Math.abs(g.s)*r[2]+Math.abs(g.c)*r[3],move=(v,a,size,w)=>Math.abs(Math.round(v+a)%2)===1?v:v-1-w/2>=-.01?v-1:v+1+w/2<=size+.01?v+1:v,ux=1-g.C[0],uy=1-g.C[1];
        ix=move(ix,g.c*ux+g.s*uy,p.w,wx);iy=move(iy,-g.s*ux+g.c*uy,p.h,wy);
      }}
  }
  /* finished pictures: a clip at its own size is copied pixel by pixel, any other size goes through the sharp filter; the quick way is for the screen */
  const own=o.exact&&g.S===1&&Math.abs(cell.st%90)<1e-9,lod=o.exact&&p.mip?Math.max(0,Math.floor(Math.log2(1/g.S))):0,k=o.exact?own&&(!p.still||p.full===1)?-1:Math.max(1,(p.still?p.full||1:1)/g.S/2**lod):0;
  const kind=shade(Math.sign(k),p.tosdr||0,a.every(v=>v===0)?1:0);if(!kind)throw Error('drawing program');const U=kind.U;gl.useProgram(kind.p);gl.uniform1i(U.u_tex,0);gl.uniform1i(U.u_up,o.up?1:0);gl.uniform1f(U.u_y0,o.y0||0);
  gl.uniform1f(U.u_H,o.H);gl.uniform1i(U.u_turn,(p.rot||0)/90);
  gl.uniform4f(U.u_cell,r[0],r[1],r[2],r[3]);gl.uniform1f(U.u_radius,Math.min(o.radius,r[2]/2,r[3]/2));
  gl.uniform2f(U.u_center,g.C[0],g.C[1]);gl.uniform2f(U.u_rs,g.c/g.S,g.s/g.S);gl.uniform2f(U.u_imgPt,ix,iy);gl.uniform2f(U.u_imgSize,p.w,p.h);
  gl.uniform1f(U.u_flip,!!cell.flip!==!!p.mir?1:0);gl.uniform1f(U.u_invS,1/g.S);gl.uniform1f(U.u_sharpR,Math.max(.75,o.short/1200));gl.uniform1f(U.u_clarR,.02*Math.min(r[2],r[3]));
  gl.uniform1f(U.u_k,k);gl.uniform1i(U.u_lod,lod);gl.uniform1fv(U.u_a,a);
  gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,p.tex);gl.drawArrays(gl.TRIANGLES,0,3);
}
function paint(W,H,exact,up,part){ /* part {y,h}: only these rows of the picture, for the low-memory way */
  const y0=part?part.y:0,h=part?part.h:H;L=layout(W,H,exact);gl.viewport(0,0,W,h);
  const[r,g,b]=hex(S.bg);gl.disable(gl.SCISSOR_TEST);gl.clearColor(r,g,b,1);gl.clear(gl.COLOR_BUFFER_BIT);
  gl.useProgram(prog);gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ZERO,gl.ONE);gl.enable(gl.SCISSOR_TEST);
  S.cells.forEach((c,i)=>{const p=clipOf(c),rc=L.rects[i];if(!p||!p.tex||!rc||rc[1]>y0+h||rc[1]+rc[3]<y0-1)return;
    gl.scissor(Math.floor(rc[0]),Math.floor(up?rc[1]:H-rc[1]-rc[3])-y0,Math.ceil(rc[2])+1,Math.ceil(rc[3])+1);
    drawCell(rc,c,p,{H,up,y0,radius:L.radius,short:Math.min(W,H),compare:!exact&&compare&&i===sel,exact})});
  gl.disable(gl.SCISSOR_TEST);
}

/* ---------------- panels ---------------- */
const about=c=>c.still?`${c.ow}×${c.oh} · photo`:`${c.w}×${c.h} · ${+(c.rate[0]/c.rate[1]).toFixed(2)} fps · ${c.codec==='h265'?'HEVC':'H.264'}${c.hdr?' HDR':''}`;
const sizeLine=()=>{const[w,h]=fullSize(),t=S.cells.map((c,i)=>{const x=cutText(i,w,h);return x&&cutOff(i,w,h).px>2||x&&S.cells[i].st%90?`${nameOf(i)}: ${x}.`:''}).filter(Boolean);
  return `<p class="sub">Full detail needs ${w} × ${h}. ${t.length?t.join(' ')+(S.ratio==='fit'?' A zoomed or tilted clip always loses its edges. Tap the clip, then Reset, to see all of it.':' Whole clips under Ratio keeps everything.'):'Every clip shows its whole picture.'}</p>`};
/* the three tools only videos have; everything else is drawn by core.js */
function panel(P){
  if(tab==='sync'){
    P.innerHTML='<p class="sub">Slide each clip to the moment you want. The frames you see together now stay together.</p>'+S.cells.map((c,i)=>{const p=clipOf(c);if(p.still)return `<div class="sync"><div class="l"><b>${i+1}</b><span>${about(p)}</span><span>Stands still</span></div></div>`;return `<div class="sync"><div class="l"><b>${i+1}</b><span>${about(p)}</span><span data-lab="${i}"></span></div><div class="c"><button class="ic" data-s="${i}" data-d="-1" aria-label="Clip ${i+1} back one frame">‹</button><input type="range" min="0" max="${p.n-1}" step="1" data-sync="${i}" aria-label="Clip ${i+1} moment"><button class="ic" data-s="${i}" data-d="1" aria-label="Clip ${i+1} forward one frame">›</button></div></div>`}).join('');renderSync();
  }else if(tab==='trim'){
    const r=range(),f=fpsOut();
    P.innerHTML=`<div class="chips"><button class="chip${S.len==='overlap'?' on':''}" data-len="overlap">While all clips play</button><button class="chip${S.len==='full'?' on':''}" data-len="full">Longest clip</button></div>
    <p class="sub">${S.len==='full'?'A clip that has not started or has ended holds its first or last picture.':'Starts when the last clip has started and ends when the first one ends.'}</p>
    <div class="row"><button data-tr="a">Start here</button><button data-tr="b">End here</button><button data-tr="x"${S.t0==null&&S.t1==null?' disabled':''}>Use all</button></div><p class="sub">Saved length: ${clock((r.b-r.a+1)/f)} · ${r.b-r.a+1} frames at ${+f.toFixed(2)} fps</p>`;
  }else if(tab==='sound'){
    const has=S.cells.map((c,i)=>[c,i]).filter(([c])=>clipOf(c).audio),on=sounding(),odd=S.cells.map((c,i)=>clipOf(c).soundOdd?`Clip ${i+1}'s sound is ${clipOf(c).soundOdd}, which this app cannot copy.`:'').join(' ');
    P.innerHTML=has.length?`<div class="chips">${has.map(([c,i])=>`<button class="chip${on.length===1&&S.sound!=='mix'&&on[0]===c?' on':''}" data-snd="${c.cid}">Clip ${i+1}</button>`).join('')}${has.length>1?`<button class="chip${S.sound==='mix'?' on':''}" data-snd="mix"${AAC?'':' disabled'}>All mixed</button>`:''}<button class="chip${S.sound==='off'?' on':''}" data-snd="off">No sound</button></div><p class="sub">${S.sound==='mix'?'The clips are mixed at their own loudness and encoded again as AAC, 256 kbps.':S.sound==='off'?'The video will be silent.':'This clip’s sound is copied as it is, without encoding it again.'}${has.length>1&&!AAC?' This browser cannot mix sound.':''} ${odd}</p>`:`<p class="msg">${odd.trim()||'These clips have no sound.'}</p>`;
  }else return false;
  return true;
}
function renderSync(){ /* labels and sliders follow the frame on screen */
  if(tab!=='sync'||!S.cells.length)return;
  S.cells.forEach((c,i)=>{const p=clipOf(c),d=idxAt(c,N),r=document.querySelector(`[data-sync="${i}"]`),l=document.querySelector(`[data-lab="${i}"]`);if(!r||!l)return;if(+r.value!==d)r.value=d;l.textContent=`${clock(p.pts[d]-p.pts[0])} · frame ${d+1}`});
}
function renderBar(){
  if(!S.cells.length)return;tuneN();const r=range(),m=$('mast'),t=tab==='trim',lo=t?r.lo:r.a,hi=t?r.hi:r.b;if(!t&&!PLAY&&(N<lo||N>hi)&&!m.matches(':active'))N=clamp(N,r.lo,r.hi);
  m.min=lo;m.max=Math.max(hi,lo+1);if(+m.value!==N)m.value=N;$('mastT').textContent=clock((clamp(N,lo,hi)-lo)/fpsOut());renderSync();
}
$('mast').addEventListener('input',e=>{pause();seek(+e.target.value)});
$('playBtn').onclick=()=>PLAY?pause():play();
/* the step buttons repeat while held */
let rep=0;
function step(b){pause();if(b.dataset.m)seek(N+ +b.dataset.m);else{const i=+b.dataset.s;setSync(i,idxAt(S.cells[i],N)+ +b.dataset.d);seek(0)}}
document.addEventListener('pointerdown',e=>{const b=e.target.closest?.('[data-m],[data-s]');if(!b||BUSY)return;step(b);clearInterval(rep);const t=Date.now();rep=setInterval(()=>{if(Date.now()-t>380&&b.isConnected)step(b)},70)});
for(const t of ['pointerup','pointercancel'])document.addEventListener(t,()=>{if(rep){clearInterval(rep);rep=0;commit()}});
document.addEventListener('contextmenu',e=>{if(E===me&&e.target.closest?.('[data-m],[data-s],#frame'))e.preventDefault()});
document.addEventListener('keydown',e=>{const b=e.target.closest?.('[data-m],[data-s]');if(b&&(e.key==='Enter'||e.key===' ')){e.preventDefault();step(b);commit()}});

/* ---------------- making the video ---------------- */
/* Encoding once more always costs something, so the file gets far more bits than the clips had: enough that the new loss stays below what the first recording lost.
   Counted per clip (what is seen of it), and never less than a floor for the size, which is what decides for clips that were small or thrifty. */
const RATE={h264:{h264:2.2,h265:3.4,floor:.24,cap:300e6},h265:{h264:1.6,h265:2.4,floor:.16,cap:240e6}};
function bitrateFor(W,H,fps,kind){
  const rs=layout(W,H).rects,q=RATE[kind];let src=0;S.cells.forEach((c,i)=>{const p=clipOf(c),r=rs[i],g=geom(c,r,p),seen=Math.min(1,r[2]*r[3]/(g.S*g.S*p.w*p.h));src+=p.bitrate*seen*q[p.codec==='h265'?'h265':'h264']});
  return Math.round((vc.rate||1)*clamp(Math.max(src,W*H*Math.pow(fps/30,.7)*30*q.floor),4e6,q.cap));
}
/* Ways to hand the finished picture to the encoder. Safari cannot always make a video frame straight from a WebGL canvas
   ("Canvas has no frame", WebKit bug 255988), and WebKit on Linux makes it upside down. So the picture can also go through an ordinary
   canvas, or as plain pixels, which needs no canvas at all. Whatever is used, the first encoded picture is decoded and compared. */
const SAFARI=/AppleWebKit/.test(navigator.userAgent)&&!/Chrome|Chromium|Android/.test(navigator.userAgent);
const PROVEN=3840*4320,big=(W,H)=>W*H>PROVEN; /* the largest picture seen to finish on a real iPhone the ordinary way */
/* 'planes' is the low-memory way: the picture is drawn in strips and only its video bytes are kept, 1.5 per pixel, in place of several whole pictures at 4 per pixel */
const waysFor=(W,H,lv)=>vc.ways||(lv||SAFARI&&big(W,H)?['planes','copy','pixels','direct','direct flipped']:SAFARI?['planes','copy','pixels','direct','direct flipped']:['direct','planes','copy','pixels','direct flipped']);
const levelFor=(W,H)=>vc.level??(SAFARI&&big(W,H)?1:0);
let way='',mid=null,raw=null,nv=null;const wayAt=new Map(); /* the way that passed the trial, by codec and size */
const msg=e=>String(e?.info||e?.message||e||'').slice(0,120);
/* the page's own canvas: as large as the picture when it carries the picture, tiny when it does not */
function room(how,W,H){if(how==='planes')W=H=16;if(cv.width!==W||cv.height!==H){cv.width=W;cv.height=H}if(gl.drawingBufferWidth!==W||gl.drawingBufferHeight!==H)throw lostGL()?new Media.Problem('graphics'):new Media.Problem('canvas')}
function getStrip(W,H,lv){
  if(strip?.W===W&&strip.H===H&&strip.lv===lv)return strip;dropStrip();conv??=program(FS2);if(!conv)throw Error('strip program');for(const n of['u_src','u_w','u_uv'])CU[n]=gl.getUniformLocation(conv,n);
  const w4=Math.ceil(W/4),h=Math.min(H,Math.max(64,Math.floor((lv>1?2.1e6:4.2e6)/W/2)*2)),make=(w,h)=>{const t=gl.createTexture();gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,t);gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA8,w,h);for(const f of[gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER])gl.texParameteri(gl.TEXTURE_2D,f,gl.NEAREST);
    const fb=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,t,0);const ok=gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE;gl.bindFramebuffer(gl.FRAMEBUFFER,null);if(!ok)throw Error('strip');return{t,fb}};
  strip={W,H,lv,h,w4,stride:w4*4,rgb:make(W,h),out:make(w4,h)};return strip;
}
function dropStrip(){if(strip&&!lostGL())for(const x of[strip.rgb,strip.out]){gl.deleteTexture(x.t);gl.deleteFramebuffer(x.fb)}strip=null}
const drawMark=(m,y0)=>{gl.enable(gl.SCISSOR_TEST);gl.scissor(m[0],m[1]-y0,m[2],m[3]);gl.clearColor(m[4],m[5],m[6],1);gl.clear(gl.COLOR_BUFFER_BIT);gl.disable(gl.SCISSOR_TEST)};
function planes(W,H,at,lv){
  const s=getStrip(W,H,lv),size=s.stride*H*3/2,m=at.map?mapper(W,H):null,row=m&&new Uint8Array(W*4),spots=m&&spotsOf(W,H);if(nv?.length!==size)nv=new Uint8Array(size);while(gl.getError()&&!gl.isContextLost());
  for(let y=0;y<H;y+=s.h){
    const h=Math.min(s.h,H-y);gl.bindFramebuffer(gl.FRAMEBUFFER,s.rgb.fb);paint(W,H,true,true,{y,h});if(at.mark)drawMark(at.mark,y);
    if(m)for(const[r,j]of m.rows)if(r>=y&&r<y+h){gl.readPixels(0,r-y,W,1,gl.RGBA,gl.UNSIGNED_BYTE,row);m.add(j,row)}
    if(m)for(const q of spots)for(let r=Math.max(y,q.y);r<Math.min(y+h,q.y+q.n);r++){gl.readPixels(q.x,r-y,q.n,1,gl.RGBA,gl.UNSIGNED_BYTE,row);spotRow(q,r,row)}
    gl.bindFramebuffer(gl.FRAMEBUFFER,s.out.fb);gl.useProgram(conv);gl.disable(gl.BLEND);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,s.rgb.t);gl.uniform1i(CU.u_src,0);gl.uniform1i(CU.u_w,W);
    gl.uniform1i(CU.u_uv,0);gl.viewport(0,0,s.w4,h);gl.drawArrays(gl.TRIANGLES,0,3);gl.readPixels(0,0,s.w4,h,gl.RGBA,gl.UNSIGNED_BYTE,nv,y*s.stride);
    gl.uniform1i(CU.u_uv,1);gl.viewport(0,0,s.w4,h/2);gl.drawArrays(gl.TRIANGLES,0,3);gl.readPixels(0,0,s.w4,h/2,gl.RGBA,gl.UNSIGNED_BYTE,nv,s.stride*H+y/2*s.stride);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER,null);if(gl.getError()||gl.isContextLost())throw Error('strips could not be read');
  const o={timestamp:at.t,duration:at.d,format:'NV12',codedWidth:W,codedHeight:H,colorSpace:{primaries:'bt709',transfer:'bt709',matrix:'bt709',fullRange:false}};
  /* rows without the filler at their end: not every browser reads rows of another length than it expects */
  let b=nv;if(s.stride!==W){for(let y=1;y<H*3/2;y++)nv.copyWithin(y*W,y*s.stride,y*s.stride+W);b=nv.subarray(0,W*H*3/2)}
  return{f:new VideoFrame(b,o),map:m&&Object.assign(m.o,{spots})};
}
function handOver(W,H,how,at,lv){ /* the collage, painted now, as one video frame; everything happens in one go, before the browser can clear the canvas */
  if(how==='planes')return planes(W,H,at,lv);
  const up=how==='pixels'||how==='direct flipped';paint(W,H,true,up);if(at.mark)drawMark(at.mark,0);
  const map=at.map?mapGL(W,H,up):null;if(map){const row=new Uint8Array(256);map.spots=spotsOf(W,H);for(const q of map.spots)for(let r=q.y;r<q.y+q.n;r++){gl.readPixels(q.x,up?r:H-1-r,q.n,1,gl.RGBA,gl.UNSIGNED_BYTE,row);spotRow(q,r,row)}}
  const t={timestamp:at.t,duration:at.d};let f;
  if(how==='copy'){
    if(!mid||mid.width!==W||mid.height!==H){mid??=document.createElement('canvas');mid.width=W;mid.height=H}
    const g=mid.getContext('2d',{alpha:false});if(!g)throw Error('no 2D canvas');g.drawImage(cv,0,0);f=new VideoFrame(mid,t);
  }else if(how==='pixels'){
    if(raw?.length!==W*H*4)raw=new Uint8Array(W*H*4);while(gl.getError());gl.readPixels(0,0,W,H,gl.RGBA,gl.UNSIGNED_BYTE,raw);if(gl.getError())throw Error('pixels could not be read');
    f=new VideoFrame(raw,{...t,format:'RGBX',codedWidth:W,codedHeight:H,colorSpace:{primaries:'bt709',transfer:'iec61966-2-1',matrix:'rgb',fullRange:true}});
  }else f=new VideoFrame(cv,t);
  return{f,map};
}
const tidy=()=>{if(mid){mid.width=mid.height=1;mid=null}raw=nv=null;dropStrip();if(cv.width>16&&BUSY)cv.width=cv.height=16};
/* Before the next picture is made: how many may still be on their way. Large pictures go one at a time; `held` grows only when this encoder wants more before it answers */
function pacer(enc,W,H,lv,done,check){
  const few=lv?0:SAFARI&&W*H>8.4e6?1:3;let held=1;
  return async sent=>{while(enc.encodeQueueSize>few){check();await wait(2)}if(!lv)return;for(let t=performance.now();sent-done()>held;){check();if(performance.now()-t>250){held++;t=performance.now()}await wait(2)}};
}
/* The trial before saving: a dozen real pictures of this collage, at the real size, down the real path, and the first one is looked at again.
   It answers false only when the encoder or the picture is really wrong, and notes why. */
const tried=new Map(),why=new Map(),shaky=new Set();let trials=Promise.resolve();
function trial(cfg){const r=trials.then(()=>trialNow(cfg));trials=r.catch(()=>{});return r}
const trialId=c=>[c.codec,c.width,c.height,Math.round(c.framerate),Math.round(c.bitrate/1e6)].join(),gave=new Map(); /* gave: bits a second that came out of a trial */
async function trialNow(cfg){
  const id=trialId(cfg);if(tried.has(id))return tried.get(id);if($('vsheet').hidden)return false;
  const W=cfg.width,H=cfg.height,name=(cfg.kind||(cfg.codec[0]==='a'?'H.264':'HEVC'))+' '+cfg.codec.split('.').slice(1).join('.');let ok=false,note='';
  try{
    if(!(await VideoEncoder.isConfigSupported(cfg)).supported)note='not offered';
    else{
      const lv=levelFor(W,H),list=waysFor(W,H,lv);let best=null; /* the first way whose picture comes back with the right colours; if none is that close, the closest. Each size is looked at afresh, a colour that could only be judged by the browser's own drawing has to be clearly better to win, and a very large picture takes the first that works, because the others need far more memory */
      for(const w of list){
        if(best&&/^direct/.test(w))break;const r=await trialWay(cfg,W,H,w,lv);if($('vsheet').hidden)return false;
        if(r.ok&&(!best||r.off<best.off-(r.sure&&best.sure?.3:1.5))){best={w,off:r.off,sure:r.sure};gave.set(id,r.rate);if(r.off<=1.5||lv)break}else if(!r.ok){note+=(note?', ':'')+w+': '+r.note;if(r.stall||lostGL())break}
      }
      if(best){ok=true;way=best.w;wayAt.set(cfg.codec+W+'×'+H,way);note=way+', colour '+best.off.toFixed(1)}
      if(lostGL()){shaky.add(id);await recover()}
    }
  }catch(e){note+=(note?', ':'')+msg(e)}
  tidy();why.set(name+' '+W+'×'+H,ok?'works, '+note:note);tried.set(id,ok);return ok;
}
async function trialWay(cfg,W,H,how,lv){
  let enc=null,got=0,bytes=0,bad=null,first=null,conf=null,ref=null;const fail=(note,stall)=>({ok:false,note,stall});
  try{
    room(how,W,H);enc=new VideoEncoder({error:e=>{bad=e},output:(c,m)=>{got++;bytes+=c.byteLength;const d=m?.decoderConfig;if(d?.description)conf??=bytesOf(d.description);if(!first){first=new Uint8Array(c.byteLength);c.copyTo(first)}}});enc.configure(cfg);const pace=pacer(enc,W,H,lv,()=>got,()=>{if(bad)throw bad;if(lostGL())throw Error('graphics were reset')});
    for(let i=0;i<12&&!bad;i++){
      if(!prog||gl.isContextLost())return fail('graphics were reset');
      const x=handOver(W,H,how,{t:Math.round(i*1e6/cfg.framerate),d:Math.round(1e6/cfg.framerate),map:!i,mark:i&&[Math.floor(i*W/14),Math.floor(H/3),Math.floor(W/6),Math.floor(H/3),i/12,.5,1-i/12]},lv);
      ref??=x.map;try{enc.encode(x.f,{keyFrame:!i})}finally{x.f.close()}await wait(0);if(lv)await pace(i+1);
    }
    let done=false;const end=enc.flush().then(()=>{done=true},e=>{bad??=e});for(let t=0,seen=-1;!done&&!bad&&t<60;t++){await Promise.race([end,wait(250)]);if(got!==seen){seen=got;t=0}}
    if(bad)return fail(msg(bad));if(!done)return fail('no answer',true);if(got!==12||!conf)return fail(got+' of 12 pictures');
    const m=await firstLook(cfg,conf,first,ref);if(!m)return fail('its picture could not be opened');const d=m.torn?98:differs(ref,m);return d?fail('wrong picture '+d.toFixed(0)):{ok:true,sure:!!m.sure,off:apart(ref,m),rate:bytes*8*cfg.framerate/12};
  }catch(e){return fail(msg(e))}finally{if(enc&&enc.state!=='closed')try{enc.close()}catch(e){}}
}
const bytesOf=d=>new Uint8Array(ArrayBuffer.isView(d)?d.buffer.slice(d.byteOffset,d.byteOffset+d.byteLength):d.slice(0));
/* Sizes that ran out of memory while this sheet is open are not offered again. */
const ranOut=new Set(),OWN=['cancelled','space','sound','read','way','handover','check','count'];
async function make(W,H,cfg,io){
  const log=[],note=e=>`${e?.at?.step||'start'}, frame ${e?.at?.shot||0}: ${typeof e?.code==='string'?e.code:msg(e)}`;let lv=levelFor(W,H),again=false,list=waysFor(W,H,lv);const w=wayAt.get(cfg.codec+W+'×'+H);if(w&&list.includes(w))list.unshift(...list.splice(list.indexOf(w),1));
  vc.plain=false;for(way=list.shift();;)try{return await makeOnce(W,H,cfg,io,lv)}catch(e){
    if((e?.code==='lead'||e?.code==='way')&&!vc.plain){vc.plain=true;log.push(way+' without a run-up');continue} /* an encoder that will not begin afresh after the copies: the same way without them */
    if(e?.code==='way'&&list.length){log.push(way+': '+e.info);way=list.shift();vc.plain=false;continue}
    /* the graphics chip, a decoder or the encoder gave up: usually memory. Once, by itself, start over with the least this page can do with */
    if(!again&&!OWN.includes(e?.code)&&(lostGL()||W*H>4e6)){again=true;log.push('1st try '+way+' '+note(e));console.warn('starting again with less memory',e);lv=2;list=waysFor(W,H,2);way=list.shift();vc.plain=false;io.progress(0,'The device ran short of memory. Starting again with less…');await recover();if(io.cancelled())throw new Media.Problem('cancelled');continue}
    const x=e?.code==='way'?new Media.Problem('handover',e.info):e;if(!OWN.includes(x?.code))ranOut.add(W+'×'+H);if(x&&typeof x==='object')try{x.log=log;x.at??=e.at}catch(_){}if(lostGL())await recover();throw x;
  }finally{tidy()}
}
async function firstLook(cfg,conf,b,ref){
  let got=null,bad=null;const d=new VideoDecoder({output:f=>{if(got)f.close();else got=mapCoded(f).then(m=>{if(ref&&torn(f,ref.spots))m.torn=true;return m}).finally(()=>f.close())},error:e=>{bad=e}});
  try{d.configure({codec:cfg.codec,codedWidth:cfg.width,codedHeight:cfg.height,description:conf});d.decode(new EncodedVideoChunk({type:'key',timestamp:0,data:b}));await Promise.race([d.flush(),wait(8000)])}catch(e){bad??=e}finally{if(d.state!=='closed')d.close()}return got;
}
/* every clip keeps its own loudness; only where the sum would be cut off, all of it is turned down by the same amount */
function quiet(b){let top=0;for(let c=0;c<b.numberOfChannels;c++){const d=b.getChannelData(c);for(let i=0;i<d.length;i++){const v=Math.abs(d[i]);if(v>top)top=v}}if(top>.97)for(let c=0;c<b.numberOfChannels;c++){const d=b.getChannelData(c),k=.97/top;for(let i=0;i<d.length;i++)d[i]*=k}}
async function makeOnce(W,H,cfg,{progress,cancelled},lv){
  const r=range(),rate=rateOut(),scale=rate[1]===1001?rate[0]:rate[0]*Math.max(1,Math.round(1000/rate[1])),unit=Math.round(scale*rate[1]/rate[0]),fps=rate[0]/rate[1],total=r.b-r.a+1,us=k=>Math.round(k*1e6/fps);
  const cells=S.cells.map((c,i)=>({c,p:clipOf(c),near:lv<2&&clipOf(c).own&&!clipOf(c).tosdr&&Math.abs(c.st%90)<1e-9&&ownSize(geom(c,layout(W,H,true).rects[i],clipOf(c)).S,clipOf(c))&&vc.near!==false,rd:clipOf(c).still?stillReader(clipOf(c),()=>{const k=geom(c,layout(W,H,true).rects[i],clipOf(c)).S;return k<.5?k*2:1}):new Media.Reader(clipOf(c)),on:-1})),store=new Media.Store();let bad=null,conf=null,color=null,enc=null,lost=0,done=0,lock=null;let first=null,looked=false,step='start',shot=0;const out=[],refs=[];let tone=null;const sync=clamp(0,r.a,r.b)-r.a;
  const v={kind:'video',w:W,h:H,scale,dur:[],pts:[],key:[],size:[],at:[]};
  try{
    try{lock=await navigator.wakeLock?.request('screen')}catch(e){}
    clips.forEach(c=>{c.reader.drop();if(lv&&c.tex&&!lostGL()){gl.deleteTexture(c.tex);c.tex=null}});if(lv)for(const x of cells)x.rd.lean=true; /* the preview's decoders and pictures are not needed now */
    /* An encoder starts careful and needs a moment to find out how good the pictures may be, so the first ones would be the worst. It gets the first picture a few times before the video begins; those copies are thrown away. */
    const lead=vc.plain?0:vc.lead??(lv>1?4:12);
    /* sound first: it is small, and a problem with it should show up before the long part */
    let snd=null;const from=c=>c.a+r.a/fps,secs=total/fps,who=sounding();
    step='sound';if(who.length&&S.sound!=='mix'){const c=who[0],p=clipOf(c),k=Media.packets(p,from(c),from(c)+secs);if(k){const A=p.audio;snd={entry:Media.audioEntry(A.rate,A.ch,A.esds),scale:A.scale,...k,dur:A.dur.slice(k.first,k.last+1),size:A.size.slice(k.first,k.last+1),time:A.pts.slice(k.first,k.last+1).map(t=>t-from(c)),data:i=>p.file.slice(A.at[k.first+i],A.at[k.first+i]+A.size[k.first+i]).arrayBuffer()}}}
    else if(who.length){progress(0,'Mixing the sound…');const x=new OfflineAudioContext(2,Math.ceil(secs*48000),48000);for(const c of who){const s=await pcmOf(clipOf(c));if(!s)throw new Media.Problem('sound');const b=x.createBufferSource(),g=x.createGain();b.buffer=s.buffer;g.gain.value=1;b.connect(g).connect(x.destination);const o=from(c)-s.at;b.start(Math.max(0,-o),Math.max(0,o))}
      const d=await Media.delay(),mixed=await x.startRendering();quiet(mixed);const a=await Media.aac(mixed);snd={...Media.aacTrack(a),skip:d,delay:0,length:Math.min(secs,a.out.length*1024/48000-d/48000),size:a.out.map(b=>b.length),time:a.out.map((_,i)=>(i*1024-d)/48000),data:i=>a.out[i]}}
    if(snd){snd.kind='audio';snd.comp=null;snd.key=snd.dur.map(()=>true);snd.at=[]}
    if(W*H*fps>0&&cfg.bitrate/8*secs>48e6)await store.disk();
    const soundUntil=async t=>{while(snd&&snd.at.length<snd.size.length&&snd.time[snd.at.length]<=t)snd.at.push(store.put(new Uint8Array(await snd.data(snd.at.length))))};
    const drain=async()=>{while(out.length){const c=out.shift();await soundUntil(c.pts/fps);v.at.push(store.put(c.b));v.size.push(c.b.length);v.key.push(c.key);v.pts.push(c.pts)}if(store.file)await store.io};
    enc=new VideoEncoder({error:e=>{bad??=e},output:(c,m)=>{const d=m?.decoderConfig;if(d?.description)conf=bytesOf(d.description);if(d?.colorSpace)color??=d.colorSpace;done++;const pts=Math.round(c.timestamp*fps/1e6)-lead;if(pts<0)return;if(!pts&&c.type!=='key')bad??=new Media.Problem('lead');const b=new Uint8Array(c.byteLength);c.copyTo(b);if(!first)first=b;out.push({b,pts,key:c.type==='key'})}});
    enc.configure(cfg);
    room(way,W,H);
    let seen=0,when=performance.now();const check=()=>{if(bad)throw bad;if(cancelled())throw new Media.Problem('cancelled');if(vc.drop?.length&&done>=vc.drop[0]){vc.drop.shift();gl.getExtension('WEBGL_lose_context').loseContext()}if(lostGL())throw new Media.Problem('graphics');if(done!==seen){seen=done;when=performance.now()}};
    const look=async()=>{if(!first||!conf||looked)return;looked=true;const m=await firstLook(cfg,conf,first,refs[0].map),d=m?m.torn?98:differs(refs[0].map,m):99;if(d)throw new Media.Problem('way',d.toFixed(1));when=performance.now()},pace=pacer(enc,W,H,lv,()=>done,()=>{check();if(performance.now()-when>25000)throw new Media.Problem('stalled')});
    for(let k=0;k<total;k++){
      shot=k;step='decoding clips';const pull=async x=>{const d=idxAt(x.c,r.a+k);if(d===x.on)return null;x.on=d;const f=await frameOf(x.p,x.rd,d,x.near);if(!f)lost++;return f},put=(x,i,f)=>{if(f)upload(x.p,f,!x.p.still&&keeps(i,W,H)<.5)};
      if(lv)for(const[i,x]of cells.entries()){const f=await pull(x);try{check()}catch(e){f?.close();throw e}put(x,i,f)} /* one clip after another, nothing decoded in advance */
      else{const need=await Promise.all(cells.map(pull));check();cells.forEach((x,i)=>{put(x,i,need[i]);x.rd.ahead(3)})}
      step='handing over the picture';let x=null;const at={t:us(k+lead),d:us(1),map:k===0||k===sync};
      if(!k)for(let j=0;j<lead;j++){let w=null;try{w=handOver(W,H,way,{t:us(j),d:us(1)},lv)}catch(e){if(lostGL())throw new Media.Problem('graphics');throw new Media.Problem('way',msg(e))}enc.encode(w.f,{keyFrame:!j});w.f.close();await pace(j+1)}
      for(let n=0;!x;n++)try{x=handOver(W,H,way,at,lv)}catch(e){if(lostGL())throw new Media.Problem('graphics');if(!looked||n>4)throw new Media.Problem('way',msg(e));await wait(60)} /* a hiccup later on: the same way once more. Never another way in the middle, because one picture would have other colours than its neighbours */
      if(x.map)refs.push({k,map:x.map});const f=x.f;step='encoding';enc.encode(f,{keyFrame:k%Math.max(1,Math.round(fps))===0});f.close();
      await pace(lead+k+1);
      await look();
      if(out.length>(lv?0:8))await drain();if(k%4===0)progress(k/total,`Frame ${k+1} of ${total}`);
    }
    step='finishing';progress(1,'Finishing…');const end=enc.flush().then(()=>1,e=>{bad??=e});when=performance.now();while(!(await Promise.race([end,wait(200).then(()=>0)]))){check();if(performance.now()-when>25000)throw new Media.Problem('stalled')}check();await look(); /* a very short video may give its first picture only now */await drain();await soundUntil(Infinity);
    if(v.size.length!==total||!conf)throw new Media.Problem('count',v.size.length+' of '+total);
    /* coded order to shown order */
    const shift=Math.max(0,...v.pts.map((p,i)=>i-p));v.dur=v.pts.map(()=>unit);v.comp=v.pts.map((p,i)=>(p-i+shift)*unit);v.skip=shift*unit;v.delay=0;v.length=total/fps;v.entry=Media.videoEntry(cfg.kind,W,H,conf,{primaries:'bt709',transfer:'bt709',matrix:way!=='planes'&&/^(bt470bg|smpte170m|bt2020-ncl)$/.test(color?.matrix)?color.matrix:'bt709',fullRange:way!=='planes'&&!!color?.fullRange}); /* always said, also when the encoder is silent. The pixel values pass through unchanged, so they keep the meaning they have in ordinary video */
    step='writing the file';await store.close();const blob=Media.write(snd&&snd.at.length?[v,snd]:[v],store);
    /* open the finished file again and compare it with what was meant */
    step='checking the file';progress(1,'Checking the file…');if(enc.state!=='closed')enc.close();for(const x of cells)x.rd.drop();tidy();
    const chk=await Media.open(blob),rd=new Media.Reader(chk);if(chk.n!==total||Math.abs(chk.pts[total-1]-(total-1)/fps)>.002)throw new Media.Problem('check','frames '+chk.n);
    try{for(const q of refs){const f=await rd.frame(q.k);if(!f)throw new Media.Problem('check','no picture');const dim=[f.displayWidth,f.displayHeight],m=await mapCoded(f),off=torn(f,q.map.spots)?98:differs(q.map,m);f.close();if(m.sure)tone=Math.max(tone||0,apart(q.map,m));if(dim[0]!==W||dim[1]!==H)throw new Media.Problem('check','size '+dim);if(off)throw new Media.Problem('check','picture '+off.toFixed(1))}}finally{rd.drop()}
    return{blob,W,H,total,fps,secs,lost,tone,rate:v.size.reduce((a,b)=>a+b,0)*8/secs,sound:!!(snd&&snd.at.length),kind:cfg.kind,drop:()=>store.drop()};
  }catch(e){store.drop();if(e&&typeof e==='object')try{e.at={step,shot:shot+1,total}}catch(_){}throw e}
  finally{for(const x of cells){x.rd.drop();x.p.on=-1}if(enc&&enc.state!=='closed')try{enc.close()}catch(e){}try{lock?.release()}catch(e){}}
}

/* ---------------- save sheet ---------------- */
let AAC=false,Q=null,result=null,url=null;
Media.canAac().then(v=>{AAC=v});
const esc=s=>String(s).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';'),mb=n=>n<1e7?(n/1e6).toFixed(1)+' MB':n<1e9?Math.round(n/1e6)+' MB':(n/1e9).toFixed(2)+' GB',KIND={h264:'H.264',h265:'HEVC'};
const body=h=>{$('shBody').innerHTML=h},bar=l=>{savePane=null;$('vTip').hidden=true;$('shB').innerHTML=l.map(([id,t,c])=>`<button id="${id}" class="${c||''}">${t}</button>`).join('')};
const startSave=async()=>{await stopAll();await trials;await settled();BUSY=true;$('vsheet').hidden=false;result=null;before=new Set([...before,...ranOut]);ranOut.clear();for(const k of shaky)tried.delete(k);shaky.clear();Q={size:'full',kind:null};plan()};let before=new Set();
async function closeSheet(){$('vsheet').hidden=true;$('vsheet').querySelector('video')?.pause();if(url){URL.revokeObjectURL(url);url=null}result?.drop();result=null;await trials;if(!$('vsheet').hidden)return;BUSY=false;clips.forEach(c=>c.on=-1);fitCanvas();seek(N)}
/* can this device do W x H? tries H.264 first because it opens everywhere, then HEVC */
async function able(W,H,kind){if(ranOut.has(W+'×'+H))return null;const f=fpsOut();for(const k of kind?[kind]:['h264','h265']){const rate=bitrateFor(W,H,f,k);let c=await Media.pick(k,W,H,f,rate,trial);if(!c)continue;
  /* some encoders fall back to very few bits when asked for more than they know. If far less came out than was asked, ask for less and keep what really gives the most */
  if(rate>2e7&&gave.get(trialId(c))<.1*rate)for(const q of levelFor(W,H)?[.35]:[.6,.35,.2]){const o=await Media.pick(k,W,H,f,rate*q,trial);if(o&&gave.get(trialId(o))>1.3*gave.get(trialId(c)))c=o}
  return c}return null}
async function largest([W,H]){ /* the biggest size of the same shape that passes a real trial here, and well below one that ran out of memory */
  const out=Math.min(Infinity,...[...ranOut].map(x=>x.split('×').reduce((a,b)=>a*b,1))),cap=Math.min(1,Math.sqrt(.67*out/(W*H)));
  let lo=0,hi=cap,best=null;const at=k=>[Math.max(16,Math.floor(W*k/2)*2),Math.max(16,Math.floor(H*k/2)*2)];
  for(let i=0;i<6;i++){const k=i?(lo+hi)/2:cap<1?cap:.75,c=await able(...at(k));if(c){lo=k;best={size:at(k),cfg:c};if(k===cap)break}else hi=k}return best;
}
const mainCell=()=>{let b=0;S.cells.forEach((c,i)=>{const a=clipOf(c),z=clipOf(S.cells[b]);if(!a.still&&(z.still||a.w*a.h>z.w*z.h))b=i});return b};
/* with "Whole clips": another arrangement of the same clips that needs far fewer pixels while the largest clip stays one to one. Only a suggestion */
function otherLayout(full){
  if(S.ratio!=='fit'||!(big(...full)||[...ranOut,...before].includes(full.join('×'))))return null;const was=S,m=mainCell();let best=null;
  try{for(const[id,t]of LAYOUTS[was.cells.length]||[]){if(id===was.layout)continue;S={...was,layout:id,tree:toNode(t)};S.fitR=fitTree(S.tree);
    const size=fullSize((p,i)=>i===m),area=size[0]*size[1],keep=S.cells.map((c,i)=>keeps(i,...size));if(Math.min(...keep)<.6||area>.7*full[0]*full[1]||best&&(best.area<area||best.area===area&&Math.max(...best.size)<=Math.max(...size)))continue;best={id,t,size,area,keep}}}finally{S=was}
  return best;
}
async function plan(){
  const me=Q.tag={},full=fullSize(),f=fpsOut(),r=range(),secs=(r.b-r.a+1)/f;$('shT').textContent='Save video';body('<p class="inf">Trying the full size on this device…</p>');bar([['xBtn','Back']]);$('xBtn').onclick=closeSheet;
  const ran=ranOut.has(full.join('×')),ranEarlier=before.has(full.join('×'));if(Q.full===undefined||ran){Q.full=await able(...full);if(Q.tag!==me||!Q||$('vsheet').hidden)return}
  if(!Q.full&&Q.top===undefined){body(`<p class="inf">${ran?'This device ran out of memory at':'This device cannot make'} ${full[0]} × ${full[1]}. Finding the largest it can…</p>`);Q.top=await largest(full);if(Q.tag!==me||$('vsheet').hidden)return}
  const k=Math.min(1,1080/Math.min(...full)),low=full.map(x=>Math.max(16,Math.round(x*k/2)*2)),all=[['full','Full detail',full,Q.full]],sizes=all;if(Q.top)sizes.push(['top','Largest here',Q.top.size,Q.top.cfg]);const own=fullSize(p=>!p.still),m=mainCell(),one=fullSize((p,i)=>i===m);if(own[0]<full[0]-2&&own[0]>low[0])sizes.push(['clips','Clips one to one',own,1]);if(one[0]<own[0]-2&&one[0]>low[0])sizes.push(['main',nameOf(m)+' one to one',one,1]);if(k<1)sizes.push(['low','Small, for chat',low,1]);
  for(let i=sizes.length;i--;)if(ranOut.has(sizes[i][2].join('×')))sizes.splice(i,1);if(!sizes.length)sizes.push(['full','Full detail',full,null]); /* what just ran out of memory is not offered again */
  if(!sizes.some(s=>s[0]===Q.size))Q.size=sizes[0][0];
  const cur=sizes.find(s=>s[0]===Q.size),[W,H]=cur[2];let cfg=cur[3];
  if(cfg===1||(cfg&&Q.kind&&cfg.kind!==Q.kind)){cfg=await able(W,H,Q.kind)||(Q.kind?await able(W,H):null);if(Q.tag!==me||$('vsheet').hidden)return}
  const alt=cfg?await able(W,H,cfg.kind==='h264'?'h265':'h264'):null;if(Q.tag!==me||$('vsheet').hidden)return;
  const cap=S.cells.map((c,i)=>{const p=clipOf(c),q=keeps(i,W,H)*(p.ow?p.w/p.ow:1),g=geom(c,layout(W,H).rects[i],p).S;return `${nameOf(i)}, ${p.ow||p.w}×${p.oh||p.h}: ${q<.998?`shrunk to ${Math.round(q*100)}% of its size`:g>1.01?`full detail, enlarged ${g.toFixed(2)}×`:'full detail, one to one'}, ${cutText(i,W,H)||'whole picture'}`}),cuts=loses(W,H);
  const alter=otherLayout(full);const fast=S.cells.filter(c=>clipOf(c).rate[0]/clipOf(c).rate[1]>f+1).length,snd=sounding();
  body(`${ran?`<p class="warn">This device ran out of memory while making ${full[0]} × ${full[1]}, the size that keeps full detail. That size is left out below. Your collage is as it was.</p>`:Q.full?'':`<p class="warn">This device could not encode ${full[0]} × ${full[1]}, the size that keeps full detail. Nothing has been made smaller. Pick the largest size it can do below, or go back and change the layout or ratio.</p><p class="inf">${esc(tries(...full))}</p>`}
  <h3>Size</h3><div class="chips">${sizes.map(s=>`<button class="chip${s[0]===Q.size?' on':''}" data-z="${s[0]}">${s[1]} · ${s[2][0]}×${s[2][1]}</button>`).join('')}</div>
  ${cfg?`<h3>Format</h3><div class="chips">${['h264','h265'].map(x=>{const ok=cfg.kind===x||alt?.kind===x;return `<button class="chip${cfg.kind===x?' on':''}" data-k="${x}"${ok?'':' disabled'}>${x==='h264'?'H.264 · opens everywhere':'HEVC · smaller file'}</button>`}).join('')}</div>`:''}
  ${cfg&&SAFARI&&big(W,H)?`<p class="inf">${ranEarlier?'This size ran out of memory here earlier. ':''}A picture this large is made one frame at a time to save memory, so it takes longer. If memory runs out, the page starts again by itself with less, and your collage stays.</p>`:''}
  ${alter?`<div class="alt">${thumb(alter.t)}<p>Another layout needs ${alter.size[0]}×${alter.size[1]}, ${Math.round(alter.area/full[0]/full[1]*100)}% of the pixels. ${S.cells.map((c,i)=>alter.keep[i]<.998?`${nameOf(i)} is saved at ${Math.round(alter.keep[i]*100)}% of its size`:'').filter(Boolean).join(', ')||'Every clip keeps full detail'}. <button id="altBtn">Use this layout</button></p></div>`:''}
  <ul class="facts">${cap.map(t=>`<li>${t}</li>`).join('')}<li>${clock(secs)} long at ${+f.toFixed(2)} fps${fast?`. ${fast} faster clip${fast>1?'s are':' is'} saved at ${+f.toFixed(2)} fps`:''}${cfg?`, about ${mb(cfg.bitrate/8*secs)}`:''}</li><li>${snd.length?S.sound==='mix'?'Sound: all clips mixed':'Sound: clip '+(S.cells.indexOf(snd[0])+1)+', copied as it is':'No sound'}</li></ul>
  ${cuts?`<p class="inf">${S.ratio==='fit'?'A zoomed or tilted clip loses its edges. Reset that clip to keep its whole picture.':'The frame cuts off the edges named above. To keep the whole picture of every clip, go back and choose Ratio, then Whole clips.'}</p>`:''}
  <p class="inf">Joining clips into one picture means encoding once more. The bitrate is set well above that of your clips to keep detail.${S.cells.some(c=>clipOf(c).hdr)?' HDR clips are saved in standard range.':''}${S.cells.some(c=>clipOf(c).still)?' Photos beside clips are saved in standard range and standard colour.':''}</p>`);
  bar([['xBtn','Back'],['goBtn','Make video','acc']]);$('xBtn').onclick=closeSheet;$('goBtn').disabled=!cfg;$('goBtn').onclick=()=>run(W,H,cfg);
  if(alter)$('altBtn').onclick=()=>{setLayout(alter.id);refit();const rs=layout(1000,1000/ratioWH()).rects;S.cells.forEach((c,i)=>clampCell(c,rs[i],clipOf(c)));commit();renderPanel();Q={size:'main',kind:null};plan()};
}
$('shBody').addEventListener('click',e=>{const b=e.target.closest('[data-z],[data-k]');if(!b)return;if(b.dataset.z)Q.size=b.dataset.z;else Q.kind=b.dataset.k;plan()});
const tries=(W,H)=>[...why].filter(([k])=>k.endsWith(` ${W}×${H}`)).map(([k,v])=>k+': '+v).join('; ')+' · build '+BUILD;
const FAIL={handover:'The browser would not pass the finished pictures to its video encoder. Every way this page knows was tried.',stalled:'The encoder on this device stopped answering.',canvas:'This device cannot draw a picture this large.',graphics:'The device reset its graphics twice, usually because memory ran out. The second try used as little as this page can. Closing other apps can help, or pick another size.',count:'Some frames were lost while encoding.',check:'The finished file did not match the collage, so it was thrown away.',space:'There is not enough free space on this device.',sound:'The sound could not be prepared. Pick one clip under Sound and try again.',decode:'One of the clips could not be decoded to the end.',read:'One of the clips could not be read to the end.'};
async function run(W,H,cfg){
  let stop=false;$('shT').textContent='Making video';body('<div class="pb"><i id="pbI"></i></div><p class="good" id="pbT">Starting…</p><p class="inf">Keep this page open and the screen on.</p>');bar([['xBtn','Cancel']]);$('xBtn').onclick=()=>{stop=true;$('xBtn').disabled=true};
  try{result=await make(W,H,cfg,{progress:(v,t)=>{$('pbI').style.width=v*100+'%';$('pbT').textContent=t},cancelled:()=>stop});showResult()}
  catch(e){if(e?.code==='cancelled'){plan();return}console.error(e);const a=e?.at,known=typeof e?.code==='string'&&FAIL[e.code];$('shT').textContent='No video was made';
    body(`<p class="warn">${known||`The browser stopped with an error while ${a?.step||'making the video'}.`}</p><p class="inf">${esc([e?.name!=='Error'&&e?.name||'',typeof e?.code==='string'?e.code:'',msg(e)].filter(Boolean).join(' · '))}</p>
    <p class="inf">${esc([a?`${a.step}, frame ${a.shot} of ${a.total}`:'',`${W}×${H}`,cfg.codec,'path: '+way,...(e?.log||[]),S.cells.map(c=>{const p=clipOf(c);return p.w+'×'+p.h}).join(' + '),'build '+BUILD].filter(Boolean).join(' · '))}</p><p class="inf">A screenshot of this page is enough to look into it.</p>`);
    bar([['xBtn','Back'],['agBtn','Other sizes','acc']]);$('xBtn').onclick=closeSheet;$('agBtn').onclick=()=>plan()}
}
const fname=()=>{const d=new Date(),p=n=>String(n).padStart(2,'0');return`video-collage-${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.mp4`};
function showResult(){
  const r=result;if(!$('outVid')){$('shT').textContent='Your video';url=URL.createObjectURL(r.blob);
    body(`<video id="outVid" controls playsinline loop src="${url}"></video><p class="good">${r.W} × ${r.H} · ${+r.fps.toFixed(2)} fps · ${clock(r.secs)} · ${KIND[r.kind]} · ${mb(r.blob.size)} · ${r.rate<1e7?(r.rate/1e6).toFixed(1):Math.round(r.rate/1e6)} Mbps</p><p class="inf">Checked: the file opens at this size, has all ${r.total} frames, and its shared moment matches the preview.${r.tone==null?'':` Average colour shift ${r.tone.toFixed(1)} of 255.`}${r.lost?` ${r.lost} damaged frame${r.lost>1?'s':''} in the clips repeat the picture before.`:''}</p>`)}
  saver($('shB'),$('vTip'),{what:'Video',file:new File([r.blob],r.name??=fname(),{type:'video/mp4'}),done:closeSheet});
}

/* ---------------- what core.js uses ---------------- */
const forget=c=>{c.reader.drop();if(c.tex&&prog)gl.deleteTexture(c.tex);c.tex=null;clips.delete(c.id)};
Object.assign(me,{
  able:!!gl&&typeof VideoDecoder!=='undefined'&&typeof VideoEncoder!=='undefined',
  noun:'clip',save:'Save',add:'Add clip or photo',accept:'image/*,video/*',bar:true,
  tabs:['sync','trim','sound','layout','ratio','border','adjust'],first:'sync',ratios:['1:1','fit',...RATIOS.slice(1)].map(r=>[r,r==='fit'?'Whole clips':r]),fresh:{len:'overlap',t0:null,t1:null,sound:'auto'},
  cv,item:clipOf,newCell,ready:()=>gl&&!lostGL(),paint:()=>paint(cv.width,cv.height,false),busy:()=>BUSY,refit,step:2,sizeLine,panel,startSave,forget,pause,
  overlay:()=>({nums:tab==='sync'&&!MIN&&!PLAY,divs:!MIN&&!PLAY&&S.ratio!=='fit'}),follow:renderBar,show:()=>seek(N),cleared(){N=0},
  enough:l=>l.some(c=>c&&!c.still), /* a video needs at least one clip that moves */
  async open(files){const got=[],bad=[];for(const f of files)try{got.push(await(isVideo(f)?importFile(f):importStill(f)))}catch(err){console.error(err);bad.push(explain(err,f.name))}return{got,bad}},
  opened(got){if(got.some(c=>c.hdr))toast('HDR clips are shown and saved in standard range (SDR).',5000)},
  forgetAllBut(got){for(const c of [...clips.values()])if(!got.includes(c))forget(c)},
  replace(i,c){S.cells[i]={...newCell(c),adj:S.cells[i].adj}},
  input(t){if(t.dataset.sync==null)return false;pause();setSync(+t.dataset.sync,+t.value);seek(0);return true},
  click(D){
    if(D.len){pause();S.len=D.len;commit();renderPanel();seek(N)}
    else if(D.tr){pause();tune();if(D.tr==='a'){S.t0=N;if(S.t1!=null&&S.t1<N)S.t1=null}else if(D.tr==='b'){S.t1=N;if(S.t0!=null&&S.t0>N)S.t0=null}else S.t0=S.t1=null;commit();renderPanel()}
    else if(D.snd){pause();S.sound=D.snd;commit();renderPanel()}
  },
  async stop(){await stopAll();await settled()},
  leave(){for(const c of clips.values()){c.reader.drop();if(c.tex&&prog)gl.deleteTexture(c.tex);c.tex=null;c.on=-1;c.goal=-1;c.pcm=null}cv.width=cv.height=1},
  enter(){seek(N)}
});
register(me);
window.vc=Object.defineProperties(vc,Object.getOwnPropertyDescriptors({roads,get way(){return way},why,cutText,ratioWH,get S(){return S},get N(){return N},seek,setSync,range,idxAt,fullSize,settled,commit,clips,Media,stopAll,otherLayout,largest,ranOut}));
})();
