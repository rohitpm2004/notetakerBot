import { GoogleMeetBot } from '../../bots/GoogleMeetBot';
import DiskUploader from '../../middleware/disk-uploader';
import { loggerFactory } from '../../util/logger';
import { getRecordingNamePrefix } from '../../util/recordingName';
import { encodeFileNameSafebase64 } from '../../util/strings';
import {
  JoinResult,
  MeetingConfig,
  MeetingProviderAdapter,
  PreparedSession,
  ProviderCapabilities,
  ValidationResult,
} from '../base/MeetingProviderAdapter';

export class GoogleMeetAdapter implements MeetingProviderAdapter {
  public readonly provider = 'GOOGLE_MEET' as const;
  private activeBots: Map<string, GoogleMeetBot> = new Map();

  canHandleUrl(url: string): boolean {
    try {
      return new URL(url).hostname.toLowerCase() === 'meet.google.com';
    } catch {
      return false;
    }
  }

  async validateMeetingUrl(url: string): Promise<ValidationResult> {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'meet.google.com') {
        return { valid: false, reason: 'URL must be an HTTPS meet.google.com link.' };
      }
      return { valid: true, normalizedUrl: parsed.toString() };
    } catch {
      return { valid: false, reason: 'Malformed URL.' };
    }
  }

  async prepareSession(config: MeetingConfig): Promise<PreparedSession> {
    return { sessionId: config.botId, provider: this.provider, config };
  }

  async joinMeeting(session: PreparedSession): Promise<JoinResult> {
    const { config } = session;
    const logger = loggerFactory(config.botId, 'google');
    const tempFileId = encodeFileNameSafebase64(`${config.userId}${config.botId}0`);
    const uploader = await DiskUploader.initialize(
      config.bearerToken,
      config.teamId,
      config.timezone,
      config.userId,
      config.botId,
      getRecordingNamePrefix('google'),
      tempFileId,
      logger,
      config.url
    );

    const bot = new GoogleMeetBot(logger, config.botId);
    this.activeBots.set(session.sessionId, bot);
    try {
      await bot.join({
        url: config.url,
        name: config.botName,
        bearerToken: config.bearerToken,
        teamId: config.teamId,
        timezone: config.timezone,
        userId: config.userId,
        botId: config.botId,
        uploader,
      });
      return { joined: true, state: 'IN_MEETING' };
    } catch (err: any) {
      return { joined: false, state: 'JOIN_FAILED', error: err.message };
    } finally {
      this.activeBots.delete(session.sessionId);
    }
  }

  async stopMeeting(sessionId: string): Promise<void> {
    const bot = this.activeBots.get(sessionId) || GoogleMeetBot.activeBots.get(sessionId);
    if (bot) {
      await bot.stop();
    }
  }

  getCapabilities(): ProviderCapabilities {
    return {
      supportsWaitingRoom: true,
      supportsParticipantRoster: false,
      supportsParticipantCount: true,
      supportsScreenShareCapture: true,
      supportsCompositeVideo: true,
      supportsAudioCapture: true,
      supportsInCallReconnect: false,
    };
  }
}
