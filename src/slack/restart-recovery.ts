/**
 * .prd/39 S5 — this process's restart recovery, as named state. It used to be three loose fields on the handler (a
 * cut set, a resumed set and a "pass ran" flag) that every recovery path read differently.
 *
 *   BootPhase: recovering → live
 *     recovering — crash recovery recorded which turns the shutdown cut and which of them it resumed with the restart
 *                  prompt; the startup goal pass has not run yet.
 *     live       — the goal pass ran and read the records once: a later pass refunds nothing and kicks a session the
 *                  restart resumed like any other.
 *
 * Held (2026-12-01): when the previous process ended without its graceful shutdown across a host boot (a panic, a
 * power loss), this boot starts no turn on its
 * own — not the cut turn, not a goal, not an error auto-retry, not the follow-ups the restart kept from running. Each
 * session one of them would have started waits for a person (재개 대기) and is told so once.
 */
export type BootPhase = 'recovering' | 'live';

export interface PendingCut {
  readonly session: object | undefined;
  readonly sessionId: string | undefined;
  /** Cut before the SDK gave the conversation an id: `/new` shows only in the goal it cleared. */
  readonly hadGoal: boolean;
  /** The run of a person's message that started meanwhile: it takes the cut turn's place once it reaches the model. */
  personsRun?: number;
}

export class RestartRecovery {
  /** Sessions whose turn the last shutdown cut short (`wasWorkingAtShutdown`) — a cut goal turn gives its count back. */
  readonly cut = new Set<string>();
  /** Cut sessions crash recovery resumed with the restart prompt: that resume turn carries them (one turn, never two). */
  readonly resumed = new Set<string>();
  /**
   * Cut turns still to be resumed, and of which conversation. Taken out by what ends them, as it happens: a person's stop,
   * a person's turn that reached the model, the resume itself. A new conversation (`/new`) and a closed card are compared.
   */
  readonly pendingCuts = new Map<string, PendingCut>();
  /** … of which those that wait for their card's node to connect again (minutes at most): nothing else starts a turn. */
  readonly awaitsNode = new Set<string>();
  /** Set once by the load: the previous process ended uncleanly across a host boot, auto-resume not opted back in. */
  heldAfterUncleanExit = false;
  /** Sessions this boot told about the restart — one notice each, whichever pass held them. */
  readonly told = new Set<string>();
  /** Held sessions not told yet by the pass that held them (follow-ups, epic wakes): told at the boot's last pass. */
  readonly toTell = new Set<string>();
  /** Sessions a person wrote in during this held boot: the startup goal pass leaves what they resumed alone. */
  readonly personActed = new Set<string>();
  /** Held children whose cut-turn end the boot is reporting right now (one call): only that end holds the epic. */
  readonly heldChildCutEnding = new Set<string>();
  private phase: BootPhase = 'recovering';

  get bootPhase(): BootPhase {
    return this.phase;
  }

  /** The startup goal pass ran: the records were read once and the boot is live. */
  passRan(): void {
    this.cut.clear();
    this.resumed.clear();
    this.phase = 'live';
  }
}
