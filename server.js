// Uzaktan tarayıcı: gerçek Chrome (Chromium) çalıştırır, görüntüsünü WebSocket ile yayınlar.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const { chromium } = require('playwright');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TOKEN || '';          // doluysa ?t=TOKEN şart
const W = 960, H = 576;

// Tek bir hata tüm sunucuyu düşürmesin (Node 15+ yakalanmamış hatada kapanır)
process.on('unhandledRejection', e => console.error('unhandledRejection:', e && e.message || e));
process.on('uncaughtException', e => console.error('uncaughtException:', e && e.message || e));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  const f = path.join(__dirname, 'index.html');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(f).pipe(res);
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/ws' || (TOKEN && u.searchParams.get('t') !== TOKEN)) return sock.destroy();
  wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws));
});

const SEARCH = process.env.SEARCH || 'https://duckduckgo.com/?q=';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Tarayıcı çökerse / kapanırsa bir sonraki bağlantıda yeniden başlatılır (eskiden ölü tutamaç kalıyordu)
let browser = null, launching = null;
function getBrowser() {
  if (browser && browser.isConnected()) return Promise.resolve(browser);
  if (!launching) {
    launching = chromium.launch({
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--mute-audio', '--disable-blink-features=AutomationControlled'],
      ignoreDefaultArgs: ['--enable-automation'],
      proxy: process.env.PROXY ? { server: process.env.PROXY, username: process.env.PROXY_USER, password: process.env.PROXY_PASS } : undefined,
    }).then(b => { browser = b; b.on('disconnected', () => { if (browser === b) browser = null; }); return b; })
      .finally(() => { launching = null; });
  }
  return launching;
}

const toUrl = q => {
  q = q.trim();
  if (/^https?:\/\//i.test(q)) return q;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(q)) return 'https://' + q;
  return SEARCH + encodeURIComponent(q);
};
const shortErr = e => String(e && e.message || e).split('\n')[0].replace(/^page\.goto: /, '').slice(0, 160);

// Odaktaki öğe yazı alanı mı? (tıklayınca klavyeyi otomatik açmak için)
const isEditable = () => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!e) return false;
  const t = e.tagName;
  return t === 'TEXTAREA' || !!e.isContentEditable || (t === 'INPUT' && !/^(button|submit|checkbox|radio|range|color|file|image|reset)$/i.test(e.type));
};

wss.on('connection', async ws => {
  const say = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  let ctx = null, closed = false, t = null, fl = null;
  const cleanup = () => { closed = true; clearInterval(t); clearInterval(fl); if (ctx) ctx.close().catch(() => {}); };
  ws.on('close', cleanup);
  ws.on('error', e => console.error('ws error:', e.message));
  say({ status: 'Tarayıcı hazırlanıyor…' });

  try {
    const br = await getBrowser();
    if (closed) return;
    ctx = await br.newContext({ viewport: { width: W, height: H }, locale: 'tr-TR', timezoneId: 'Europe/Istanbul', userAgent: UA });
    if (closed) { cleanup(); return; }
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['tr-TR', 'tr', 'en-US', 'en'] });
      window.chrome = window.chrome || { runtime: {} };
    });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    const metaFull = async () => ws.readyState === 1 && ws.send(JSON.stringify({ url: page.url(), title: await page.title().catch(() => '') }));

    // Kareler: en SON kare her zaman gönderilir (eskiden tampon doluyken atılıyor, sayfa eski halde kalıyordu)
    let latest = null, dirty = false;
    cdp.on('Page.screencastFrame', f => {
      latest = Buffer.from(f.data, 'base64'); dirty = true;
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    fl = setInterval(() => {
      if (dirty && ws.readyState === 1 && ws.bufferedAmount < 150000) { dirty = false; ws.send(latest); }
    }, 45);
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: W, maxHeight: H, everyNthFrame: 2 });

    page.on('framenavigated', f => f === page.mainFrame() && metaFull());
    page.on('crash', () => { say({ err: 'Sayfa çöktü, yenileniyor…' }); page.reload().catch(() => {}); });
    page.on('dialog', d => d.dismiss().catch(() => {}));
    // yeni sekmede açılmak isteyen bağlantıları aynı sekmede aç
    page.on('popup', async p => {
      try {
        await p.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        const u = p.url(); await p.close().catch(() => {});
        if (u && !u.startsWith('about:')) await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 20000 });
      } catch (_) {}
    });
    t = setInterval(metaFull, 2000);

    page.goto('https://duckduckgo.com', { waitUntil: 'domcontentloaded', timeout: 25000 })
      .catch(e => say({ err: 'Sayfa açılamadı: ' + shortErr(e) }));

    let mx = W / 2, my = H / 2, zoom = 1;
    const applyZoom = () => page.evaluate(z => { document.documentElement.style.zoom = z }, zoom).catch(() => {});
    page.on('domcontentloaded', applyZoom);

    ws.on('message', async raw => {
      let m; try { m = JSON.parse(raw) } catch { return }
      try {
        if (m.t === 'nav') {
          try { await page.goto(toUrl(String(m.q)), { waitUntil: 'domcontentloaded', timeout: 20000 }); }
          catch (e) { say({ err: 'Sayfa açılamadı: ' + shortErr(e) }); }
        }
        else if (m.t === 'click') {
          const x = +m.x, y = +m.y; if (!isFinite(x) || !isFinite(y)) return;
          mx = x; my = y;
          await page.mouse.move(x, y, { steps: 3 });   // önce üzerine gel (hover) – YouTube vb. için şart
          await page.mouse.click(x, y, { delay: 60 });
          await page.waitForTimeout(120);
          const edit = await page.evaluate(isEditable).catch(() => false);
          say({ edit });                                 // yazı alanıysa istemci klavyeyi açar
        }
        else if (m.t === 'wheel') {
          if (isFinite(+m.x) && isFinite(+m.y)) { mx = +m.x; my = +m.y; }
          if (!isFinite(+m.dy)) return;
          await page.mouse.move(mx, my); await page.mouse.wheel(0, +m.dy);
        }
        else if (m.t === 'type') { const k = String(m.k); k.length === 1 ? await page.keyboard.insertText(k) : await page.keyboard.press(k); }
        else if (m.t === 'zoom') { zoom = Math.min(3, Math.max(.5, zoom + (+m.d || 0))); await applyZoom(); }
        else if (m.t === 'back') await page.goBack().catch(() => {});
        else if (m.t === 'reload') await page.reload().catch(() => {});
      } catch (_) {}
    });
  } catch (e) {
    console.error('Tarayıcı başlatılamadı:', e && e.message || e);
    cleanup();
    try { ws.close(1011, 'Tarayici baslatilamadi (sunucu hafizasi/Chromium?)'); } catch (_) {}
  }
});

server.listen(PORT, () => console.log('Hazır: http://localhost:' + PORT));
