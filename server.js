// Serwer dla gry "Szlak na Księżyc": łączy się z Twoim TikTok LIVE
// i przesyła zdarzenia (wejścia, tapy, prezenty, komentarze, follow, udostępnienia) do gry.
// Ustawienia na Render (Environment): TIKTOK_USER = Twoja nazwa z TikToka (bez @)
//                                    EULER_API_KEY = opcjonalny klucz z eulerstream.com (gdy połączenie jest odrzucane)
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';

const USER = (process.env.TIKTOK_USER || '').replace(/^@/, '').trim();
const PORT = process.env.PORT || 10000;
let isLive = false;
let viewers = -1, viewersAt = 0;
let chatCount = 0, lastChat = '-', lastLikeInfo = '-';
// liczby z TikToka bywają tekstem albo obiektem {low, high} — zamieniamy na zwykłą liczbę
const toNum = v => { if (v == null) return 0; if (typeof v === 'object' && 'low' in v) return (v.low >>> 0) + (v.high || 0) * 4294967296; const n = Number(v); return Number.isFinite(n) ? n : 0; };
const safeJson = o => { try { return JSON.stringify(o, (k, v) => typeof v === 'bigint' ? v.toString() : v); } catch { return '?'; } };
// tekst komentarza: najpierw zwykłe pole, potem szukamy w głąb (TikTok zmienia strukturę)
function chatText(d) {
  for (const k of ['comment', 'content', 'text']) if (typeof d?.[k] === 'string' && d[k].trim()) return d[k].trim();
  const seen = new Set();
  const dig = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4 || seen.has(o)) return '';
    seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      if (k === 'user' || k === 'common') continue;
      if (typeof v === 'string' && /(comment|content|text)$/i.test(k) && v.trim() && !/^https?:/.test(v)) return v.trim();
      if (typeof v === 'object') { const r = dig(v, depth + 1); if (r) return r; }
    }
    return '';
  };
  const t = dig(d, 0);
  if (t) return t;
  if (d?.emotes?.length) return '[emotka]';
  return '';
}
let lastInfo = 'Start serwera';

// --- strona i WebSocket dla gry ---
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // /test — wysyła do gry przykładowe zdarzenia (sprawdzenie połączenia bez live)
  if (url.pathname === '/test') {
    const nick = 'Test_' + Math.floor(Math.random() * 900 + 100);
    send({ type: 'join', nick });
    setTimeout(() => send({ type: 'chat', nick, text: 'Działa, mordo!' }), 800);
    setTimeout(() => send({ type: 'gift', nick, gift: 'Finger Heart', count: 1 }), 1600);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Wysłano testowe zdarzenia do ' + clients.size + ' otwartych gier.');
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`Serwer gry działa.\nKonto: @${USER || '(brak TIKTOK_USER!)'}\nLive: ${isLive ? 'POŁĄCZONY' : 'nie'}\nStatus: ${lastInfo}\nOtwarte gry: ${clients.size}\nKomentarze: ${chatCount}, ostatni: ${lastChat}\nTapy: ${lastLikeInfo}\nOglądający: ${viewers >= 0 ? viewers : 'brak danych'}`);
});
const wss = new WebSocketServer({ server });
const clients = new Set();
wss.on('connection', ws => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'status', live: isLive }));
  if (viewers >= 0) ws.send(JSON.stringify({ type: 'viewers', count: viewers }));
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});
function send(obj) {
  const msg = JSON.stringify(obj);
  for (const ws of clients) if (ws.readyState === 1) ws.send(msg);
}
// ping co 25 s, żeby połączenie nie wygasało
setInterval(() => { for (const ws of clients) if (ws.readyState === 1) ws.ping(); }, 25000);

// --- TikTok LIVE ---
const nickOf = d => (d.user?.nickname || d.user?.uniqueId || 'widz').slice(0, 20);
const seenJoin = new Map(); // ten sam widz nie "wchodzi" częściej niż co 2 min
let likeBuf = 0, likeNick = '', likeTotal = 0; // likeTotal = łączna liczba tapów na live (jak w TikToku)
setInterval(() => { if (likeBuf > 0) { send({ type: 'like', nick: likeNick, count: likeBuf, total: likeTotal }); likeBuf = 0; } }, 700);

function setLive(v, info) {
  isLive = v; lastInfo = info;
  console.log(new Date().toISOString(), info);
  send({ type: 'status', live: v });
}

