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
  res.end(`Serwer gry działa.\nKonto: @${USER || '(brak TIKTOK_USER!)'}\nLive: ${isLive ? 'POŁĄCZONY' : 'nie'}\nStatus: ${lastInfo}\nOtwarte gry: ${clients.size}`);
});
const wss = new WebSocketServer({ server });
const clients = new Set();
wss.on('connection', ws => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'status', live: isLive }));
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
  conn.on(WebcastEvent.ROOM_USER, d => { if (d.viewerCount != null) send({ type: 'viewers', count: Number(d.viewerCount) }); });
  conn.on(WebcastEvent.CHAT, d => send({ type: 'chat', nick: nickOf(d), text: String(d.comment || '').slice(0, 60) }));
  conn.on(WebcastEvent.LIKE, d => {
    // TikTok nie wysyła każdego tapu osobno — liczymy z łącznego licznika, żeby nic nie zginęło
    const total = Number(d.totalLikeCount || 0), single = Number(d.likeCount || 1);
    let delta = single;
    if (total > 0) { delta = likeTotal > 0 && total > likeTotal ? total - likeTotal : (likeTotal > 0 ? 0 : single); likeTotal = Math.max(likeTotal, total); }
    if (delta > 0) { likeBuf += delta; likeNick = nickOf(d); }
  });
  conn.on(WebcastEvent.GIFT, d => {
    const type = d.giftDetails?.giftType;
    if (type === 1 && !d.repeatEnd) return; // seria w trakcie — liczymy dopiero na końcu
    const gift = d.giftDetails?.giftName || d.giftName || '';
    const giftId = Number(d.giftId || d.giftDetails?.id || 0);
    const diamonds = Number(d.giftDetails?.diamondCount || d.diamondCount || 0);
    console.log('Prezent:', nickOf(d), JSON.stringify(gift), 'id', giftId, 'monety', diamonds, 'x', d.repeatCount);
    send({ type: 'gift', nick: nickOf(d), gift, giftId, diamonds, count: d.repeatCount || 1 });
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
