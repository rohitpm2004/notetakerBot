import path from 'node:path';
import { Browser, BrowserContext, chromium, Page } from 'playwright';
import config from '../config';
import { KnownError } from '../error';
import { getCorrelationIdLog } from '../util/logger';

export type BotType = 'microsoft' | 'google' | 'zoom';

const externalBrowserContexts = new WeakSet<BrowserContext>();
const activeProfileLocks = new Set<string>();

export function isExternalBrowserContext(context?: BrowserContext | null): boolean {
  return Boolean(context && externalBrowserContexts.has(context));
}

function formatBrowserError(
  prefix: 'CHROME_START_FAILURE' | 'CDP_CONNECTION_FAILURE',
  err: unknown
): KnownError {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.startsWith(`${prefix}:`) ? raw : `${prefix}: ${raw}`;
  const wrapped = new KnownError(message, false, 0);
  if (err instanceof Error && err.stack) {
    wrapped.stack = err.stack;
  }
  return wrapped;
}

async function installWebRtcAudioIntercept(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    // Intercept WebRTC remote audio streams directly at the peer connection level
    try {
      const globalWin = window as any;
      globalWin.__remoteAudioStreams = globalWin.__remoteAudioStreams || [];
      const OrigPeerConnection = window.RTCPeerConnection;
      if (OrigPeerConnection) {
        window.RTCPeerConnection = function(...args: any[]) {
          const pc = new (OrigPeerConnection as any)(...args);
          pc.addEventListener('track', (event: any) => {
            if (event.track && event.track.kind === 'audio') {
              console.log('[WEBRTC-INTERCEPT] Captured remote audio track from peer connection');
              if (event.streams && event.streams[0]) {
                globalWin.__remoteAudioStreams.push(event.streams[0]);
              } else {
                globalWin.__remoteAudioStreams.push(new MediaStream([event.track]));
              }
            }
          });
          return pc;
        } as any;
        window.RTCPeerConnection.prototype = OrigPeerConnection.prototype;
      }
    } catch (e) {
      console.warn('[WEBRTC-INTERCEPT] Error hooking RTCPeerConnection:', e);
    }
  });
}

async function resizeBrowserWindow(page: Page, size: { width: number; height: number }, correlationId: string) {
  const log = getCorrelationIdLog(correlationId);

  try {
    const client = await page.context().newCDPSession(page);
    const { windowId } = await client.send('Browser.getWindowForTarget');
    await client.send('Browser.setWindowBounds', {
      windowId,
      bounds: {
        windowState: 'normal',
        left: 0,
        top: 0,
        width: size.width,
        height: size.height,
      },
    });
  } catch (err: any) {
    console.warn(`${log} Unable to resize Chrome window through CDP`, err?.message ?? err);
  }
}

function attachBrowserErrorHandlers(browser: Browser | null, context: BrowserContext, page: Page, correlationId: string) {
  const log = getCorrelationIdLog(correlationId);

  browser?.on('disconnected', () => {
    console.log(`${log} Browser has disconnected!`);
  });

  context.on('close', () => {
    console.log(`${log} Browser has closed!`);
  });

  page.on('crash', (page) => {
    console.error(`${log} Page has crashed! ${page?.url()}`);
  });

  page.on('close', (page) => {
    console.log(`${log} Page has closed! ${page?.url()}`);
  });
}