function setViewers(c) { viewers = c; viewersAt = Date.now(); send({ type: 'viewers', count: c }); }
// zapas: gdy TikTok długo nie przysyła liczby widzów, pytamy o informacje o pokoju
function findCount(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 5) return -1;
  for (const [k, v] of Object.entries(o)) {
    if (/^(user_count|userCount|viewer_count|viewerCount)$/.test(k) && Number.isFinite(Number(v))) return Number(v);
    if (v && typeof v === 'object') { const r = findCount(v, depth + 1); if (r >= 0) return r; }
  }
  return -1;
}
setInterval(async () => {
  if (!isLive || !conn || Date.now() - viewersAt < 45000) return;
  try { const info = await conn.fetchRoomInfo(); const c = findCount(info); if (c >= 0) setViewers(c); } catch (e) { console.log('Brak liczby widzów:', String(e?.message || e).slice(0, 100)); }
}, 30000);
let conn = null;
async function connect() {
  if (!USER) { lastInfo = 'Brak zmiennej TIKTOK_USER'; return setTimeout(connect, 30000); }
  conn = new TikTokLiveConnection(USER, {
    signApiKey: process.env.EULER_API_KEY || undefined,
    enableExtendedGiftInfo: false, // true wymaga płatnego planu Euler — nazwy prezentów i tak przychodzą w giftDetails
    processInitialData: false
  });

  conn.on(WebcastEvent.MEMBER, d => {
    const id = d.user?.uniqueId || nickOf(d), now = Date.now();
    if (now - (seenJoin.get(id) || 0) < 120000) return;
    seenJoin.set(id, now);
    send({ type: 'join', nick: nickOf(d) });
  });
  conn.on(WebcastEvent.ROOM_USER, d => {
    const c = toNum(d.viewerCount) || toNum(d.totalUser);
    if (c > 0 || d.viewerCount != null) setViewers(c);
  });
  conn.on(WebcastEvent.CHAT, d => {
    const text = chatText(d).slice(0, 80);
    chatCount++;
    lastChat = nickOf(d) + ': ' + (text || '(pusty)');
    if (chatCount <= 3 || !text) console.log('Czat RAW:', safeJson(d).slice(0, 700));
    if (text) send({ type: 'chat', nick: nickOf(d), text });
  });
  conn.on(WebcastEvent.LIKE, d => {
    // TikTok nie wysyła każdego tapu osobno — liczymy z łącznego licznika, żeby nic nie zginęło
    const total = toNum(d.totalLikeCount), single = toNum(d.likeCount) || 1;
    lastLikeInfo = `ostatnia paczka ${single}, łącznie wg TikToka ${total}, wysłane do gry ${likeTotal}`;
    let delta = single;
    if (total > 0) { delta = likeTotal > 0 && total > likeTotal ? total - likeTotal : (likeTotal > 0 ? 0 : single); likeTotal = Math.max(likeTotal, total); }
    if (delta > 0) { likeBuf += delta; likeNick = nickOf(d); }
  });
  conn.on(WebcastEvent.GIFT, d => {
    const type = d.giftDetails?.giftType;
    if (type === 1 && !d.repeatEnd) return; // seria w trakcie — liczymy dopiero na końcu
    const gift = d.giftDetails?.giftName || d.giftName || '';
    const giftId = toNum(d.giftId || d.giftDetails?.id);
    const diamonds = toNum(d.giftDetails?.diamondCount || d.diamondCount);
    console.log('Prezent:', nickOf(d), JSON.stringify(gift), 'id', giftId, 'monety', diamonds, 'x', d.repeatCount);
    send({ type: 'gift', nick: nickOf(d), gift, giftId, diamonds, count: toNum(d.repeatCount) || 1 });
  });
  conn.on(WebcastEvent.FOLLOW, d => send({ type: 'follow', nick: nickOf(d) }));
  conn.on(WebcastEvent.SHARE, d => send({ type: 'share', nick: nickOf(d) }));
  conn.on(WebcastEvent.STREAM_END, () => { setLive(false, 'Live zakończony'); retry(); });
  conn.on(ControlEvent.DISCONNECTED, () => { setLive(false, 'Rozłączono z live'); retry(); });

  try {
    likeTotal = 0;
    await conn.connect();
    setLive(true, 'Połączono z live @' + USER);
  } catch (e) {
    setLive(false, 'Nie ma live albo błąd: ' + (e?.message || e).toString().slice(0, 120));
    retry();
  }
}
let retryT = null;
function retry() {
  if (retryT) return;
  try { conn?.disconnect(); } catch {}
  retryT = setTimeout(() => { retryT = null; connect(); }, 20000); // próbuje co 20 s, aż włączysz live
}

server.listen(PORT, () => { console.log('Serwer na porcie', PORT); connect(); });
