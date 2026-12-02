"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EmptyRoomGraceController = void 0;
/**
 * Race-free 5-minute empty-room grace timer controller.
 * Ensures the bot never terminates immediately on silence or temporary departures,
 * and cancels cleanly if a human participant returns before the grace period expires.
 */
class EmptyRoomGraceController {
    graceSeconds;
    onGraceExpired;
    onStateChange;
    timer = null;
    hasSeenHumanParticipant = false;
    inGracePeriod = false;
    finalized = false;
    constructor(graceSeconds, onGraceExpired, onStateChange) {
        this.graceSeconds = graceSeconds;
        this.onGraceExpired = onGraceExpired;
        this.onStateChange = onStateChange;
    }
    updateHumanCount(humanCountExcludingBot) {
        if (this.finalized)
            return;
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
                if (!this.inGracePeriod || this.finalized)
                    return;
                this.finalized = true;
                this.inGracePeriod = false;
                this.onGraceExpired();
            }, this.graceSeconds * 1000);
        }
    }
    isInGracePeriod() {
        return this.inGracePeriod;
    }
    dispose() {
        this.finalized = true;
        this.inGracePeriod = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}
exports.EmptyRoomGraceController = EmptyRoomGraceController;
