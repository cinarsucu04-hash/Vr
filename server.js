// Uzaktan tarayıcı: gerçek Chrome (Chromium) çalıştırır, görüntüsünü WebSocket ile yayınlar.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const { chromium } = require('playwright');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TOKEN || '';          // doluysa ?t=TOKEN şart
const W = 960, H = 576;

const server = http.createServer((req, res) => {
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

let browser;
const getBrowser = async () => browser ||= await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });

const toUrl = q => {
  q = q.trim();
  if (/^https?:\/\//i.test(q)) return q;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(q)) return 'https://' + q;
  return 'https://www.google.com/search?q=' + encodeURIComponent(q);
};

wss.on('connection', async ws => {
  const ctx = await (await getBrowser()).newContext({ viewport: { width: W, height: H }, locale: 'tr-TR' });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  const meta = () => ws.readyState === 1 && ws.send(JSON.stringify({ url: page.url(), title: '' }));
  const metaFull = async () => ws.readyState === 1 && ws.send(JSON.stringify({ url: page.url(), title: await page.title().catch(() => '') }));

  cdp.on('Page.screencastFrame', async f => {
    if (ws.readyState === 1 && ws.bufferedAmount < 100000) ws.send(Buffer.from(f.data, 'base64'));
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 45, maxWidth: W, maxHeight: H, everyNthFrame: 3 });
  page.on('framenavigated', f => f === page.mainFrame() && metaFull());
  const t = setInterval(metaFull, 2000);

  page.goto('https://www.google.com', { waitUntil: 'domcontentloaded' }).catch(() => {});

  let mx = W / 2, my = H / 2, zoom = 1;
  const applyZoom = () => page.evaluate(z => { document.documentElement.style.zoom = z }, zoom).catch(() => {});
  page.on('domcontentloaded', applyZoom);
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw) } catch { return }
    try {
      if (m.t === 'nav') await page.goto(toUrl(String(m.q)), { waitUntil: 'domcontentloaded', timeout: 20000 });
      else if (m.t === 'click') { mx = m.x; my = m.y; await page.mouse.click(m.x, m.y) }
      else if (m.t === 'wheel') { await page.mouse.move(mx, my); await page.mouse.wheel(0, m.dy) }
      else if (m.t === 'type') { m.k.length === 1 ? await page.keyboard.insertText(m.k) : await page.keyboard.press(m.k) }
      else if (m.t === 'zoom') { zoom = Math.min(3, Math.max(.5, zoom + m.d)); await applyZoom() }
      else if (m.t === 'back') await page.goBack().catch(() => {});
      else if (m.t === 'reload') await page.reload().catch(() => {});
    } catch (_) {}
  });
  ws.on('close', () => { clearInterval(t); ctx.close().catch(() => {}) });
});

server.listen(PORT, () => console.log('Hazır: http://localhost:' + PORT));
