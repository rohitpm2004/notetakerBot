import { execFile } from 'node:child_process';
import path from 'node:path';
import { JoinParams } from './AbstractMeetBot';
import { BotStatus, WaitPromise } from '../types';
import config from '../config';
import { RecordingUploadFailedError, UnsupportedMeetingError, WaitingAtLobbyRetryError } from '../error';
import { patchBotStatus } from '../services/botService';
import { handleUnsupportedMeetingError, handleWaitingAtLobbyError, MeetBotBase } from './MeetBotBase';
import { v4 } from 'uuid';
import { IUploader } from '../middleware/disk-uploader';
import { Logger } from 'winston';
import { browserLogCaptureCallback } from '../util/logger';
import { getWaitingPromise } from '../lib/promise';
import { retryActionWithWait } from '../util/resilience';
import { uploadDebugImage } from '../services/bugService';
import createBrowserContext, { isExternalBrowserContext } from '../lib/chromium';
import { GOOGLE_LOBBY_MODE_HOST_TEXT, GOOGLE_REQUEST_DENIED, GOOGLE_REQUEST_TIMEOUT } from '../constants';
import { getRecordingMimeTypesForExtension } from '../lib/recording';
import { getGoogleMeetDisplayName } from '../util/googleMeetDisplayName';

export class GoogleMeetBot extends MeetBotBase {
  private _logger: Logger;
  private _correlationId: string;
  public static activeBots: Map<string, GoogleMeetBot> = new Map();
  private currentWaitingPromise: WaitPromise | null = null;
  private abortLobbyWait: (() => void) | null = null;
  private stopRequested = false;
  public botId?: string;
  private capturedCaptions: string[] = [];
  private consoleErrors: string[] = [];
  private latestDiagnostics: Record<string, unknown> | undefined;

