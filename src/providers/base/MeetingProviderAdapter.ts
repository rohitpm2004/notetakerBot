export type MeetingProvider = 'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS';

export interface ProviderCapabilities {
  supportsWaitingRoom: boolean;
  supportsParticipantRoster: boolean;
  supportsParticipantCount: boolean;
  supportsScreenShareCapture: boolean;
  supportsCompositeVideo: boolean;
  supportsAudioCapture: boolean;
  supportsInCallReconnect: boolean;
}

export interface ValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
}

export interface MeetingConfig {
  meetingId: string;
  botId: string;
  url: string;
  botName: string;
  bearerToken: string;
  teamId: string;
  timezone: string;
  userId: string;
  maxDurationMinutes: number;
  emptyGraceSeconds: number;
}

export interface PreparedSession {
  sessionId: string;
  provider: MeetingProvider;
  config: MeetingConfig;
}

export interface JoinResult {
  joined: boolean;
  state: 'IN_MEETING' | 'WAITING_FOR_ADMISSION' | 'ADMISSION_TIMEOUT' | 'JOIN_FAILED';
  error?: string;
}

export interface Participant {
  displayName: string;
  isBot: boolean;
}

export interface RecordingSession {
  recordingId: string;
  startedAt: string;
}

export interface RecordingArtifacts {
  localFilePath?: string;
  audioFilePath?: string;
  durationSeconds?: number;
}

export interface MeetingProviderAdapter {
  readonly provider: MeetingProvider;
  canHandleUrl(url: string): boolean;
  validateMeetingUrl(url: string): Promise<ValidationResult>;
  prepareSession(config: MeetingConfig): Promise<PreparedSession>;
  joinMeeting(session: PreparedSession): Promise<JoinResult>;
  stopMeeting(sessionId: string): Promise<void>;
  getCapabilities(): ProviderCapabilities;
}

/**
 * Race-free 5-minute empty-room grace timer controller.
 * Ensures the bot never terminates immediately on silence or temporary departures,
 * and cancels cleanly if a human participant returns before the grace period expires.
 */
export class EmptyRoomGraceController {
  private timer: NodeJS.Timeout | null = null;
  private hasSeenHumanParticipant = false;
  private inGracePeriod = false;
  private finalized = false;

  constructor(
    private readonly graceSeconds: number,
    private readonly onGraceExpired: () => void,
    private readonly onStateChange?: (state: 'EMPTY_GRACE_PERIOD' | 'PARTICIPANT_RETURNED') => void
  ) {}

  public updateHumanCount(humanCountExcludingBot: number): void {
    if (this.finalized) return;

    if (humanCountExcludingBot > 0) {
      this.hasSeenHumanParticipant = true;
      if (this.inGracePeriod) {
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        this.inGracePeriod = false;
        this.onStateChange?.('PARTICIPANT_RETURNED');
      }
      return;
    }

    // humanCountExcludingBot === 0 after at least one human previously joined
    if (this.hasSeenHumanParticipant && !this.inGracePeriod) {
      this.inGracePeriod = true;
      this.onStateChange?.('EMPTY_GRACE_PERIOD');
      this.timer = setTimeout(() => {
        if (!this.inGracePeriod || this.finalized) return;
        this.finalized = true;
        this.inGracePeriod = false;
        this.onGraceExpired();
      }, this.graceSeconds * 1000);
    }
  }

  public isInGracePeriod(): boolean {
    return this.inGracePeriod;
  }

  public dispose(): void {
    this.finalized = true;
    this.inGracePeriod = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
