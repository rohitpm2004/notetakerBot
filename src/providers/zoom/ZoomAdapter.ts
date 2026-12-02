import { ZoomBot } from '../../bots/ZoomBot';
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

export class ZoomAdapter implements MeetingProviderAdapter {
  public readonly provider = 'ZOOM' as const;

  canHandleUrl(url: string): boolean {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host === 'zoom.us' || host.endsWith('.zoom.us');
    } catch {
      return false;
    }
  }

  async validateMeetingUrl(url: string): Promise<ValidationResult> {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol !== 'https:' || (host !== 'zoom.us' && !host.endsWith('.zoom.us'))) {
        return { valid: false, reason: 'URL must be an HTTPS zoom.us link.' };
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
    const logger = loggerFactory(config.botId, 'zoom');
    const tempFileId = encodeFileNameSafebase64(`${config.userId}${config.botId}0`);
    const uploader = await DiskUploader.initialize(
      config.bearerToken,
      config.teamId,
      config.timezone,
      config.userId,
      config.botId,
      getRecordingNamePrefix('zoom'),
      tempFileId,
      logger,
      config.url
    );

    const bot = new ZoomBot(logger, config.botId);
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
    }
  }

  async stopMeeting(_sessionId: string): Promise<void> {
    // ZoomBot currently relies on host-end, lone-participant, or max-duration termination.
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