  private async runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise.catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async fillGuestNameInput(selector: string, displayName: string): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    try {
      const nameInput = this.page.locator(selector).first();
      if (!(await nameInput.isVisible({ timeout: 2500 }).catch(() => false))) {
        return false;
      }
      await nameInput.click({ timeout: 2000 }).catch(() => nameInput.click({ force: true }));
      await nameInput.fill('').catch(() => {});
      await nameInput.pressSequentially(displayName, { delay: 55 });
      const value = await nameInput.inputValue().catch(() => '');
      this._logger.info('Guest name typed interactively:', { success: value.trim().length > 0, value });
      return value.trim().length > 0;
    } catch (err) {
      this._logger.warn('Failed interactive guest name entry', { error: err });
      return false;
    }
  }

  private async closeBrowserSafely(reason: string): Promise<void> {
    const context = this.page?.context();
    if (!context) return;
    const browser = context.browser();
    if (isExternalBrowserContext(context)) {
      if (this.page && !this.page.isClosed()) {
        await this.runWithTimeout(this.page.close(), 4000);
      }
      await this.runWithTimeout(context.close(), 4000);
      this._logger.info(`External browser page and context closed (${reason})`);
    } else if (browser?.isConnected()) {
      await this.runWithTimeout(browser.close(), 5000);
      this._logger.info(`Browser closed (${reason})`);
    } else {
      await this.runWithTimeout(context.close(), 4000);
      this._logger.info(`Browser context closed (${reason})`);
    }
  }

  constructor(logger: Logger, correlationId: string) {
    super();
    this.slightlySecretId = v4();
    this._logger = logger;
    this._correlationId = correlationId;
  }

  private sanitizeDiagnosticText(raw: string): string {
    return (raw || '')
      .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED_TOKEN]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
      .replace(
        /([?&;\s"']?(?:token|access_token|refresh_token|id_token|cookie|set-cookie|authorization|secret|password|api_key|apikey|sid|ssid|hsid|apisid|sapisid)\s*[:=]\s*)("[^"]*"|'[^']*'|[^&\s;"']+)/gi,
        '$1[REDACTED]'
      )
      .replace(/"(password|token|secret|cookie|authorization|apiKey|sid)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
      .trim()
      .slice(0, 300);
  }

  private detectSecurityChallenge(pageUrl: string, pageText: string): boolean {
    const normalizedUrl = (pageUrl || '').toLowerCase();
    const normalizedText = (pageText || '').toLowerCase().replace(/\u2019/g, "'");
    return (
      normalizedUrl.includes('accounts.google.com/v3/signin/challenge') ||
      normalizedUrl.includes('accounts.google.com/signin/v2/challenge') ||
      normalizedUrl.includes('/sorry/') ||
      normalizedText.includes("verify it's you") ||
      normalizedText.includes("confirm you're human") ||
      normalizedText.includes('recaptcha') ||
      normalizedText.includes('captcha')
    );
  }

  private isGuestAccessRejectedText(pageText: string): boolean {
    const text = pageText || '';
    return (
      text.includes("You can't join this video call") ||
      text.includes('Your meeting is safe') ||
      text.includes('No one can join a meeting unless invited') ||
      text.includes('Return to home screen')
    );
  }

  private async checkPulseAudioReady(): Promise<boolean> {
    const pulseEnv = { ...process.env };
    if (config.googleChromeCdpUrl) {
      try {
        const cdpHost = new URL(config.googleChromeCdpUrl).hostname;
        pulseEnv.PULSE_SERVER = `tcp:${cdpHost}:4713`;
      } catch {}
    }

    return await new Promise<boolean>((resolve) => {
      execFile('pactl', ['info'], { env: pulseEnv, timeout: 2000 }, (err) => {
        resolve(!err);
      });
    });
  }

  private async collectSafeDiagnostics(userDataDir?: string): Promise<Record<string, unknown>> {
    const chromeMode: 'cdp' | 'persistent' | 'ephemeral' =
      userDataDir?.trim() || (!config.googleChromeCdpUrl && config.googleChromeUserDataDir?.trim())
        ? 'persistent'
        : config.googleChromeCdpUrl
          ? 'cdp'
          : 'ephemeral';

    let browserVersion = 'unknown';
    let userAgent = 'unknown';
    let osPlatform: string = process.platform;
    let cameraCount = 0;
    let audioInputCount = 0;
    let audioOutputCount = 0;

    try {
      if (this.page && !this.page.isClosed() && !this.stopRequested) {
        const ctxBrowser = this.page.context().browser();
        if (ctxBrowser) {
          browserVersion = ctxBrowser.version() || browserVersion;
        }

        const pageInfo = await this.runWithTimeout(
          this.page.evaluate(async () => {
            const ua = navigator.userAgent || 'unknown';
            const platform = navigator.platform || 'unknown';
            let videoinput = 0;
            let audioinput = 0;
            let audiooutput = 0;
            try {
              if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
                const devices = await navigator.mediaDevices.enumerateDevices();
                for (const device of devices) {
                  if (device.kind === 'videoinput') videoinput += 1;
                  else if (device.kind === 'audioinput') audioinput += 1;
                  else if (device.kind === 'audiooutput') audiooutput += 1;
                }
              }
            } catch {}
            return { ua, platform, videoinput, audioinput, audiooutput };
          }),
          2000
        );

        if (pageInfo) {
          userAgent = pageInfo.ua;
          osPlatform = pageInfo.platform;
          cameraCount = pageInfo.videoinput;
          audioInputCount = pageInfo.audioinput;
          audioOutputCount = pageInfo.audiooutput;
          if (browserVersion === 'unknown') {
            const match = userAgent.match(/Chrome\/([\d.]+)/);
            if (match) {
              browserVersion = match[1];
            }
          }
        }
      }
    } catch {}

    const pulseAudioReady = await this.checkPulseAudioReady().catch(() => false);

    return {
      browserVersion,
      chromeMode,
      userAgent,
      osPlatform,
      cameraCount,
      audioInputCount,
      audioOutputCount,
      pulseAudioReady,
      consoleErrors: [...this.consoleErrors],
      timestamp: new Date().toISOString(),
    };
  }

  private async ensureMediaDevicesDisabled(): Promise<void> {
    if (!this.page || this.page.isClosed()) return;
    try {
      const camBtn = this.page
        .locator('button[aria-label*="Turn off camera" i], [role="button"][aria-label*="Turn off camera" i]')
        .first();
      if (await camBtn.isVisible({ timeout: 500 }).catch(() => false)) {
        await camBtn.click({ force: true }).catch(() => {});
        this._logger.info('Explicitly disabled camera before joining.');
      }

      const micBtn = this.page
        .locator('button[aria-label*="Turn off microphone" i], [role="button"][aria-label*="Turn off microphone" i]')
        .first();
      if (await micBtn.isVisible({ timeout: 500 }).catch(() => false)) {
        await micBtn.click({ force: true }).catch(() => {});
        this._logger.info('Explicitly muted microphone before joining.');
      }
    } catch {}
  }

  public async stop(): Promise<boolean> {
    this._logger.info(`Explicit stop requested for bot ${this.botId}`);
    this.stopRequested = true;
    try {
      this.abortLobbyWait?.();

      if (this.page && !this.page.isClosed()) {
        await this.runWithTimeout(
          this.page.evaluate(({ slightlySecretId }: { slightlySecretId: string }) => {
            if (typeof (window as any).screenAppStopRecording === 'function') {
              (window as any).screenAppStopRecording();
              return;
            }
            const leaveBtn = document.querySelector('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"]') as HTMLButtonElement | null;
            if (leaveBtn) leaveBtn.click();
            if (typeof (window as any).screenAppMeetEnd === 'function') {
              (window as any).screenAppMeetEnd(slightlySecretId);
            }
          }, { slightlySecretId: this.slightlySecretId }),
          2500
        );
      }

      if (this.currentWaitingPromise) {
        this.currentWaitingPromise.resolveEarly();
      }

      // If page.evaluate stalled (frozen renderer), still force-close the page/context so the bot drops out of the call immediately.
      if (this.page && !this.page.isClosed()) {
        await new Promise((r) => setTimeout(r, 800));
        if (this.page && !this.page.isClosed()) {
          await this.closeBrowserSafely('explicit stop fallback');
        }
      }
      return true;
    } catch (err) {
      this._logger.error('Error stopping bot:', err);
      this.currentWaitingPromise?.resolveEarly();
      await this.closeBrowserSafely('explicit stop error').catch(() => {});
      return false;
    }
  }

  async join({ url, name, bearerToken, teamId, timezone, userId, eventId, botId, uploader, identityMode, botIdentityId, storageState, userDataDir }: JoinParams): Promise<void> {
    this.botId = botId;
    this.consoleErrors = [];
    this.latestDiagnostics = undefined;
    if (botId) {
      GoogleMeetBot.activeBots.set(botId, this);
    }
    const _state: BotStatus[] = ['processing'];

    const handleUpload = async () => {
      this._logger.info('Begin recording upload to server', { userId, teamId });
      const uploadResult = await uploader.uploadRecordingToRemoteStorage();
      this._logger.info('Recording upload result', { uploadResult, userId, teamId });
      return uploadResult;
    };

    try {
      const pushState = (st: BotStatus) => _state.push(st);
      await this.joinMeeting({ url, name, bearerToken, teamId, timezone, userId, eventId, botId, uploader, identityMode, botIdentityId, storageState, userDataDir, pushState });

      // Finish the upload from the temp video
      const uploadResult = await handleUpload();

      if (_state.includes('finished') && !uploadResult) {
        _state.splice(_state.indexOf('finished'), 1, 'failed');
        throw new RecordingUploadFailedError('Google Meet recording completed but upload failed');
      }

      await patchBotStatus({ botId, eventId, provider: 'google', status: _state, token: bearerToken }, this._logger);
    } catch(error) {
      if (!_state.includes('finished') && !_state.includes('failed'))
        _state.push('failed');

      if (!this.latestDiagnostics) {
        this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      }

      const errMessage = this.sanitizeDiagnosticText((error as any)?.message || String(error));
      await patchBotStatus({
        botId,
        eventId,
        provider: 'google',
        status: _state,
        token: bearerToken,
        error: errMessage,
        message: errMessage,
        diagnostics: this.latestDiagnostics,
      }, this._logger);
      
      if (error instanceof WaitingAtLobbyRetryError) {
        await handleWaitingAtLobbyError({ token: bearerToken, botId, eventId, provider: 'google', error }, this._logger);
      }

      if (error instanceof UnsupportedMeetingError) {
        await handleUnsupportedMeetingError({ token: bearerToken, botId, eventId, provider: 'google', error }, this._logger);
      }

      throw error;
    } finally {
      // Guarantee chrome subprocess tree is reaped regardless of exit path.
      // No-op if a deeper code path already closed the browser.
      try {
        await this.closeBrowserSafely('join finally');
      } catch (cleanupErr) {
        this._logger.warn('Browser cleanup in join finally failed (non-fatal)', { error: cleanupErr });
      } finally {
        if (this.botId) {
          GoogleMeetBot.activeBots.delete(this.botId);
        }
      }
    }
  }

  private async joinMeeting({ url, name, bearerToken, teamId, userId, eventId, botId, pushState, uploader, identityMode, botIdentityId, storageState, userDataDir }: JoinParams & { pushState(state: BotStatus): void }): Promise<void> {
    this._logger.info(`Launching isolated browser context (identityMode=${identityMode || 'GUEST_BEST_EFFORT'}, botIdentityId=${botIdentityId || 'guest'})...`);

    this.page = await createBrowserContext(url, this._correlationId, 'google', {
      identityMode,
      storageState,
      userDataDir,
    });

    this.page.on('console', (msg: any) => {
      if (msg.type() === 'error') {
        const sanitized = this.sanitizeDiagnosticText(msg.text());
        if (sanitized && this.consoleErrors.length < 10) {
          this.consoleErrors.push(sanitized);
        }
      }
    });
    this.page.on('pageerror', (err: Error) => {
      const sanitized = this.sanitizeDiagnosticText(err?.message || String(err));
      if (sanitized && this.consoleErrors.length < 10) {
        this.consoleErrors.push(sanitized);
      }
    });
    this.page.on('response', async (res: any) => {
      try {
        const status = res.status();
        if (status >= 400) {
          const parsedUrl = new URL(res.url());
          const entry = `HTTP ${status} ${parsedUrl.origin}${parsedUrl.pathname}`;
          if (this.consoleErrors.length < 15 && !this.consoleErrors.includes(entry)) {
            this.consoleErrors.push(entry);
          }
          if (status === 403 || status === 401 || status >= 500) {
            let bodyHint = '';
            if (parsedUrl.hostname.includes('meet.google.com') && parsedUrl.pathname.includes('/$rpc/')) {
              const rawBody = await res.text().catch(() => '');
              bodyHint = rawBody ? ` body=${this.sanitizeDiagnosticText(rawBody).slice(0, 180)}` : '';
            }
            this._logger.warn(`[MEET-HTTP-ERROR] ${entry}${bodyHint}`);
          }
        }
      } catch {}
    });

    this._logger.info('Navigating to Google Meet URL...');
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });

    const nameInputSelector = 'input[placeholder*="name" i], input[aria-label*="name" i], input[type="text"]';
    const clickPreJoinButtonsIfPresent = async (timeout = 5000) => {
      // Handle "Continue as guest" button on modern Google Meet landing
      try {
        const continueAsGuestBtn = this.page.getByRole('button', { name: /Continue as guest/i }).first();
        if (await continueAsGuestBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          this._logger.info('Clicking "Continue as guest" button...');
          await continueAsGuestBtn.click().catch(() => {});
          await this.page.waitForTimeout(1500);
        }
      } catch (e) {}

      const continueWithoutDevicesButton = this.page
        .locator('button')
        .filter({ hasText: /Continue without microphone and camera|Ohne Mikrofon und Kamera fortfahren/i })
        .first();

      const hasContinuePrompt = await continueWithoutDevicesButton.isVisible({ timeout }).catch(() => false);
      if (hasContinuePrompt) {
        this._logger.info('Clicking Continue without microphone and camera button...');
        await continueWithoutDevicesButton.click();
        return true;
      }

      return false;
    };

    const waitForPreJoinReady = async () => {
      await clickPreJoinButtonsIfPresent();
      await Promise.race([
        this.page.locator(nameInputSelector).first().waitFor({ state: 'visible', timeout: 8000 }),
        this.page.getByRole('button', { name: /Join now|Ask to join|Join anyway/i }).first().waitFor({ state: 'visible', timeout: 8000 })
      ]).catch(() => {});
    };

    try {
      await waitForPreJoinReady();
    } catch (dismissError) {
      this._logger.info('Pre-join dialogs handled or ready to join...');
    }

    const verifyItIsOnGoogleMeetPage = async (): Promise<'SECURITY_CHALLENGE' | 'GUEST_ACCESS_REJECTED' | 'SIGN_IN_PAGE' | 'GOOGLE_MEET_PAGE' | 'UNSUPPORTED_PAGE' | null> => {
      try {
        const detectSignInPage = async () => {
          let result = false;
          const url = await this.page.url();
          if (url.startsWith('https://accounts.google.com/')) {
            this._logger.info('Google Meet bot is on the sign in page...', { userId, teamId });
            result = true;
          }
          const signInPage = await this.page.locator('h1', { hasText: 'Sign in' });
          if (await signInPage.count() > 0 && await signInPage.isVisible()) {
            this._logger.info('Google Meet bot is on the page with "Sign in" heading...', { userId, teamId });
            result = result && true;
          }
          return result;
        };

        const pageUrl = await this.page.url();
        const pageText = await this.page.evaluate(() => document.body.innerText).catch(() => '');
        this._logger.info(`[PAGE-DIAGNOSTIC] URL=${pageUrl} Text=${JSON.stringify(pageText.slice(0, 300))}`);
        await this.page.screenshot({ path: '/usr/src/app/assets/screenshots/diagnostic_page.png' }).catch(() => {});

        if (this.detectSecurityChallenge(pageUrl, pageText)) {
          this._logger.error('Google presented a security/CAPTCHA challenge.', { userId, teamId, pageUrl });
          return 'SECURITY_CHALLENGE';
        }

        if (this.isGuestAccessRejectedText(pageText)) {
          this._logger.error('Google Meet blocked anonymous entry: "You can\'t join this video call"', { userId, teamId, pageUrl });
          return 'GUEST_ACCESS_REJECTED';
        }

        if (pageUrl.includes('workspace.google.com')) {
          this._logger.error('Google Meet redirected away to Google Workspace landing page', { userId, teamId, pageUrl });
          return 'UNSUPPORTED_PAGE';
        }

        if (!pageUrl.includes('meet.google.com')) {
          const signInPage = await detectSignInPage();
          return signInPage ? 'SIGN_IN_PAGE' : 'UNSUPPORTED_PAGE';
        }
        return 'GOOGLE_MEET_PAGE';
      } catch(e) {
        this._logger.error('Error verifying if Google Meet bot is on the Google Meet page...', { error: e, message: e?.message });
        return null;
      }
    };

    const googleMeetPageStatus = await verifyItIsOnGoogleMeetPage();
    if (googleMeetPageStatus === 'SECURITY_CHALLENGE') {
      this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      throw new UnsupportedMeetingError(
        'GOOGLE_SECURITY_CHALLENGE: Google presented a sign-in security or human verification challenge.',
        'SIGN_IN_PAGE'
      );
    }

    if (googleMeetPageStatus === 'SIGN_IN_PAGE') {
      this._logger.info('Exiting immediately: meeting requires authentication (not retrying guest loop)', { googleMeetPageStatus, identityMode, userId, teamId });
      this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      throw new UnsupportedMeetingError('Meeting requires Google sign-in: invite a dedicated assistant account or authorize the Workspace bot pool.', googleMeetPageStatus);
    }

    if (googleMeetPageStatus === 'GUEST_ACCESS_REJECTED') {
      this._logger.error('Google Meet blocked guest entry: host restricted access or disabled knocking.', { googleMeetPageStatus, identityMode, userId, teamId });
      this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      throw new UnsupportedMeetingError(
        'GUEST_ACCESS_REJECTED: Google Meet disabled anonymous guest entry ("You can\'t join this video call"). Organizer invitation or dedicated Workspace assistant authorization is required.',
        'UNSUPPORTED_PAGE'
      );
    }

    if (googleMeetPageStatus === 'UNSUPPORTED_PAGE') {
      this._logger.error('Google Meet blocked guest entry: host restricted access or disabled knocking.', { googleMeetPageStatus, identityMode, userId, teamId });
      this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      throw new UnsupportedMeetingError('Google Meet disabled anonymous guest entry ("You can\'t join this video call"). Organizer invitation or dedicated Workspace assistant authorization is required.', googleMeetPageStatus);
    }

    const displayName = getGoogleMeetDisplayName(name);
    if (displayName !== name?.trim()) {
      this._logger.info('Adjusted Google Meet display name before joining...', {
        originalName: name,
        displayName,
        userId,
        teamId
      });
    }

    let joinedMeeting = false;
    const maxJoinRequestAttempts = Math.max(1, config.googleAnonymousJoinRequestAttempts);
    try {
      for (let joinRequestAttempt = 1; joinRequestAttempt <= maxJoinRequestAttempts; joinRequestAttempt++) {
        if (joinRequestAttempt > 1) {
          this._logger.info('Retrying anonymous Google Meet join request...', {
            joinRequestAttempt,
            maxJoinRequestAttempts,
            userId,
            teamId
          });

          await this.page.goto(url, { waitUntil: 'domcontentloaded' });

          try {
            await waitForPreJoinReady();
          } catch (dismissError) {
            this._logger.info('Continue without microphone and camera button is probably missing during retry!...');
          }
        }

        this._logger.info('Checking if name input or direct join button is ready...', {
          joinRequestAttempt,
          maxJoinRequestAttempts
        });

        // Click "Continue as guest" if present on Google Meet landing
        try {
          const continueAsGuestBtn = this.page.locator('button:has-text("Continue as guest"), [aria-label*="Continue as guest" i]').first();
          if (await continueAsGuestBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            this._logger.info('Clicking "Continue as guest" button before name check...');
            await continueAsGuestBtn.click({ force: true }).catch(() => {});
            await this.page.waitForTimeout(1000);
          }
        } catch {}

        // Check if name input is required (for guest joins) or if we are already signed in and ready to join
        let isNameInputNeeded = false;
        try {
          const nameInputLocator = this.page.locator(nameInputSelector).first();
          for (let i = 0; i < 8; i++) {
            if (await nameInputLocator.isVisible().catch(() => false)) {
              isNameInputNeeded = true;
              break;
            }
            const hasInputInDom = await this.page.evaluate(() => {
              const inputs = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
              return inputs.some(i => !(i as any).disabled && (i as HTMLElement).offsetParent !== null);
            }).catch(() => false);
            if (hasInputInDom) {
              isNameInputNeeded = true;
              break;
            }
            await this.page.waitForTimeout(500);
          }
        } catch {}

        // Dismiss any initial modal/alert dialogs ("Camera not found", "Mic not found", "Dismiss", "Got it", "Not now")
        // Never match Meet's "Close and return to all sign in options" guest panel button.
        try {
          const dismissBtns = this.page.locator('button:has-text("Dismiss"), button:has-text("Got it"), button:has-text("Not now"), [role="dialog"] button[aria-label*="close" i], [role="alertdialog"] button[aria-label*="close" i]');
          const count = await dismissBtns.count();
          for (let i = 0; i < count; i++) {
            const btn = dismissBtns.nth(i);
            if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
              await btn.click({ force: true }).catch(() => {});
              this._logger.info('Dismissed pre-join modal dialog.');
              await this.page.waitForTimeout(500);
            }
          }
        } catch {}

        // Mute mic and turn off camera preview before joining
        await this.ensureMediaDevicesDisabled();

        if (isNameInputNeeded) {
          this._logger.info('Guest mode: Typing display name naturally into guest input field...', { displayName });
          await this.fillGuestNameInput(nameInputSelector, displayName);
          await this.page.waitForTimeout(800);
        } else {
          this._logger.info('Authenticated session or direct pre-join: Name input not needed, proceeding directly to join button...', {
            joinRequestAttempt,
            maxJoinRequestAttempts
          });
        }

        await retryActionWithWait(
          'Clicking the "Ask to join" button',
          async () => {
            const pageState = await this.page.evaluate(() => ({
              url: window.location.href,
              body: document.body.innerText || '',
            })).catch(() => ({ url: this.page.url(), body: '' }));

            if (this.detectSecurityChallenge(pageState.url, pageState.body)) {
              this._logger.error('Google presented a security/CAPTCHA challenge before join.');
              throw new UnsupportedMeetingError(
                'GOOGLE_SECURITY_CHALLENGE: Google presented a sign-in security or human verification challenge.',
                'SIGN_IN_PAGE'
              );
            }

            // Check if Google Meet blocked entry due to Host Controls (meeting locked)
            if (this.isGuestAccessRejectedText(pageState.body)) {
              this._logger.error('Google Meet denied anonymous guest entry ("You can\'t join this video call").');
              throw new UnsupportedMeetingError(
                'GUEST_ACCESS_REJECTED: Google Meet denied anonymous guest entry ("You can\'t join this video call"). Authenticate a dedicated bot Google account in Settings -> Dedicated Bot Identity Pool, or have the host invite/admit the assistant.',
                'UNSUPPORTED_PAGE'
              );
            }

            // Check if pre-join auto-admitted to lobby or meeting
            const isInCallOrLobby = await this.page.evaluate(() => {
              const body = document.body.innerText || '';
              return body.includes('Asking to join') || 
                     body.includes('You\'ll join the call') || 
                     body.includes('Leave call') ||
                     !!document.querySelector('button[aria-label="Leave call"]');
            }).catch(() => false);

            if (isInCallOrLobby) {
              this._logger.info('Already transitioned to lobby or meeting pre-click.', {
                joinRequestAttempt,
                maxJoinRequestAttempts
              });
              return;
            }

            // Dismiss any pre-join alert dialogs (never close the guest name panel itself)
            try {
              const closeBtns = this.page.locator('[role="dialog"] button[aria-label*="close" i], [role="alertdialog"] button[aria-label*="close" i], button:has-text("Dismiss"), button:has-text("Not now")');
              const count = await closeBtns.count();
              for (let i = 0; i < count; i++) {
                const btn = closeBtns.nth(i);
                if (await btn.isVisible().catch(() => false)) {
                  await btn.click({ force: true }).catch(() => {});
                }
              }
            } catch {}

            // Click "Continue as guest" if Meet rendered the guest landing button after domcontentloaded
            try {
              const guestBtn = this.page.locator('button:has-text("Continue as guest"), [aria-label*="Continue as guest" i]').first();
              if (await guestBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
                this._logger.info('Clicking late-rendered "Continue as guest" button...');
                await guestBtn.click({ force: true }).catch(() => {});
                await this.page.waitForTimeout(1500);
                // Type guest name naturally so "Ask to join" / "Join now" becomes enabled
                const filledAfterGuest = await this.fillGuestNameInput(nameInputSelector, displayName);
                if (filledAfterGuest) {
                  await this.page.waitForTimeout(500);
                  this._logger.info('Filled guest display name after "Continue as guest": ' + displayName);
                }
              }
            } catch {}

            // Re-assert camera and microphone remain disabled before clicking join
            await this.ensureMediaDevicesDisabled();

            // Using the Order of most probable detection ('Join now' prioritized for authenticated sessions)
            const allButtons = await this.page.evaluate(() => {
              return Array.from(document.querySelectorAll('button, [role="button"]')).map(b => ({
                tag: b.tagName,
                text: ((b as HTMLElement).innerText || b.textContent || '').trim().replace(/\n/g, ' '),
                ariaLabel: b.getAttribute('aria-label'),
                disabled: b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true' || (b as any).disabled,
                visible: b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0
              })).filter(b => b.visible);
            }).catch(() => []);
            this._logger.info('[DEBUG-VISIBLE-BUTTONS] ' + JSON.stringify(allButtons));

            const possibleTexts = [
              'Join now',
              'Ask to join',
              'Join anyway',
              'Teilnahme erbitten',
              'Jetzt teilnehmen',
              'Trotzdem teilnehmen',
            ];

            let buttonClicked = false;

            // Strategy 1: Playwright getByRole button
            for (const text of possibleTexts) {
              try {
                const btn = this.page.getByRole('button', { name: new RegExp(text, 'i') }).first();
                if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) {
                  let isDisabled = await btn.isDisabled().catch(() => false);
                  if (isDisabled) {
                    this._logger.info(`Button "${text}" is disabled. Ensuring guest name is typed...`);
                    await this.fillGuestNameInput(nameInputSelector, displayName);
                    await this.page.waitForTimeout(500);
                    isDisabled = await btn.isDisabled().catch(() => false);
                    if (isDisabled) {
                      continue;
                    }
                  }
                  await btn.click({ timeout: 3000 }).catch(() => btn.click({ force: true, timeout: 3000 }));
                  buttonClicked = true;
                  this._logger.info(`Success clicked using Playwright getByRole "${text}" action...`, {
                    joinRequestAttempt,
                    maxJoinRequestAttempts
                  });
                  break;
                }
              } catch (e) {}
            }

            // Strategy 2: Search all button and role="button" elements in DOM
            if (!buttonClicked) {
              for (const text of possibleTexts) {
                try {
                  const clickedByDomText = await this.page.evaluate((buttonText: string) => {
                    const elements = Array.from(document.querySelectorAll('button, [role="button"], div[role="button"], span'));
                    const target = elements.find((element) => {
                      const rect = element.getBoundingClientRect();
                      const visible = rect.width > 0 && rect.height > 0;
                      if (!visible) return false;
                      const htmlElem = element as HTMLElement;
                      const content = (htmlElem.innerText || htmlElem.textContent || '').trim().toLowerCase();
                      const isMatch = content === buttonText.toLowerCase() || content.includes(buttonText.toLowerCase());
                      if (!isMatch) return false;
                      const isDisabled = htmlElem.hasAttribute('disabled') || 
                                         htmlElem.getAttribute('aria-disabled') === 'true' ||
                                         (htmlElem as any).disabled;
                      return !isDisabled;
                    });

                    if (!target) return false;
                    const clickTarget = (target.closest('button, [role="button"]') || target) as HTMLElement;
                    clickTarget.click();
                    return true;
                  }, text);

                  if (clickedByDomText) {
                    buttonClicked = true;
                    this._logger.info(`Success clicked using DOM evaluate "${text}" action...`, {
                      joinRequestAttempt,
                      maxJoinRequestAttempts
                    });
                    break;
                  }

                  const button = this.page.locator('button, [role="button"]').filter({ hasText: new RegExp(text, 'i') }).first();
                  if (await button.isVisible({ timeout: 2000 }).catch(() => false)) {
                    await button.click({ force: true, timeout: 3000 });
                    buttonClicked = true;
                    this._logger.info(`Success clicked using locator filter "${text}" action...`, {
                      joinRequestAttempt,
                      maxJoinRequestAttempts
                    });
                    break;
                  }
                } catch(err) {
                  this._logger.warn(`Unable to click using "${text}" action...`);
                }
              }
            }

            // Throws to initiate retries
            if (!buttonClicked) {
              throw new Error('Unable to complete the join action...');
            }
          },
          this._logger,
          3,
          15000,
          async () => {
            await uploadDebugImage(await this.page.screenshot({ type: 'png', fullPage: true }), 'ask-to-join-button-click', userId, this._logger, botId);
          }
        );

        await clickPreJoinButtonsIfPresent();

        // Do this to ensure meeting bot has joined the meeting
        const wanderingTime = config.guestAdmissionTimeoutSeconds * 1000;

        let waitTimeout: NodeJS.Timeout;
        let waitInterval: NodeJS.Timeout;
        let redirectedFromMeetUrl: string | undefined;
        let redirectedFromMeetBodyText: string | undefined;
        let lobbyRequestTimedOut = false;
        let timedOutWaitingForAdmission = false;
        let emittedWaitingForAdmission = false;
        let terminalRejectionError: UnsupportedMeetingError | null = null;
        let waitingSettled = false;

        const waitAtLobbyPromise = new Promise<boolean>((resolveWaiting) => {
          const finishWaiting = (admitted: boolean) => {
            if (waitingSettled) return;
            waitingSettled = true;
            this.abortLobbyWait = null;
            clearInterval(waitInterval);
            clearTimeout(waitTimeout);
            resolveWaiting(admitted);
          };

          this.abortLobbyWait = () => finishWaiting(false);
          if (this.stopRequested) {
            finishWaiting(false);
            return;
          }

          waitTimeout = setTimeout(() => {
            timedOutWaitingForAdmission = true;
            finishWaiting(false);
          }, wanderingTime);

          waitInterval = setInterval(async () => {
            if (waitingSettled) return;
            try {
              const currentUrl = this.page.url();
              if (!currentUrl.includes('meet.google.com')) {
                redirectedFromMeetUrl = currentUrl;
                redirectedFromMeetBodyText = await this.page.evaluate(() => document.body.innerText).catch(() => '');
                this._logger.error('Google Meet Bot was redirected away from the meeting while waiting for admission...', {
                  currentUrl,
                  bodyText: redirectedFromMeetBodyText,
                  userId,
                  teamId,
                  joinRequestAttempt,
                  maxJoinRequestAttempts
                });

                if (this.detectSecurityChallenge(currentUrl, redirectedFromMeetBodyText || '')) {
                  terminalRejectionError = new UnsupportedMeetingError(
                    'GOOGLE_SECURITY_CHALLENGE: Google redirected to a security/CAPTCHA verification challenge while waiting for admission.',
                    'SIGN_IN_PAGE'
                  );
                } else if (this.isGuestAccessRejectedText(redirectedFromMeetBodyText || '')) {
                  terminalRejectionError = new UnsupportedMeetingError(
                    'GUEST_ACCESS_REJECTED: Google Meet blocked anonymous guest entry while waiting for admission.',
                    'UNSUPPORTED_PAGE'
                  );
                }

                try {
                  await uploadDebugImage(await this.page.screenshot({ type: 'png', fullPage: true }), 'google-meet-redirected-away', userId, this._logger, botId);
                } catch (debugImageError) {
                  this._logger.warn('Unable to upload Google Meet redirect debug image...', { error: debugImageError });
                }

                finishWaiting(false);
                return;
              }

              const currentBodyText = await this.page.evaluate(() => document.body.innerText).catch(() => '');
              if (this.detectSecurityChallenge(currentUrl, currentBodyText)) {
                terminalRejectionError = new UnsupportedMeetingError(
                  'GOOGLE_SECURITY_CHALLENGE: Google presented a security/CAPTCHA verification challenge while waiting for admission.',
                  'SIGN_IN_PAGE'
                );
                finishWaiting(false);
                return;
              }

              if (this.isGuestAccessRejectedText(currentBodyText)) {
                terminalRejectionError = new UnsupportedMeetingError(
                  'GUEST_ACCESS_REJECTED: Google Meet blocked anonymous guest entry ("You can\'t join this video call").',
                  'UNSUPPORTED_PAGE'
                );
                finishWaiting(false);
                return;
              }

            const detectLobbyModeHostWaitingText = async (): Promise<'WAITING_FOR_HOST_TO_ADMIT_BOT' | 'WAITING_REQUEST_TIMEOUT' | 'LOBBY_MODE_NOT_ACTIVE' | 'UNABLE_TO_DETECT_LOBBY_MODE'> => {
              try {
                const requestTimeoutTexts = [
                  GOOGLE_REQUEST_TIMEOUT,
                  'Niemand hat auf Ihre Teilnahmeanfrage geantwortet',
                ];
                for (const text of requestTimeoutTexts) {
                  const lobbyModeRequestTimeoutText = await this.page.getByText(text);
                  if (await lobbyModeRequestTimeoutText.count() > 0 && await lobbyModeRequestTimeoutText.first().isVisible()) {
                    return 'WAITING_REQUEST_TIMEOUT';
                  }
                }

                const lobbyHostWaitingTexts = [
                  GOOGLE_LOBBY_MODE_HOST_TEXT,
                  'Bitte warten Sie, bis Sie vom Organisator',
                  'Asking to join',
                  "You'll join the call when someone lets you in",
                ];
                for (const text of lobbyHostWaitingTexts) {
                  const lobbyModeHostWaitingText = await this.page.getByText(text);
                  if (await lobbyModeHostWaitingText.count() > 0 && await lobbyModeHostWaitingText.first().isVisible()) {
                    return 'WAITING_FOR_HOST_TO_ADMIT_BOT';
                  }
                }

                return 'LOBBY_MODE_NOT_ACTIVE';
              }
              catch (e) {
                this._logger.error('Error detecting lobby mode host waiting text...', { error: e, message: e?.message });
                return 'UNABLE_TO_DETECT_LOBBY_MODE';
              }
            };

            let botWasDeniedAccess = false;
            try {
              const deniedText = await this.page.getByText(GOOGLE_REQUEST_DENIED);
              if (await deniedText.count() > 0 && await deniedText.isVisible()) {
                botWasDeniedAccess = true;
              }
            } catch {}

            if (botWasDeniedAccess) {
              this._logger.info('Google Meet Bot is denied access to the meeting...', { userId, teamId });
              finishWaiting(false);
              return;
            }

            const lobbyModeHostWaitingText = await detectLobbyModeHostWaitingText();
            if (lobbyModeHostWaitingText === 'WAITING_REQUEST_TIMEOUT') {
              this._logger.info('Lobby Mode: Google Meet Bot join request timed out...', { userId, teamId });
              lobbyRequestTimedOut = true;
              finishWaiting(false);
              return;
            }

            if (lobbyModeHostWaitingText === 'WAITING_FOR_HOST_TO_ADMIT_BOT') {
              this._logger.info('Lobby Mode: Google Meet Bot is waiting for the host to admit it...', { userId, teamId });
              if (!emittedWaitingForAdmission) {
                emittedWaitingForAdmission = true;
                pushState('waiting_for_admission');
                await patchBotStatus(
                  { botId, eventId, provider: 'google', status: ['waiting_for_admission'], token: bearerToken || '' },
                  this._logger
                ).catch(() => {});
              }
              return;
            }

            let peopleElement;
            let callButtonElement;

            try {
              peopleElement = await this.page.locator('button[aria-label^="People"], button[aria-label^="Personen"]').first().isVisible({ timeout: 500 }).catch(() => false);
            } catch(e) {
              this._logger.error(
                'wait error', { error: e }
              );
              //do nothing
            }

            try {
              callButtonElement = await this.page.locator('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"]').first().isVisible({ timeout: 500 }).catch(() => false);
            } catch(e) {
              this._logger.error(
                'wait error', { error: e }
              );
              //do nothing
            }

            if (peopleElement || callButtonElement) {
              // Additional check: Verify we can actually see participants (not just UI buttons)
              // The "Leave call" button can exist even in lobby waiting state
              try {
                const participantCountDetected = await this.page.evaluate(() => {
                  try {
                    // Look for People button with participant count
                    const peopleButton = document.querySelector('button[aria-label^="People"]');
                    if (peopleButton) {
                      const ariaLabel = peopleButton.getAttribute('aria-label');
                      // Check if we can see participant count (e.g., "People - 2 joined")
                      const match = ariaLabel?.match(/People.*?(\d+)/);
                      if (match && parseInt(match[1]) >= 1) {
                        return true;
                      }
                    }

                    // Alternative: Check if participant count is visible in the DOM
                    const allButtons = Array.from(document.querySelectorAll('button'));
                    for (const btn of allButtons) {
                      const label = btn.getAttribute('aria-label');
                      if (label && /People.*?\d+/.test(label)) {
                        return true;
                      }
                    }

                    // Fallback: Check for text that indicates we're in the call
                    const bodyText = document.body.innerText;
                    if (bodyText.includes('You have joined the call') ||
                        bodyText.includes('other person in the call') ||
                        bodyText.includes('people in the call') ||
                        bodyText.includes('Du nimmst an diesem Anruf teil') ||
                        bodyText.includes('Der Anruf hat einen weiteren Teilnehmer') ||
                        bodyText.includes('Teilnehmer sind beigetreten')) {
                      return true;
                    }

                    // Fallback: Check for Leave call button which indicates we're in a call
                    const leaveCallButton = document.querySelector('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"]');
                    if (leaveCallButton) {
                      // If we have Leave call button AND no lobby mode text, we're likely in the call
                      const hasLobbyText = bodyText.includes('Asking to join') ||
                                          bodyText.includes('You\'re the only one here') ||
                                          bodyText.includes('Teilnahme erbitten') ||
                                          bodyText.includes('Bitte warten Sie, bis Sie vom Organisator');
                      if (!hasLobbyText) {
                        return true;
                      }
                    }

                    return false;
                  } catch (e) {
                    return false;
                  }
                });

                if (participantCountDetected) {
                  this._logger.info('Google Meet Bot is entering the meeting...', { userId, teamId });
                  finishWaiting(true);
                  return;
                } else {
                  this._logger.info('People button found but participant count not visible yet - continuing to wait...', { userId, teamId });
                  return;
                }
              } catch (e) {
                this._logger.error('Error checking participant visibility', { error: e });
                return;
              }
            }
          } catch(e) {
            this._logger.error(
              'wait error', { error: e }
            );
            // Do nothing
          }
        }, 2000);
      });

      const waitingAtLobbySuccess = await waitAtLobbyPromise;
      if (waitingAtLobbySuccess) {
        joinedMeeting = true;
        break;
      }

      if (!waitingAtLobbySuccess) {
        if (this.stopRequested) {
          throw new WaitingAtLobbyRetryError('Bot stopped by user while waiting for admission.', '', false, 0);
        }
        if (terminalRejectionError) {
          throw terminalRejectionError;
        }

        const bodyText = redirectedFromMeetBodyText ?? await this.page.evaluate(() => document.body.innerText).catch(() => '');

        if (this.isGuestAccessRejectedText(bodyText || '')) {
          throw new UnsupportedMeetingError(
            'GUEST_ACCESS_REJECTED: Google Meet blocked anonymous guest entry ("You can\'t join this video call").',
            'UNSUPPORTED_PAGE'
          );
        }

        const userDenied = (bodyText || '')?.includes(GOOGLE_REQUEST_DENIED);

        this._logger.error('Cant finish wait at the lobby check', {
          userDenied,
          waitingAtLobbySuccess,
          redirectedFromMeetUrl,
          lobbyRequestTimedOut,
          timedOutWaitingForAdmission,
          joinRequestAttempt,
          maxJoinRequestAttempts,
          bodyText
        });

        if (userDenied) {
          throw new WaitingAtLobbyRetryError(
            'HOST_DENIED: Someone in the call denied your request to join.',
            bodyText ?? '',
            false,
            0
          );
        }

        if (lobbyRequestTimedOut || timedOutWaitingForAdmission) {
          throw new WaitingAtLobbyRetryError(
            `GUEST_ADMISSION_TIMEOUT: Host did not admit the bot within ${config.guestAdmissionTimeoutSeconds}s.`,
            bodyText ?? '',
            false,
            0
          );
        }

        const shouldRetryJoinRequest =
          joinRequestAttempt < maxJoinRequestAttempts &&
          Boolean(redirectedFromMeetUrl);

        if (shouldRetryJoinRequest) {
          continue;
        }

        const errorMessage = redirectedFromMeetUrl ?
          `Google Meet bot was redirected away from the meeting while waiting for admission: ${redirectedFromMeetUrl}` :
          'GUEST_ADMISSION_TIMEOUT: Google Meet bot could not enter the meeting...';
        throw new WaitingAtLobbyRetryError(errorMessage, bodyText ?? '', false, 0);
      }
      }

      if (!joinedMeeting) {
        throw new WaitingAtLobbyRetryError('GUEST_ADMISSION_TIMEOUT: Google Meet bot could not enter the meeting...', '', false, 0);
      }
    } catch(lobbyError) {
      if (!this.latestDiagnostics) {
        this.latestDiagnostics = await this.collectSafeDiagnostics(userDataDir).catch(() => undefined);
      }
      this._logger.info('Closing the browser on error...', lobbyError);
      await this.closeBrowserSafely('lobby error');

      throw lobbyError;
    }

    pushState('joined');
    await patchBotStatus({ botId, eventId, provider: 'google', status: ['joined', 'recording'], token: bearerToken || '' }, this._logger).catch(() => {});

    try {
      this._logger.info('Waiting for the "Got it" button...');
      await this.page.waitForSelector('button:has-text("Got it")', { timeout: 3000 });

      this._logger.info('Going to click all visible "Got it" buttons...');

      let gotItButtonsClicked = 0;
      let previousButtonCount = -1;
      let consecutiveNoChangeCount = 0;
      const maxConsecutiveNoChange = 2; // Stop if button count doesn't change for 2 consecutive iterations

      while (true) {
        const visibleButtons = await this.page.locator('button:visible', {
          hasText: 'Got it',
        }).all();
      
        const currentButtonCount = visibleButtons.length;
        
        if (currentButtonCount === 0) {
          break;
        }
        
        // Check if button count hasn't changed (indicating we might be stuck)
        if (currentButtonCount === previousButtonCount) {
          consecutiveNoChangeCount++;
          if (consecutiveNoChangeCount >= maxConsecutiveNoChange) {
            this._logger.warn(`Button count hasn't changed for ${maxConsecutiveNoChange} iterations, stopping`);
            break;
          }
        } else {
          consecutiveNoChangeCount = 0;
        }
        
        previousButtonCount = currentButtonCount;

        for (const btn of visibleButtons) {
          try {
            await btn.click({ timeout: 5000 });
            gotItButtonsClicked++;
            this._logger.info(`Clicked a "Got it" button #${gotItButtonsClicked}`);
            
            await this.page.waitForTimeout(500);
          } catch (err) {
            this._logger.warn('Click failed, possibly already dismissed', { error: err });
          }
        }
      
        await this.page.waitForTimeout(500);
      }
    } catch (error) {
      // Log and ignore this error
      this._logger.info('"Got it" modals might be missing...', { error });
    }

    // Dismiss "Microphone not found" and "Camera not found" notifications if present
    try {
      this._logger.info('Checking for device notifications (microphone/camera)...');
      const hasDeviceNotification = await this.page.evaluate(() => {
        return document.body.innerText.includes('Microphone not found') ||
               document.body.innerText.includes('Make sure your microphone is plugged in') ||
               document.body.innerText.includes('Camera not found') ||
               document.body.innerText.includes('Make sure your camera is plugged in');
      });

      if (hasDeviceNotification) {
        this._logger.info('Found device notification (microphone/camera), attempting to dismiss...');
        // Try to find and click all close buttons
        const closeButtonsCount = await this.page.evaluate(() => {
          const allButtons = Array.from(document.querySelectorAll('button'));
          const closeButtons = allButtons.filter((btn) => {
            const ariaLabel = btn.getAttribute('aria-label');
            const hasCloseIcon = btn.querySelector('svg') !== null;
            return (ariaLabel?.toLowerCase().includes('close') ||
                    ariaLabel?.toLowerCase().includes('dismiss') ||
                    (hasCloseIcon && btn?.offsetParent !== null && btn.innerText === ''));
          });

          let clickedCount = 0;
          closeButtons.forEach((btn) => {
            if (btn?.offsetParent !== null) {
              btn.click();
              clickedCount++;
            }
          });
          return clickedCount;
        });

        if (closeButtonsCount > 0) {
          this._logger.info(`Successfully dismissed ${closeButtonsCount} device notification(s)`);
          await this.page.waitForTimeout(1000);
        } else {
          this._logger.warn('Could not find close button for device notifications');
        }
      }
    } catch (error) {
      this._logger.info('Error checking/dismissing device notifications...', { error });
    }

    // Enable Google Meet closed captions for ground-truth transcript extraction
    try {
      this._logger.info('Attempting to turn on Google Meet captions...');
      await this.page.keyboard.press('c');
      await this.page.waitForTimeout(500);

      // Check if captions button needs explicit clicking
      const ccBtn = this.page.locator('button[aria-label*="Turn on captions" i], button[aria-label*="Untertitel aktivieren" i], button[aria-label*="captions" i]').first();
      if (await ccBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        const isAlreadyOn = await ccBtn.getAttribute('aria-pressed').catch(() => 'false');
        if (isAlreadyOn !== 'true') {
          await ccBtn.click({ force: true }).catch(() => {});
          this._logger.info('Clicked Turn on captions button.');
        }
      }
    } catch (e) {
      this._logger.warn('Captions toggle attempt non-fatal error:', e);
    }

    // Recording the meeting page
    this._logger.info('Begin recording...');
    await this.recordMeetingPage({ teamId, eventId, userId, botId, uploader });

    pushState('finished');
  }

  private async recordMeetingPage(
    { teamId, userId, eventId, botId, uploader }: 
    { teamId: string, userId: string, eventId?: string, botId?: string, uploader: IUploader }
  ): Promise<void> {
    const duration = config.maxRecordingDuration * 60 * 1000;
    const inactivityLimit = config.inactivityLimit * 60 * 1000;
    const loneParticipantExitDelayMs = config.loneParticipantExitDelaySeconds * 1000;
    const processingTime = 0.2 * 60 * 1000;
    const waitingPromise: WaitPromise = getWaitingPromise(processingTime + duration);
    this.currentWaitingPromise = waitingPromise;

    // Capture and send the browser console logs to Node.js context
    this.page?.on('console', async (msg: any) => {
      try {
        await browserLogCaptureCallback(this._logger, msg);
      } catch(err) {
        this._logger.info('Playwright chrome logger: Failed to log browser messages...', err?.message);
      }
    });

    await this.page.exposeFunction('screenAppSendData', async (slightlySecretId: string, data: string) => {
      if (slightlySecretId !== this.slightlySecretId) return;

      const buffer = Buffer.from(data, 'base64');
      await uploader.saveDataToTempFile(buffer);
    });

    interface CaptionTurn {
      speaker?: string;
      text: string;
      words: string[];
    }
    const CHROME_SPEAKER_RE = /^(?:groups|group|person|chat|more_vert|call_end)$/i;
    const captionTurns: CaptionTurn[] = [];
    const knownSpeakers = new Set<string>();
    const seenFullTexts = new Set<string>();
    const anchorTurnIndex = new Map<string, number>();
    let captionFlushTimer: NodeJS.Timeout | null = null;
    const flushCaptionsToDisk = () => {
      try {
        const fs = require('fs');
        const pathMod = require('path');
        const destDir = pathMod.resolve(process.cwd(), 'assets', 'recordings');
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const capFile = pathMod.join(destDir, `${botId || 'latest'}_captions.txt`);
        fs.writeFileSync(capFile, this.capturedCaptions.join('\n\n'), 'utf8');
      } catch {}
    };

    const isCaptionChromeLine = (line: string) =>
      /^(?:closed_caption|Live captions|language|English(?:\s*\([^)]*\))?|format_size|Font size|circle|Font colour|settings|Open caption settings|Live captions are on|summarize_auto_2|Summarise captions|close|Close|Loading\.{0,3}|groups|group|person|chat|more_vert|call_end|Returning to home screen(?:\s+in\s+\d+\s+seconds\.?)?)$/i.test(
        line
      ) ||
      /\b(?:has joined|has left the meeting)\s*$/i.test(line) ||
      /\band\s+\d+\s+others\s*$/i.test(line) ||
      /\bsays this in chat:/i.test(line);

    const normalizeCaptionWords = (s: string): string[] =>
      s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

    const indexTurn = (idx: number, turn: CaptionTurn) => {
      if (turn.words.length >= 4) {
        seenFullTexts.add(turn.words.join(' '));
        anchorTurnIndex.set(turn.words.slice(0, 5).join(' '), idx);
      }
    };

    const mergeCaptionTurn = (incoming: { speaker?: string; text: string }) => {
      if (incoming.speaker && CHROME_SPEAKER_RE.test(incoming.speaker.trim())) return;
      const cleanText = incoming.text.trim();
      if (!cleanText || knownSpeakers.has(cleanText.toLowerCase())) return;
      const currWords = normalizeCaptionWords(cleanText);
      if (currWords.length === 0) return;

      const fullKey = currWords.length >= 4 ? currWords.join(' ') : '';
      if (fullKey && seenFullTexts.has(fullKey)) {
        return;
      }

      const candidateIndices: number[] = [];
      const windowStart = Math.max(0, captionTurns.length - 24);
      for (let i = captionTurns.length - 1; i >= windowStart; i--) {
        candidateIndices.push(i);
      }
      if (currWords.length >= 5) {
        const anchoredIdx = anchorTurnIndex.get(currWords.slice(0, 5).join(' '));
        if (anchoredIdx !== undefined && anchoredIdx < windowStart) {
          candidateIndices.push(anchoredIdx);
        }
      }

      for (const i of candidateIndices) {
        const prev = captionTurns[i];
        const sameSpeaker = (prev.speaker || '').toLowerCase() === (incoming.speaker || '').toLowerCase();
        const prevWords = prev.words;
        if (prevWords.length === 0) continue;

        if (!sameSpeaker) {
          if ((captionTurns.length - i <= 8 || i < windowStart) && currWords.length >= 10 && prevWords.length >= currWords.length) {
            let crossMatch = 0;
            while (crossMatch < currWords.length && prevWords[crossMatch] === currWords[crossMatch]) {
              crossMatch++;
            }
            if (crossMatch >= Math.floor(currWords.length * 0.85)) {
              if (fullKey) seenFullTexts.add(fullKey);
              return;
            }
          }
          continue;
        }

        // Shorter or identical snapshot already contained in this bubble
        const isAdjacent = captionTurns.length - i <= 6;
        if (
          prevWords.length >= currWords.length &&
          (currWords.length >= 2 || isAdjacent) &&
          currWords.every((w, idx) => prevWords[idx] === w)
        ) {
          if (fullKey) seenFullTexts.add(fullKey);
          return;
        }

        // Same utterance growing or revising punctuation/wording in place
        let sharedPrefix = 0;
        const minLen = Math.min(prevWords.length, currWords.length);
        while (sharedPrefix < minLen && prevWords[sharedPrefix] === currWords[sharedPrefix]) {
          sharedPrefix++;
        }
        const requiredPrefix = prevWords.length <= 2 ? 1 : Math.max(2, Math.floor(prevWords.length * 0.65));
        if (sharedPrefix >= requiredPrefix && currWords.length >= prevWords.length - 1) {
          prev.text = cleanText;
          prev.words = currWords;
          indexTurn(i, prev);
          return;
        }

        // Sliding window where left words scrolled off screen: append only new suffix words
        if (i >= windowStart) {
          let wordOverlap = 0;
          const maxK = Math.min(30, prevWords.length, currWords.length);
          const firstCurr = currWords[0];
          for (let k = maxK; k >= 3; k--) {
            if (prevWords[prevWords.length - k] !== firstCurr) continue;
            let matched = true;
            for (let j = 1; j < k; j++) {
              if (prevWords[prevWords.length - k + j] !== currWords[j]) {
                matched = false;
                break;
              }
            }
            if (matched) {
              wordOverlap = k;
              break;
            }
          }
          if (wordOverlap >= 3) {
            const rawCurrWords = cleanText.split(/\s+/);
            if (rawCurrWords.length > wordOverlap) {
              prev.text = `${prev.text} ${rawCurrWords.slice(wordOverlap).join(' ')}`.trim();
              prev.words = normalizeCaptionWords(prev.text);
              indexTurn(i, prev);
            }
            return;
          }
        }
      }

      const newIdx = captionTurns.length;
      const newTurn = { speaker: incoming.speaker, text: cleanText, words: currWords };
      captionTurns.push(newTurn);
      indexTurn(newIdx, newTurn);
    };

    await this.page.exposeFunction('screenAppSendCaption', async (slightlySecretId: string, captionText: string) => {
      if (slightlySecretId !== this.slightlySecretId || !captionText) return;
      const lines = captionText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !isCaptionChromeLine(l));
      if (lines.length === 0) return;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const bracketMatch = line.match(/^\[([^\]]{1,50})\]\s+(.+)$/);
        if (bracketMatch) {
          const speaker = bracketMatch[1].trim();
          knownSpeakers.add(speaker.toLowerCase());
          mergeCaptionTurn({ speaker, text: bracketMatch[2].trim() });
          continue;
        }
        const next = lines[i + 1];
        const looksLikeSpeaker =
          knownSpeakers.has(line.toLowerCase()) ||
          (line.length <= 45 &&
            !/[.!?]/.test(line) &&
            Boolean(next) &&
            !/^\s*\[/.test(line));
        if (looksLikeSpeaker) {
          knownSpeakers.add(line.toLowerCase());
          if (next && !knownSpeakers.has(next.toLowerCase())) {
            mergeCaptionTurn({ speaker: line, text: next });
            i += 1;
          }
        } else {
          mergeCaptionTurn({ speaker: captionTurns[captionTurns.length - 1]?.speaker, text: line });
        }
      }

      this.capturedCaptions = captionTurns.map((t) => (t.speaker ? `[${t.speaker}] ${t.text}` : t.text));

      if (!captionFlushTimer) {
        captionFlushTimer = setTimeout(() => {
          captionFlushTimer = null;
          flushCaptionsToDisk();
        }, 2000);
      }
    });

    await this.page.exposeFunction('screenAppMeetEnd', (slightlySecretId: string, recordedDurationSeconds?: number) => {
      if (slightlySecretId !== this.slightlySecretId) return;
      try {
        if (typeof recordedDurationSeconds === 'number') {
          uploader.setRecordingDuration(recordedDurationSeconds);
        }
        this._logger.info('Attempt to end meeting early...');
        waitingPromise.resolveEarly();
      } catch (error) {
        console.error('Could not process meeting end event', error);
      }
    });

    const { mimeTypes } = getRecordingMimeTypesForExtension(config.uploaderFileExtension);

    // Launch dedicated PulseAudio background audio recorder
    const pulseAudioPath = (uploader as any).getPulseAudioPath
      ? (uploader as any).getPulseAudioPath()
      : path.join(process.cwd(), 'dist', '_tempvideo', `${botId || 'audio'}_pulse.opus`);

    let audioRecorderProcess: any = null;
    try {
      const fs = require('fs');
      const pathMod = require('path');
      fs.mkdirSync(pathMod.dirname(pulseAudioPath), { recursive: true });

      const pulseEnv = { ...process.env };
      if (config.googleChromeCdpUrl) {
        try {
          const cdpHost = new URL(config.googleChromeCdpUrl).hostname;
          pulseEnv.PULSE_SERVER = `tcp:${cdpHost}:4713`;
        } catch {}
      }

      this._logger.info('[PULSE-AUDIO] Starting background PulseAudio recorder...', {
        pulseAudioPath,
        pulseServer: pulseEnv.PULSE_SERVER || 'default',
      });

      const { spawn } = require('child_process');
      audioRecorderProcess = spawn('/usr/bin/ffmpeg', [
        '-nostdin',
        '-y',
        '-loglevel', 'warning',
        '-f', 'pulse',
        '-i', 'virtual_output.monitor',
        '-c:a', 'libopus',
        '-b:a', '128k',
        '-ar', '48000',
        '-ac', '2',
        pulseAudioPath,
      ], {
        env: pulseEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let pulseStderr = '';
      audioRecorderProcess?.stderr?.on('data', (chunk: Buffer) => {
        if (pulseStderr.length < 1000) pulseStderr += chunk.toString();
      });
      audioRecorderProcess?.on('error', (err: any) => {
        this._logger.warn('[PULSE-AUDIO] PulseAudio recording process error:', err);
      });
      audioRecorderProcess?.on('exit', (code: any) => {
        if (code && code !== 0 && code !== 255) {
          this._logger.error(`[PULSE-AUDIO] PulseAudio recording exited with code ${code}: ${pulseStderr.trim()}`);
        } else {
          this._logger.info(`[PULSE-AUDIO] PulseAudio recording process exited with code ${code}`);
        }
      });
    } catch (recorderErr) {
      this._logger.warn('[PULSE-AUDIO] Failed to start PulseAudio background recorder:', recorderErr);
    }

    const stopAudioRecorder = async () => {
      if (audioRecorderProcess && audioRecorderProcess.exitCode === null && audioRecorderProcess.signalCode === null) {
        this._logger.info('[PULSE-AUDIO] Stopping PulseAudio recording process...');
        try {
          audioRecorderProcess.kill('SIGINT');
        } catch {}
        await new Promise((r) => setTimeout(r, 800));
        if (audioRecorderProcess.exitCode === null && audioRecorderProcess.signalCode === null) {
          try { audioRecorderProcess.kill('SIGTERM'); } catch {}
          await new Promise((r) => setTimeout(r, 600));
        }
        if (audioRecorderProcess.exitCode === null && audioRecorderProcess.signalCode === null) {
          try { audioRecorderProcess.kill('SIGKILL'); } catch {}
        }
      }
    };

    // Inject the MediaRecorder code into the browser context using page.evaluate
    await this.page.evaluate(
      async ({ teamId, duration, inactivityLimit, loneParticipantExitDelayMs, userId, slightlySecretId, activateInactivityDetectionAfter, activateInactivityDetectionAfterMinutes, mimeTypes }:
      { teamId:string, userId: string, duration: number, inactivityLimit: number, loneParticipantExitDelayMs: number, slightlySecretId: string, activateInactivityDetectionAfter: string, activateInactivityDetectionAfterMinutes: number, mimeTypes: string[] }) => {
        let timeoutId: NodeJS.Timeout;
        let inactivitySilenceDetectionTimeout: NodeJS.Timeout;
        let isOnValidGoogleMeetPageInterval: NodeJS.Timeout;

        const sendChunkToServer = async (blob: Blob) => {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const result = typeof reader.result === 'string' ? reader.result : '';
              // Data URLs for "video/webm;codecs=vp8,opus" contain a comma inside the MIME type before ";base64,".
              const base64Marker = ';base64,';
              const markerIdx = result.indexOf(base64Marker);
              if (markerIdx >= 0) {
                resolve(result.slice(markerIdx + base64Marker.length));
                return;
              }
              const lastComma = result.lastIndexOf(',');
              resolve(lastComma >= 0 ? result.slice(lastComma + 1) : result);
            };
            reader.onerror = () => reject(reader.error || new Error('FileReader chunk failed'));
            reader.readAsDataURL(blob);
          });
          await (window as any).screenAppSendData(slightlySecretId, base64);
        };

        async function startRecording() {
          console.log('Participant detection is active immediately; silence detection activates after', activateInactivityDetectionAfter);

          // Check for the availability of the mediaDevices API
          if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            console.error('MediaDevices or getDisplayMedia not supported in this browser.');
            return;
          }
          
          let stream: MediaStream;
          try {
            // Primary: tab-targeted capture capped at 15fps to avoid software encoder saturation on multi-hour calls
            stream = await (navigator.mediaDevices as any).getDisplayMedia({
              video: { displaySurface: 'browser', frameRate: { ideal: 15, max: 15 } },
              audio: true,
              preferCurrentTab: true,
              selfBrowserSurface: 'include',
              systemAudio: 'include',
            });
          } catch (e1) {
            console.warn('Primary tab capture failed, trying fallback options...', e1);
            try {
              stream = await (navigator.mediaDevices as any).getDisplayMedia({
                video: { displaySurface: 'browser', frameRate: { ideal: 15, max: 15 } },
                audio: {
                  autoGainControl: false,
                  echoCancellation: false,
                  noiseSuppression: false,
                },
                preferCurrentTab: true,
                selfBrowserSurface: 'include',
                systemAudio: 'include',
              });
            } catch (e2) {
              console.warn('Second tab capture failed, trying plain video/audio...', e2);
              try {
                stream = await (navigator.mediaDevices as any).getDisplayMedia({
                  video: true,
                  audio: true,
                  preferCurrentTab: true,
                });
              } catch (e3) {
                console.warn('Third getDisplayMedia failed, falling back to video only...', e3);
                stream = await (navigator.mediaDevices as any).getDisplayMedia({
                  video: { displaySurface: 'browser' },
                  audio: false,
                  preferCurrentTab: true,
                });
              }
            }
          }

          // Check if we actually got audio tracks
          let audioTracks = stream.getAudioTracks();

          // Connect any in-page audio elements (WebRTC peer audio streams) to the recording stream
          try {
            const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
            if (AudioContextClass) {
              const audioCtx = new AudioContextClass();
              if (audioCtx.state === 'suspended') {
                await audioCtx.resume().catch(() => {});
              }
              const dest = audioCtx.createMediaStreamDestination();

              // Route existing stream audio into mixer destination if present
              if (audioTracks.length > 0) {
                try {
                  const source = audioCtx.createMediaStreamSource(stream);
                  source.connect(dest);
                } catch (e) {}
              }

              // Hook into intercepted WebRTC peer audio streams
              const attachPeerStreams = () => {
                const peerStreams = (window as any).__remoteAudioStreams || [];
                peerStreams.forEach((pStream: MediaStream) => {
                  try {
                    if (!(pStream as any).__screenapp_captured) {
                      (pStream as any).__screenapp_captured = true;
                      const pSource = audioCtx.createMediaStreamSource(pStream);
                      pSource.connect(dest);
                      console.log('[WEBRTC-INTERCEPT] Connected intercepted remote stream into AudioContext destination');
                    }
                  } catch (e) {}
                });
              };
              attachPeerStreams();
              setInterval(attachPeerStreams, 1500);

              // Hook into all HTMLAudioElement nodes rendering remote peer audio
              const attachAudioElements = () => {
                document.querySelectorAll('audio').forEach((el) => {
                  try {
                    if (!(el as any).__screenapp_captured) {
                      (el as any).__screenapp_captured = true;
                      const audioSrc = audioCtx.createMediaElementSource(el);
                      audioSrc.connect(dest);
                      audioSrc.connect(audioCtx.destination);
                    }
                  } catch (e) {}
                });
              };

              attachAudioElements();
              setInterval(attachAudioElements, 2000);

              const mixedTracks = dest.stream.getAudioTracks();
              if (mixedTracks.length > 0) {
                // Remove the silent/tick tab audio track so only the real participant audio is recorded
                stream.getAudioTracks().forEach(t => stream.removeTrack(t));
                mixedTracks.forEach(t => stream.addTrack(t));
                audioTracks = stream.getAudioTracks();
                console.log('Successfully replaced silent tab track with mixed WebRTC peer audio.');
              }
            }
          } catch (bridgeErr) {
            console.warn('WebRTC audio bridge error (non-fatal):', bridgeErr);
          }

          // Live Google Meet Closed Caption Observer + Speech Activity Tracker
          let lastRealSpeechAt = Date.now();
          let sawParticipantLeftToast = false;
          try {
            let lastSentCaptionSnapshot = '';
            let captionEmitTimer: number | null = null;
            const scanCaptions = () => {
              captionEmitTimer = null;
              try {
                // Prefer Google Meet's dedicated caption container so join/chat aria-live toasts don't duplicate turns
                const preferredNodes = document.querySelectorAll('div[aria-label="Captions"][aria-live="polite"], .nM6dFd, div[jscontroller="D1tHje"]');
                const captionNodes = preferredNodes.length > 0 ? preferredNodes : document.querySelectorAll('[aria-live="polite"]');
                captionNodes.forEach((node) => {
                  const rawText = ((node as HTMLElement).innerText || node.textContent || '').trim();
                  if (rawText.length <= 2 || rawText === lastSentCaptionSnapshot) return;
                  if (/says this in chat:/i.test(rawText) && !rawText.includes('Live captions')) return;
                  lastSentCaptionSnapshot = rawText;
                  if (/\bhas left the meeting\b/i.test(rawText)) {
                    sawParticipantLeftToast = true;
                  } else if (!/^(language|English|format_size|Font size|circle|Font colour|settings|Open caption settings|Live captions are on)/i.test(rawText) && !/\bhas joined\b/i.test(rawText)) {
                    lastRealSpeechAt = Date.now();
                  }
                  if ((window as any).screenAppSendCaption) {
                    (window as any).screenAppSendCaption(slightlySecretId, rawText);
                  }
                });
              } catch (e) {}
            };
            const captionObserver = new MutationObserver(() => {
              if (captionEmitTimer === null) {
                captionEmitTimer = window.setTimeout(scanCaptions, 400);
              }
            });

            captionObserver.observe(document.body, {
              childList: true,
              subtree: true,
              characterData: true,
            });
            console.log('Live caption MutationObserver active on document.body.');
          } catch (ccErr) {
            console.warn('Caption observer registration error:', ccErr);
          }

          const hasAudioTracks = audioTracks.length > 0;
          
          if (!hasAudioTracks) {
            console.warn('No audio tracks available for silence detection. Will rely only on presence detection.');
          }

          const selectedMimeType = mimeTypes.find((mimeType) => MediaRecorder.isTypeSupported(mimeType));
          if (!selectedMimeType) {
            throw new Error(`MediaRecorder does not support requested codecs: ${mimeTypes.join(', ')}`);
          }

          console.log(`Media Recorder will use ${selectedMimeType} codecs...`);
          let mediaRecorder: MediaRecorder;
          try {
            mediaRecorder = new MediaRecorder(stream, {
              mimeType: selectedMimeType,
              videoBitsPerSecond: 600_000,
              audioBitsPerSecond: 96_000,
            });
          } catch {
            mediaRecorder = new MediaRecorder(stream, { mimeType: selectedMimeType });
          }
          console.log(`Media Recorder actual mime type: ${mediaRecorder.mimeType}`);
          let chunkUploadChain: Promise<void> = Promise.resolve();
          let isStoppingRecording = false;

          mediaRecorder.ondataavailable = (event: BlobEvent) => {
            if (!event.data.size) {
              console.warn('Received empty chunk...');
              return;
            }

            const chunk = event.data;
            chunkUploadChain = chunkUploadChain.then(async () => {
              try {
                await sendChunkToServer(chunk);
              } catch (error) {
                console.error('Error uploading chunk:', error);
              }
            });
          };

          // Start recording with 5-second intervals to reduce CDP IPC overhead on multi-hour meetings
          const chunkDuration = 5000;
          mediaRecorder.start(chunkDuration);
          const recordingStartedAt = Date.now();
          const initialAloneGraceMs = activateInactivityDetectionAfterMinutes * 60 * 1000;

          let dismissModalsInterval: NodeJS.Timeout;
          let lastDimissError: Error | null = null;

          const stopTheRecording = async () => {
            if (isStoppingRecording) return;
            isStoppingRecording = true;
            const recordedDurationSeconds = Math.max(1, Math.round((Date.now() - recordingStartedAt) / 1000));

            try {
              await new Promise<void>((resolve) => {
                if (mediaRecorder.state === 'inactive') {
                  resolve();
                  return;
                }
                mediaRecorder.addEventListener('stop', () => resolve(), { once: true });
                mediaRecorder.stop();
              });
              await chunkUploadChain;
            } catch (error) {
              console.error('Error stopping recorder or flushing final chunks:', error);
            } finally {
              stream.getTracks().forEach((track) => track.stop());

              // Cleanup recording timer
              clearTimeout(timeoutId);

              // Cancel the perpetural checks
              if (inactivitySilenceDetectionTimeout) {
                clearTimeout(inactivitySilenceDetectionTimeout);
              }

              if (loneTest) {
                clearTimeout(loneTest);
              }

              if (isOnValidGoogleMeetPageInterval) {
                clearInterval(isOnValidGoogleMeetPageInterval);
              }

              if (dismissModalsInterval) {
                clearInterval(dismissModalsInterval);
                if (lastDimissError && lastDimissError instanceof Error) {
                  console.error('Error dismissing modals:', { lastDimissError, message: lastDimissError?.message });
                }
              }

              // Leave Google Meet cleanly in UI before closing tab
              try {
                const leaveBtn = document.querySelector('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"]') as HTMLButtonElement | null;
                if (leaveBtn) leaveBtn.click();
              } catch {}

              // Begin browser cleanup
              (window as any).screenAppMeetEnd(slightlySecretId, recordedDurationSeconds);
            }
          };

          (window as any).screenAppStopRecording = stopTheRecording;

          let loneTest: NodeJS.Timeout;
          let detectionFailures = 0;
          let loneTestDetectionActive = true;
          const maxDetectionFailures = 10; // Track up to 10 consecutive failures
          let lastBadgeLogTime = 0; // Track last time we logged badge count
          let hasSeenOtherParticipant = false;
          let aloneSince: number | null = null;

          const hasOnlyAiAssistantsLeft = (): boolean => {
            try {
              const nameEls = Array.from(
                document.querySelectorAll('[data-participant-id] [data-self-name], [data-participant-id] .zWGUib, [data-participant-id] .cS7aqe')
              );
              const names = nameEls
                .map((el) => ((el as HTMLElement).innerText || el.textContent || '').trim())
                .filter((n) => n.length > 0 && n.toLowerCase() !== 'you');
              if (names.length === 0) return false;
              const botNameRe = /('s\s+assistant$|\bassistant\b|\bnotetaker\b|read\.ai|fireflies|otter|fathom|tl;dv|avoma|grain)/i;
              return names.every((n) => botNameRe.test(n));
            } catch {
              return false;
            }
          };

          const shouldStopForParticipantCount = (contributors: number) => {
            const now = Date.now();
            const effectivelyAlone =
              contributors <= 1 ||
              hasOnlyAiAssistantsLeft() ||
              (contributors <= 2 && sawParticipantLeftToast && now - lastRealSpeechAt >= loneParticipantExitDelayMs);

            if (!effectivelyAlone && contributors >= 2) {
              hasSeenOtherParticipant = true;
              aloneSince = null;
              return false;
            }

            if (hasSeenOtherParticipant) {
              if (aloneSince === null) {
                aloneSince = now;
                console.log('Bot is alone (or only other bots remain); starting empty-room exit countdown.');
              }
              return now - aloneSince >= loneParticipantExitDelayMs;
            }

            return now - recordingStartedAt >= initialAloneGraceMs;
          };

          function detectLoneParticipantResilient(): void {
            const re = /^[0-9]+$/;

            function getContributorsCount(): number | undefined {
              // Method 0: Global search for [data-avatar-count] anywhere in DOM.
              // In the current Google Meet UI (no visible "People" button in main controls),
              // the participant count is shown as a badge next to the user's avatar in the
              // top-right. The badge is a <span data-avatar-count="N"> not tied to any button.
              // This is the most reliable signal — try it first before the legacy People-button hunt.
              try {
                const avatarBadge = document.querySelector('[data-avatar-count]');
                if (avatarBadge) {
                  const count = Number(avatarBadge.getAttribute('data-avatar-count'));
                  if (!isNaN(count) && count > 0) {
                    return count;
                  }
                }
              } catch (e) {
                console.log('Error reading global data-avatar-count:', e);
              }

              function findPeopleButton() {
                try {
                  // 1. Try to locate using attribute "starts with"
                  let btn: Element | null | undefined = document.querySelector('button[aria-label^="People -"], button[aria-label^="Personen -"]');
                  if (btn) return btn;

                  // 2. Try to locate using attribute "contains"
                  btn = document.querySelector('button[aria-label*="People"], button[aria-label*="Personen"]');
                  if (btn) return btn;

                  // 3. Try via aria-labelledby pointing to element with "People" text
                  const allBtns = Array.from(document.querySelectorAll('button[aria-labelledby]'));
                  btn = allBtns.find(b => {
                    const labelledBy = b.getAttribute('aria-labelledby');
                    if (labelledBy) {
                      const labelElement = document.getElementById(labelledBy);
                      if (labelElement && ['People', 'Personen'].includes(labelElement.textContent?.trim() || '')) {
                        return true;
                      }
                    }
                    return false;
                  });
                  if (btn) return btn;

                  // 4. Try via regex on aria-label (for more complex patterns)
                  const allBtnsWithLabel = Array.from(document.querySelectorAll('button[aria-label]'));
                  btn = allBtnsWithLabel.find(b => {
                    const label = b.getAttribute('aria-label');
                    return label && (/^People - \d+ joined$/.test(label) || /^Personen - \d+/.test(label));
                  });
                  if (btn) return btn;

                  // 5. Fallback: Look for button with a child icon containing "people"
                  btn = allBtnsWithLabel.find(b =>
                    Array.from(b.querySelectorAll('i')).some(i =>
                      i.textContent && i.textContent.trim() === 'people'
                    )
                  );
                  if (btn) return btn;

                  // 6. Not found
                  return null;
                } catch (error) {
                  console.log('Error finding people button:', error);
                  return null;
                }
              }

              // Find participant count badge near People button (doesn't require opening panel)
              try {
                const peopleBtn = findPeopleButton();
                // console.log('[Detection] People button found:', !!peopleBtn);

                if (peopleBtn) {
                  // Search INSIDE the button (descendants) and nearby (parent container)
                  const searchRoots = [
                    peopleBtn, // Search inside button itself
                    peopleBtn.parentElement,
                    peopleBtn.parentElement?.parentElement
                  ].filter(Boolean);

                  // console.log('[Detection] Searching', searchRoots.length, 'containers');

                  for (const searchRoot of searchRoots) {
                    if (!searchRoot) continue;

                    // Method 1: Look for data-avatar-count attribute (most reliable)
                    const avatarSpan = searchRoot.querySelector('[data-avatar-count]');
                    if (avatarSpan) {
                      const countAttr = avatarSpan.getAttribute('data-avatar-count');
                      // console.log('[Detection] Method 1 SUCCESS - data-avatar-count:', countAttr);
                      const count = Number(countAttr);
                      if (!isNaN(count) && count > 0) {
                        return count;
                      }
                    }

                    // Method 2: Fallback - Look for number in badge div
                    const badgeDiv = searchRoot.querySelector('div.egzc7c') as HTMLElement;
                    if (badgeDiv) {
                      const text = ((badgeDiv.innerText || badgeDiv.textContent) ?? '').trim();
                      if (text.length > 0 && text.length <= 3 && re.test(text)) {
                        const count = Number(text);
                        if (!isNaN(count) && count > 0) {
                          // console.log('[Detection] Method 2 SUCCESS - Badge text:', text);
                          return count;
                        }
                      }
                    }
                  }

                  // Method 3: Last resort - search for short numbers in People button area
                  const mainSearchRoot = peopleBtn.parentElement?.parentElement || peopleBtn;
                  const allDivs = Array.from(mainSearchRoot.querySelectorAll('div'));
                  for (const div of allDivs) {
                    const text = ((div as HTMLElement).innerText || div.textContent || '').trim();
                    if (text.length > 0 && text.length <= 3 && re.test(text)) {
                      const isVisible = (div as HTMLElement).offsetParent !== null;
                      if (isVisible) {
                        const count = Number(text);
                        if (!isNaN(count) && count > 0) {
                          // console.log('[Detection] Method 3 SUCCESS - Found number:', count);
                          return count;
                        }
                      }
                    }
                  }
                  // console.log('[Detection] All methods failed to find count');
                } else {
                  // console.log('[Detection] People button NOT found');
                }
              } catch (error) {
                console.log('Error finding participant badge:', error);
              }

              return undefined;
            }
          
            function retryWithBackoff(): void {
              loneTest = setTimeout(function check() {
                if (!loneTestDetectionActive) {
                  if (loneTest) {
                    clearTimeout(loneTest);
                  }
                  return;
                }
                let contributors: number | undefined;
                try {
                  contributors = getContributorsCount();

                  // Log participant count once per minute
                  if (typeof contributors !== 'undefined') {
                    const now = Date.now();
                    if (now - lastBadgeLogTime > 60000) {
                      console.log('Participant detection check - Count:', contributors);
                      lastBadgeLogTime = now;
                    }
                  }

                  if (typeof contributors === 'undefined') {
                    detectionFailures++;
                    console.warn('Meet participant detection failed, retrying. Failure count:', detectionFailures);
                    // Log for debugging
                    if (detectionFailures >= maxDetectionFailures) {
                      console.log('Persistent detection failures:', { bodyText: `${document.body.innerText?.toString()}` });
                      loneTestDetectionActive = false;
                    }
                    retryWithBackoff();
                    return;
                  }
                  detectionFailures = 0;
                  if (shouldStopForParticipantCount(contributors)) {
                    console.log('Bot is alone, ending meeting.');
                    loneTestDetectionActive = false;
                    stopTheRecording();
                    return;
                  }
                } catch (err) {
                  detectionFailures++;
                  console.error('Detection error:', err, detectionFailures);
                  retryWithBackoff();
                  return;
                }
                retryWithBackoff();
              }, 2000);
            }
          
            retryWithBackoff();
          }

          const detectIncrediblySilentMeeting = () => {
            // Only run silence detection if we have audio tracks
            if (!hasAudioTracks) {
              console.warn('Skipping silence detection - no audio tracks available. This may be due to browser permissions or Google Meet audio sharing settings.');
              console.warn('Meeting will rely on presence detection and max duration timeout.');
              return;
            }

            try {
              const audioContext = new AudioContext();
              const mediaSource = audioContext.createMediaStreamSource(stream);
              const analyser = audioContext.createAnalyser();

              /* Use a value suitable for the given use case of silence detection
                 |
                 |____ Relatively smaller FFT size for faster processing and less sampling
              */
              analyser.fftSize = 256;

              mediaSource.connect(analyser);

              const dataArray = new Uint8Array(analyser.frequencyBinCount);
              
              // Sliding silence period
              let silenceDuration = 0;
              let totalChecks = 0;
              let audioActivitySum = 0;
              let lastActivityLogTime = 0;

              // Audio gain/volume
              const silenceThreshold = 10;

              let monitor = true;

              const monitorSilence = () => {
                try {
                  analyser.getByteFrequencyData(dataArray);

                  const audioActivity = dataArray.reduce((a, b) => a + b) / dataArray.length;
                  audioActivitySum += audioActivity;
                  totalChecks++;

                  // Log silence detection status once per minute, including how close
                  // we are to the inactivity-limit exit so it's clear when this would fire.
                  const now = Date.now();
                  if (now - lastActivityLogTime > 60000) {
                    const avgActivity = (audioActivitySum / totalChecks).toFixed(2);
                    const silentForSec = Math.floor(silenceDuration / 1000);
                    const limitSec = Math.floor(inactivityLimit / 1000);
                    const exitInSec = Math.max(0, limitSec - silentForSec);
                    const status = audioActivity < silenceThreshold
                      ? `silentFor: ${silentForSec}s of ${limitSec}s, will exit in ${exitInSec}s if silence continues`
                      : 'audio active (counter reset)';
                    console.log('Silence detection check - Avg:', avgActivity, 'Current:', audioActivity.toFixed(2), 'Threshold:', silenceThreshold, '|', status);
                    lastActivityLogTime = now;
                  }

                  if (audioActivity < silenceThreshold) {
                    silenceDuration += 100; // Check every 100ms
                    if (silenceDuration >= inactivityLimit) {
                        // When PulseAudio captures Chrome playback directly, the DOM MediaStream Analyser reads 0.00 even during active speech.
                        if (audioActivitySum === 0) {
                          console.warn('In-tab WebAudio analyser read 0.00 activity (audio routed via PulseAudio). Disabling silence exit; relying on 5-min empty-room presence detection and max duration.');
                          monitor = false;
                          return;
                        }
                        console.warn('Detected silence in Google Meet and ending the recording on team:', userId, teamId);
                        console.log('Silence detection stats - Avg audio activity:', (audioActivitySum / totalChecks).toFixed(2), 'Checks performed:', totalChecks);
                        monitor = false;
                        stopTheRecording();
                    }
                  } else {
                    silenceDuration = 0;
                  }

                  if (monitor) {
                    // Recursively queue the next check
                    setTimeout(monitorSilence, 100);
                  }
                } catch (error) {
                  console.error('Error in silence monitoring:', error);
                  console.warn('Silence detection failed - will rely on presence detection and max duration timeout.');
                  // Stop monitoring on error
                  monitor = false;
                }
              };

              // Go silence monitor
              monitorSilence();
            } catch (error) {
              console.error('Failed to initialize silence detection:', error);
              console.warn('Silence detection initialization failed - will rely on presence detection and max duration timeout.');
            }
          };

          /**
           * Perpetual checks for inactivity detection
           */
          detectLoneParticipantResilient();

          inactivitySilenceDetectionTimeout = setTimeout(() => {
            detectIncrediblySilentMeeting();
          }, activateInactivityDetectionAfterMinutes * 60 * 1000);

          const detectModalsAndDismiss = () => {
            let dismissModalErrorCount = 0;
            const maxDismissModalErrorCount = 10;
            dismissModalsInterval = setInterval(() => {
              try {
                const buttons = document.querySelectorAll('button');
                const dismissButtons = Array.from(buttons).filter((button) => button?.offsetParent !== null && /Got it|Ok/i.test(button?.innerText || ''));
                if (dismissButtons.length > 0) {
                  console.log('Found dismiss button, clicking it...', dismissButtons[0]);
                  dismissButtons[0].click();
                }

                // Dismiss "Microphone not found" and "Camera not found" notifications
                const bodyText = document.body.innerText;
                if (bodyText.includes('Microphone not found') ||
                    bodyText.includes('Make sure your microphone is plugged in') ||
                    bodyText.includes('Camera not found') ||
                    bodyText.includes('Make sure your camera is plugged in') ||
                    bodyText.includes('Mikrofonproblem') ||
                    bodyText.includes('Kameraproblem')) {
                  console.log('Found device notification (microphone/camera), attempting to dismiss...');
                  // Look for close button (X) near the notification
                  const allButtons = Array.from(document.querySelectorAll('button'));
                  const closeButtons = allButtons.filter((btn) => {
                    const ariaLabel = btn.getAttribute('aria-label');
                    const hasCloseIcon = btn.querySelector('svg') !== null;
                    // Look for close/dismiss buttons
                    return (ariaLabel?.toLowerCase().includes('close') ||
                            ariaLabel?.toLowerCase().includes('dismiss') ||
                            (hasCloseIcon && btn?.offsetParent !== null && btn.innerText === ''));
                  });

                  // Click all visible close buttons to dismiss all notifications
                  closeButtons.forEach((btn) => {
                    if (btn?.offsetParent !== null) {
                      console.log('Clicking close button for device notification...');
                      btn.click();
                    }
                  });
                }
              } catch(error) {
                lastDimissError = error;
                dismissModalErrorCount += 1;
                if (dismissModalErrorCount > maxDismissModalErrorCount) {
                  console.error(`Failed to detect and dismiss "Got it" modals ${maxDismissModalErrorCount} times, will stop trying...`);
                  clearInterval(dismissModalsInterval);
                }
              }
            }, 2000);
          };

          const detectMeetingIsOnAValidPage = () => {
            // Simple check to verify we're still on a supported Google Meet page
            const isOnValidGoogleMeetPage = () => {
              try {
                // Check if we're still on a Google Meet URL
                const currentUrl = window.location.href;
                if (!currentUrl.includes('meet.google.com')) {
                  console.warn('No longer on Google Meet page - URL changed to:', currentUrl);
                  return false;
                }

                const currentBodyText = document.body.innerText;
                if (currentBodyText.includes('You\'ve been removed from the meeting')) {
                  console.warn('Bot was removed from the meeting - ending recording on team:', userId, teamId);
                  return false;
                }

                if (currentBodyText.includes('No one responded to your request to join the call') ||
                    currentBodyText.includes('Niemand hat auf Ihre Teilnahmeanfrage geantwortet')) {
                  console.warn('Bot was not admitted to the meeting - ending recording on team:', userId, teamId);
                  return false;
                }

                // Check for basic Google Meet UI elements
                const hasMeetElements = document.querySelector('button[aria-label="People"], button[aria-label^="People -"], button[aria-label="Personen"], button[aria-label^="Personen -"]') !== null ||
                                      document.querySelector('button[aria-label="Leave call"], button[aria-label="Anruf verlassen"]') !== null;

                if (!hasMeetElements) {
                  console.warn('Google Meet UI elements not found - page may have changed state');
                  return false;
                }

                return true;
              } catch (error) {
                console.error('Error checking page validity:', error);
                return false;
              }
            };

            // check if we're still on a valid Google Meet page
            isOnValidGoogleMeetPageInterval = setInterval(() => {
              if (!isOnValidGoogleMeetPage()) {
                console.log('Google Meet page state changed - ending recording on team:', userId, teamId);
                clearInterval(isOnValidGoogleMeetPageInterval);
                stopTheRecording();
              }
            }, 10000);
          };

          detectModalsAndDismiss();

          detectMeetingIsOnAValidPage();
          
          // Cancel this timeout when stopping the recording
          // Stop recording after `duration` minutes upper limit
          timeoutId = setTimeout(async () => {
            stopTheRecording();
          }, duration);
        }

        // Start the recording
        await startRecording();
      },
      { 
        teamId,
        duration,
        inactivityLimit,
        loneParticipantExitDelayMs,
        userId,
        slightlySecretId: this.slightlySecretId,
        activateInactivityDetectionAfterMinutes: config.activateInactivityDetectionAfter,
        activateInactivityDetectionAfter: new Date(new Date().getTime() + config.activateInactivityDetectionAfter * 60 * 1000).toISOString(),
        mimeTypes
      }
    );
  
    this._logger.info('Waiting for recording duration', config.maxRecordingDuration, 'minutes...');

    try {
      await waitingPromise.promise;
    } finally {
      if (captionFlushTimer) {
        clearTimeout(captionFlushTimer);
        captionFlushTimer = null;
      }
      if (this.capturedCaptions.length > 0) {
        flushCaptionsToDisk();
      }
      await stopAudioRecorder();
      await this.closeBrowserSafely('recording finished');
      this._logger.info('Recording stopped and meeting left; finalizing upload next...', { eventId, botId, userId, teamId });
    }
  }
}