async function launchBrowserWithTimeout(launchFn: () => Promise<Browser>, timeoutMs: number, correlationId: string): Promise<Browser> {
  let timeoutId: NodeJS.Timeout;
  let finished = false;

  return new Promise((resolve, reject) => {
    // Set up timeout
    timeoutId = setTimeout(() => {
      if (!finished) {
        finished = true;
        reject(new Error(`Browser launch timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    // Start launch
    launchFn()
      .then(result => {
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          console.log(`${getCorrelationIdLog(correlationId)} Browser launch function success!`);
          resolve(result);
        }
      })
      .catch(err => {
        console.error(`${getCorrelationIdLog(correlationId)} Error launching browser`, err);
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          reject(err);
        }
      });
  });
}

async function launchPersistentContextWithTimeout(launchFn: () => Promise<BrowserContext>, timeoutMs: number, correlationId: string): Promise<BrowserContext> {
  let timeoutId: NodeJS.Timeout;
  let finished = false;

  return new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
      if (!finished) {
        finished = true;
        reject(new Error(`Persistent browser launch timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    launchFn()
      .then(result => {
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          console.log(`${getCorrelationIdLog(correlationId)} Persistent browser launch function success!`);
          resolve(result);
        } else {
          // Close late-resolving Chrome so SingletonLock is not orphaned after timeout
          result.close().catch(() => {});
        }
      })
      .catch(err => {
        console.error(`${getCorrelationIdLog(correlationId)} Error launching persistent browser`, err);
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          reject(err);
        }
      });
  });
}

export interface BrowserIdentityOptions {
  identityMode?: 'DEDICATED_ACCOUNT' | 'GUEST_BEST_EFFORT' | 'BLOCKED_AUTH_REQUIRED';
  storageState?: Record<string, unknown>;
  userDataDir?: string;
}

async function createBrowserContext(
  url: string,
  correlationId: string,
  botType: BotType = 'google',
  identityOptions?: BrowserIdentityOptions
): Promise<Page> {
  const size = { width: 1280, height: 720 };
  const browserWindowSize = { width: size.width, height: size.height + 80 };

  // Google Meet is sensitive to browser fingerprinting before admission. Keep
  // its launch close to normal Chrome and reserve recording-heavy flags for
  // platforms that need them.
  const firstRunSuppressionArgs: string[] = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-first-run-ui',
    '--disable-default-browser-promo',
    '--disable-default-apps',
  ];

  const googleBrowserArgs: string[] = [
    ...firstRunSuppressionArgs,
    '--no-sandbox',
    '--disable-setuid-sandbox',
    `--window-size=${browserWindowSize.width},${browserWindowSize.height}`,
    '--auto-accept-this-tab-capture',
    '--autoplay-policy=no-user-gesture-required',
  ];

  const recordingBrowserArgs: string[] = [
    ...firstRunSuppressionArgs,
    '--enable-usermedia-screen-capturing',
    '--allow-http-screen-capture',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-web-security',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    `--window-size=${browserWindowSize.width},${browserWindowSize.height}`,
    '--auto-accept-this-tab-capture',
    '--enable-features=MediaRecorder',
    '--enable-audio-service-out-of-process',
    '--autoplay-policy=no-user-gesture-required',
  ];

  // Fake device args - only for Microsoft Teams
  // Teams needs fake devices to interact with pre-join screen toggles,
  // but actual recording is done via ffmpeg (X11 + PulseAudio)
  const fakeDeviceArgs: string[] = [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
  ];

  // Google Meet and Zoom use browser-based recording (getDisplayMedia + MediaRecorder)
  // and don't need fake devices:
  // - Google Meet: clicks "Continue without microphone and camera"
  // - Zoom: expects "Cannot detect your camera/microphone" notifications
  const browserArgs = botType === 'google'
    ? googleBrowserArgs
    : botType === 'microsoft'
      ? [...recordingBrowserArgs, ...fakeDeviceArgs]
      : recordingBrowserArgs;
  const ignoreDefaultArgs = botType === 'google'
    ? ['--mute-audio', '--enable-automation']
    : ['--mute-audio'];

  // Teams-specific display args: kiosk mode prevents address bar from showing in ffmpeg recording
  // Google Meet and Zoom don't need this since they use tab capture (getDisplayMedia)
  const displayArgs = botType === 'microsoft'
    ? ['--kiosk', '--start-maximized']
    : [];

  console.log(`${getCorrelationIdLog(correlationId)} Launching browser for ${botType} bot (fake devices: ${botType === 'microsoft'})`);

  const contextOptions = {
    ...(botType !== 'google' ? {
      permissions: ['camera', 'microphone'],
    } : {}),
    viewport: size,
    ignoreHTTPSErrors: true,
    // Record video only in development for debugging. Keep Google Meet's
    // anonymous admission context close to a regular incognito tab.
    ...(process.env.NODE_ENV === 'development' && botType !== 'google' && {
      recordVideo: {
        dir: './debug-videos/',
        size: size,
      },
    }),
  };

  const explicitUserDataDir = botType === 'google' ? identityOptions?.userDataDir?.trim() : undefined;
  const fallbackUserDataDir =
    botType === 'google' && !config.googleChromeCdpUrl
      ? config.googleChromeUserDataDir?.trim()
      : undefined;
  const resolvedUserDataDir = explicitUserDataDir || fallbackUserDataDir;

  if (resolvedUserDataDir) {
    const lockKey = path.resolve(resolvedUserDataDir);
    const shouldEnforceLock =
      identityOptions?.identityMode === 'DEDICATED_ACCOUNT' || Boolean(resolvedUserDataDir);

    if (shouldEnforceLock && activeProfileLocks.has(lockKey)) {
      throw new Error(`CHROME_START_FAILURE: Profile directory already locked (${lockKey})`);
    }
    if (shouldEnforceLock) {
      activeProfileLocks.add(lockKey);
    }

    console.log(`${getCorrelationIdLog(correlationId)} Launching Google bot with persistent Chrome profile`, {
      userDataDir: lockKey,
      identityMode: identityOptions?.identityMode || 'GUEST_BEST_EFFORT',
    });

    let context: BrowserContext | undefined;
    try {
      context = await launchPersistentContextWithTimeout(
        async () => await chromium.launchPersistentContext(lockKey, {
          ...contextOptions,
          headless: false,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: [
            ...browserArgs,
            ...displayArgs,
          ],
          ignoreDefaultArgs,
          executablePath: config.chromeExecutablePath,
        }),
        60000,
        correlationId
      );

      let lockReleased = false;
      const releaseLock = () => {
        if (!lockReleased) {
          lockReleased = true;
          activeProfileLocks.delete(lockKey);
        }
      };
      if (shouldEnforceLock) {
        context.on('close', releaseLock);
      }

      await installWebRtcAudioIntercept(context);
      const page = context.pages()[0] ?? await context.newPage();
      await resizeBrowserWindow(page, browserWindowSize, correlationId);
      await page.setViewportSize(size);
      attachBrowserErrorHandlers(context.browser(), context, page, correlationId);

      console.log(`${getCorrelationIdLog(correlationId)} Persistent browser launched successfully!`);

      return page;
    } catch (err) {
      if (context) {
        await context.close().catch(() => {});
      }
      if (shouldEnforceLock) {
        activeProfileLocks.delete(lockKey);
      }
      throw formatBrowserError('CHROME_START_FAILURE', err);
    }
  }

  const isGuestGoogleMode = botType === 'google' && identityOptions?.identityMode !== 'DEDICATED_ACCOUNT';
  const useDedicatedStorage =
    botType === 'google' &&
    identityOptions?.identityMode === 'DEDICATED_ACCOUNT' &&
    Boolean(identityOptions?.storageState);
  const resolvedStorageState = useDedicatedStorage ? (identityOptions!.storageState as any) : undefined;

  if (botType === 'google' && config.googleChromeCdpUrl && !(isGuestGoogleMode && config.googleGuestProxyUrl)) {
    console.log(`${getCorrelationIdLog(correlationId)} Connecting Google bot to external Chrome`, {
      cdpUrl: config.googleChromeCdpUrl,
    });

    try {
      const browser = await launchBrowserWithTimeout(
        async () => await chromium.connectOverCDP(config.googleChromeCdpUrl!),
        60000,
        correlationId
      );

      console.log(
        `${getCorrelationIdLog(correlationId)} Creating isolated CDP context (mode=${identityOptions?.identityMode || 'GUEST_BEST_EFFORT'}, dedicatedCredentials=${useDedicatedStorage})`
      );

      const context = await browser.newContext({
        ...contextOptions,
        permissions: ['camera', 'microphone'],
        ...(resolvedStorageState ? { storageState: resolvedStorageState } : {}),
      });
      await installWebRtcAudioIntercept(context);
      externalBrowserContexts.add(context);

      const page = await context.newPage();
      await resizeBrowserWindow(page, browserWindowSize, correlationId);
      await page.setViewportSize(size);
      attachBrowserErrorHandlers(browser, context, page, correlationId);

      console.log(`${getCorrelationIdLog(correlationId)} External Chrome connected successfully!`);

      return page;
    } catch (err) {
      throw formatBrowserError('CDP_CONNECTION_FAILURE', err);
    }
  }

  try {
    const browser = await launchBrowserWithTimeout(
      async () => await chromium.launch({
        headless: false,
        // Don't let Playwright install its own SIGTERM/SIGINT/SIGHUP handlers — they
        // close the browser immediately when the node process receives a signal, which
        // breaks our graceful shutdown (we want the in-flight recording to finish).
        // The app explicitly calls browser.close() when the recording is done.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: [
          ...browserArgs,
          ...displayArgs,
        ],
        ignoreDefaultArgs,
        executablePath: config.chromeExecutablePath,
        ...(isGuestGoogleMode && config.googleGuestProxyUrl
          ? { proxy: { server: config.googleGuestProxyUrl } }
          : {}),
      }),
      60000,
      correlationId
    );

    const context = await browser.newContext({
      ...contextOptions,
      ...(botType === 'google' ? { permissions: ['camera', 'microphone'] } : {}),
      ...(resolvedStorageState ? { storageState: resolvedStorageState } : {}),
    });

    // Grant permissions so Teams will play audio (Teams requires this unlike Google Meet)
    if (botType !== 'google') {
      await context.grantPermissions(['microphone', 'camera'], { origin: url });
    }

    const page = await context.newPage();

    // Attach common error handlers
    attachBrowserErrorHandlers(browser, context, page, correlationId);

    console.log(`${getCorrelationIdLog(correlationId)} Browser launched successfully!`);

    return page;
  } catch (err) {
    throw formatBrowserError('CHROME_START_FAILURE', err);
  }
}

export default createBrowserContext;
