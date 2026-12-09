import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { Browser, BrowserContext, CDPSession, chromium, Page } from 'playwright';
import config from '../config';

interface RemoteAuthSession {
  loginId: string;
  email: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  latestFrame: string | null;
  status: 'PENDING' | 'AUTHENTICATED' | 'ERROR';
  storageState?: any;
  cleanupTimer: NodeJS.Timeout;
}

const sessions = new Map<string, RemoteAuthSession>();
const VIEWPORT = { width: 1024, height: 700 };
const SESSION_TTL_MS = 5 * 60 * 1000;

async function closeSession(loginId: string): Promise<void> {
  const sess = sessions.get(loginId);
  if (!sess) return;
  sessions.delete(loginId);
  clearTimeout(sess.cleanupTimer);
  await sess.cdp.detach().catch(() => {});
  await sess.context.close().catch(() => {});
  await sess.browser.close().catch(() => {});
}

function isGoogleLoginCompleted(url: string, cookies: Array<{ name: string; domain: string }>): boolean {
  const hasSid = cookies.some((c) => c.name === 'SID' && c.domain.includes('google.com'));
  const hasHsidOrSsid = cookies.some(
    (c) => (c.name === 'HSID' || c.name === 'SSID' || c.name === 'APISID') && c.domain.includes('google.com')
  );
  if (!hasSid || !hasHsidOrSsid) return false;
  const lower = url.toLowerCase();
  return !lower.includes('accounts.google.com/v3/signin') && !lower.includes('servicelogin') && !lower.includes('/challenge');
}

const router = Router();

router.post('/start', async (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid Google email is required' });
  }

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  try {
    browser = config.googleChromeCdpUrl
      ? await chromium.connectOverCDP(config.googleChromeCdpUrl)
      : await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    const loginId = `login_${crypto.randomBytes(8).toString('hex')}`;
    const cleanupTimer = setTimeout(() => {
      void closeSession(loginId);
    }, SESSION_TTL_MS);

    const session: RemoteAuthSession = {
      loginId,
      email,
      browser,
      context,
      page,
      cdp,
      latestFrame: null,
      status: 'PENDING',
      cleanupTimer,
    };

    cdp.on('Page.screencastFrame', async (evt: { data: string; sessionId: number }) => {
      session.latestFrame = evt.data;
      await cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 75, everyNthFrame: 1 });

    const signInUrl = `https://accounts.google.com/ServiceLogin?Email=${encodeURIComponent(email)}&continue=${encodeURIComponent('https://myaccount.google.com/')}`;
    await page.goto(signInUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});

    sessions.set(loginId, session);
    return res.json({ loginId, width: VIEWPORT.width, height: VIEWPORT.height });
  } catch (err: any) {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    return res.status(500).json({ error: err?.message || 'Failed to start remote Google sign-in browser' });
  }
});

router.get('/:loginId/state', async (req: Request, res: Response) => {
  const sess = sessions.get(req.params.loginId);
  if (!sess) {
    return res.status(404).json({ error: 'Remote login session expired or not found' });
  }

  try {
    const currentUrl = sess.page.url();
    const cookies = await sess.context.cookies(['https://accounts.google.com', 'https://myaccount.google.com', 'https://meet.google.com']);
    if (isGoogleLoginCompleted(currentUrl, cookies)) {
      const storageState = await sess.context.storageState();
      await closeSession(sess.loginId);
      return res.json({
        status: 'AUTHENTICATED',
        currentUrl,
        storageState,
        width: VIEWPORT.width,
        height: VIEWPORT.height,
      });
    }

    if (!sess.latestFrame) {
      const buf = await sess.page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
      if (buf) sess.latestFrame = buf.toString('base64');
    }

    return res.json({
      status: 'PENDING',
      currentUrl,
      screenshotBase64: sess.latestFrame,
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed reading remote login state' });
  }
});

router.post('/:loginId/input', async (req: Request, res: Response) => {
  const sess = sessions.get(req.params.loginId);
  if (!sess) {
    return res.status(404).json({ error: 'Remote login session expired or not found' });
  }

  const { type, x, y, text, key } = req.body || {};
  try {
    if (type === 'click' && typeof x === 'number' && typeof y === 'number') {
      await sess.page.mouse.click(
        Math.max(0, Math.min(VIEWPORT.width, x)),
        Math.max(0, Math.min(VIEWPORT.height, y))
      );
    } else if (type === 'type' && typeof text === 'string' && text.length > 0) {
      await sess.page.keyboard.type(text, { delay: 15 });
    } else if (type === 'key' && typeof key === 'string' && key.length > 0) {
      await sess.page.keyboard.press(key);
    } else {
      return res.status(400).json({ error: 'Invalid input event' });
    }
    return res.json({ ok: true });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed dispatching input' });
  }
});

router.post('/:loginId/stop', async (req: Request, res: Response) => {
  await closeSession(req.params.loginId);
  return res.json({ ok: true });
});

export default router;
