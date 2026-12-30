import type { ConfirmedCharge, PayRecipient, PaymentSigner } from '@joinbankroll/sdk/server';
import type { StoreBackend } from '@joinbankroll/sdk/store';

import type { BankrollPrimitives } from './bankroll';
import type { LiquidBridge } from './liquid';

export interface Actor {
  wallet: string;
  /** The player's Bankroll handle from the verified session. Their opponent sees it. */
  username?: string;
}

export type Progress<State, Result> =
  | { status: 'running'; state: State; nextDeadlineAt?: number }
  | { status: 'finished'; state: State; result: Result };

export interface GameContext<Challenge> {
  challenge: Readonly<Challenge>;
  startedAt: number;
  endsAt: number;
  closesAt: number;
  /** Deadline events use their effective deadline, not webhook delivery time. */
  now: number;
}

/** A Seed Lab gesture in screen points and milliseconds from the round start. */
export interface ScreenPointerGesture {
  readonly startXPt: number;
  readonly startYPt: number;
  readonly endXPt: number;
  readonly endYPt: number;
  readonly pressedAtMs: number;
  readonly releasedAtMs: number;
  readonly viewport: {
    readonly widthPt: number;
    readonly heightPt: number;
    readonly touchSampleHz: number;
  };
}

/** Offline simulation only. This binding cannot authorize paid matchmaking. */
export interface StarterHumanSimBinding<Challenge, State, Action, Result> {
  readonly inputRegime: {
    readonly spatial:
      'none' | 'ballistic_flick' | 'moving_reticle_lead' | 'stationary_reticle_release';
    readonly timing: 'self_paced' | 'aperiodic_intercept' | 'rhythmic_sync';
    readonly holdLimitMs?: number;
  };
  pointerToAction(
    gesture: ScreenPointerGesture,
    state: Readonly<State>,
    context: GameContext<Challenge>,
  ): Action;
  /**
   * Optional skill-parameterized action generator for discrete-key, card, or
   * puzzle games where pointer gestures do not apply. `skill` is in [0, 1]
   * and `rng()` returns deterministic floats in [0, 1).
   */
  simulateAction?(
    input: { skill: number; rng: () => number; stepIndex: number },
    state: Readonly<State>,
    context: GameContext<Challenge>,
  ): { action: Action; elapsedMs: number } | null;
  /** Return a finite number ordered like compare(). Higher means better. */
  scoreResult(result: Readonly<Result>): number;
}

export interface GameDefinition<Challenge, State, Action, Result, View> {
  id: string;
  version: number;
  durationMs: number;
  submissionGraceMs?: number;
  humanSim?: StarterHumanSimBinding<Challenge, State, Action, Result>;
  challenge(seed: string): Challenge;
  parseChallenge(value: unknown): Challenge;
  parseAction(value: unknown): Action;
  start(context: GameContext<Challenge>): Progress<State, Result>;
  step(
    state: Readonly<State>,
    event: { type: 'action'; action: Action } | { type: 'deadline' },
    context: GameContext<Challenge>,
  ): Progress<State, Result>;
  view(state: Readonly<State>, context: GameContext<Challenge>): View;
  compare(a: Readonly<Result>, b: Readonly<Result>): 'a' | 'b' | 'tie';
  /**
   * Development only. Under BANKROLL_MOCK=1 a lone player is paired with a
   * stand-in opponent; with this hook the stand-in plays this result as soon
   * as the player's own round is over, so a win, a loss and a tie can all be
   * seen on screen. `wanted` is the outcome the developer asked for with
   * BANKROLL_MOCK_OUTCOME (win, loss or tie, for the player; unset, it varies
   * from match to match) and `own` is the player's result. Return null to
   * let the stand-in forfeit instead, which is what a game without the hook
   * gets, one minute after pairing. Never called in production.
   */
  mockOpponent?(input: {
    challenge: Readonly<Challenge>;
    own: Readonly<Result>;
    wanted: MockOutcome;
  }): Result | null;
}

/** The outcome a developer asks the stand-in opponent to produce, for the player. */
export type MockOutcome = 'win' | 'loss' | 'tie';

export interface Policy {
  entryCents: number;
  creatorFeeBps: number;
  startWindowMs: number;
  queueWindowMs: number;
}

export interface TreasuryTerms {
  payee: string;
  creatorWallet: string;
  mint: string;
}
export interface Treasury {
  terms(): TreasuryTerms;
  signer(attemptId: string): PaymentSigner;
}

/** One player's side of a settled match. The stand-in opponent is never listed. */
export interface SettledPlayer<Result> {
  wallet: string;
  /** The player's Bankroll handle at pairing. Null when their session carried none. */
  username: string | null;
  /** The player's own round. */
  roundId: string;
  /** What the engine pays the player: the prize on a win, the entry on a tie, nothing on a loss. */
  outcome: { kind: 'win' | 'loss' | 'tie'; amountCents: number };
  /** The player's game result. Null for a player who never played. */
  result: Result | null;
  opponentUsername: string | null;
  opponentResult: Result | null;
}

/** A match whose outcome is final and whose payout is recorded. */
export interface Settlement<Result> {
  matchId: string;
  /** The app's origin, as the match recorded it: what `notifyUser` asks for. */
  origin: string;
  offerId: string;
  entryCents: number;
  players: SettledPlayer<Result>[];
}

export interface EngineOptions<C, S, A, R, V> {
  game: GameDefinition<C, S, A, R, V>;
  previousVersions?: GameDefinition<C, S, A, R, V>[];
  /** Server-approved prices/policies. Defaults to one offer named 'default'. */
  offers?: Readonly<Record<string, Partial<Policy>>>;
  /**
   * The path on your origin that opens each offer, by offer id, such as
   * "/play?entry=five". The engine puts it on the matchmaking ticket of each
   * entry for that offer, and Bankroll opens it from the Home screen's card of
   * a game that waits. An offer with no path gets a card that opens the app
   * itself. A path takes no part in pairing.
   */
  joinPaths?: Readonly<Record<string, string>>;
  /**
   * Called once when a match is settled: its outcome is final and its payout
   * is recorded. This is where an app tells each player the result, for
   * example with `notifyUser`. The payout may still be on its way, so say who
   * won, not that money arrived. The engine sends the payout first, then
   * waits for this for at most ten seconds, logs what it throws, and never
   * lets it change the settlement. A process that stops between the two
   * never calls it: at most once for a match, never twice.
   */
  onSettled?: (settlement: Settlement<R>) => void | Promise<void>;
  store: StoreBackend;
  treasury: Treasury;
  origin(): string | Promise<string>;
  namespace?: string;
  /** Primitive/clock substitution for isolated tests. Normal apps omit these. */
  primitives?: BankrollPrimitives;
  /** Liquid Matchmaking bridge configuration. Auto-enabled when game.humanSim is present. */
  liquid?: { enabled?: boolean; apiUrl?: string; bridge?: LiquidBridge };
  now?: () => number;
  /** Operator methods deny access unless this server-side authorizer is supplied. */
  authorizeOperator?: (actor: Actor) => boolean | Promise<boolean>;
}

export interface PaymentRequest {
  amountCents: number;
  reference: string;
  memo: string;
  idempotencyKey: string;
  expiresAt: string;
}

/** Internal lifecycle snapshot; never render this as the app's player interface. */
export interface RoundSnapshot<View, Result> {
  id: string;
  gameId: string;
  version: number;
  createdAt: number;
  status:
    | 'initializing'
    | 'awaiting_payment'
    | 'ready'
    | 'playing'
    | 'finished'
    | 'forfeited'
    | 'cancelled'
    | 'needs_attention';
  sequence: number;
  entryCents: number;
  payment: PaymentRequest | null;
  paid: boolean;
  opponent: 'waiting' | 'matched' | 'cancelled';
  /**
   * The opponent's Bankroll handle from the moment the two are paired. Null
   * before that, and for an opponent whose session carried none.
   */
  opponentUsername: string | null;
  /**
   * The opponent's game result once the match is settled. Null before that,
   * and for an opponent who never played.
   */
  opponentResult: Result | null;
  game: View | null;
  result: Result | null;
  deadlines: {
    queue: number | null;
    start: number | null;
    play: number | null;
    submission: number | null;
  };
  allowed: { start: boolean; act: boolean };
  outcome: { kind: 'win' | 'loss' | 'tie'; amountCents: number } | null;
  payout: {
    kind: 'prize' | 'refund';
    status: 'pending' | 'sent' | 'paid' | 'needs_attention';
    signature: string | null;
  } | null;
  liquid?: {
    enrolled: boolean;
    retired: boolean;
    termsVersion: string;
  } | null;
  issue: string | null;
}

/** Safe player projection. Payment and start coordination belong to the engine client. */
export interface RoundView<View, Result> extends Omit<
  RoundSnapshot<View, Result>,
  'sequence' | 'payment' | 'allowed' | 'status'
> {
  status: 'starting' | 'playing' | 'finished' | 'forfeited' | 'cancelled' | 'needs_attention';
  canAct: boolean;
}

export interface CommandAcknowledgement {
  id: string;
  sequence: number;
}
export interface CommandResult<View, Result> {
  command: CommandAcknowledgement;
  round: RoundSnapshot<View, Result>;
}

/** Core errors deliberately carry no HTTP status or framework response. */
export class EngineError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

export function defineGame<C, S, A, R, V>(
  definition: GameDefinition<C, S, A, R, V>,
): GameDefinition<C, S, A, R, V> {
  return definition;
}

/** Operator-only evidence, without signed transaction bytes or signer secrets. */
export interface PaymentInspection {
  id: string;
  payee: string;
  recipients: PayRecipient[];
  status: 'pending' | 'sent' | 'paid' | 'needs_attention';
  signature: string | null;
  issue: string | null;
  attempts: Array<{
    id: string;
    reference: string;
    mode: 'signed' | 'hosted';
    signature: string | null;
    expiresAt: string;
    lastValidBlockHeight: number | null;
    claimed: boolean;
  }>;
}
export interface OperatorInspection<View, Result> {
  round: RoundView<View, Result>;
  receipt: ConfirmedCharge | null;
  matchId: string | null;
  payment: PaymentInspection | null;
}
