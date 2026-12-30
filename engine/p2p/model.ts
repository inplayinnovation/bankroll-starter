import type { Json, Match, Ticket, TicketInput } from '@joinbankroll/sdk/matchmaking';
import type { ConfirmedCharge, PayRecipient } from '@joinbankroll/sdk/server';

import type { PreparedPayout } from './bankroll';
import type { PaymentRequest, Policy, TreasuryTerms } from './types';

export type Purpose = 'queue' | 'no-show' | 'game';
export interface TimerSlot {
  token: string;
  id: string;
  at: string;
  dueAt: number;
}
export interface Terms extends TreasuryTerms, Policy {
  offerId: string;
  queue: string;
  prizeCents: number;
  creatorFeeCents: number;
}
export interface Attempt extends PreparedPayout {
  expiresAt: string;
  claim: string | null;
  /**
   * Set after the wallet service refused the attempt before this one. A held
   * attempt is never sent: when its reference expires, a fresh one is.
   */
  held?: true;
}
export interface Payout {
  id: string;
  payee: string;
  recipients: PayRecipient[];
  memo: string;
  status: 'pending' | 'sent' | 'paid' | 'needs_attention';
  attempt: Attempt;
  retired: Attempt[];
  signature: string | null;
  issue: string | null;
}
export interface CommandReceipt {
  fingerprint: string;
  sequence: number;
  acceptedAt: number;
}

export interface RoundLiquidState {
  enrolled: boolean;
  seed: string;
  calibrationId: string;
  termsVersion: string;
  admitted: boolean;
  completed: boolean;
  retired: boolean;
}

export interface LiquidPayoutDocument {
  schema: 1;
  kind: 'liquid_payout';
  revision: number;
  obligationId: string;
  fromRoundId: string;
  origin: string;
  payout: Payout | null;
}

export interface LiquidRoundLedger {
  revision: number;
  claimedCents: number;
  obligations: Record<string, number>;
}

export interface LiquidRoundIndex {
  revision: number;
  wallet: string;
  roundPath: string;
}

export interface Round<C, S, R> {
  schema: 1;
  kind: 'round';
  revision: number;
  id: string;
  wallet: string;
  /** The player's Bankroll handle at entry. Rounds written before this field lack it. */
  username?: string | null;
  origin: string;
  createdAt: number;
  gameId: string;
  version: number;
  terms: Terms;
  challenge: C;
  payment: (PaymentRequest & { signature: string | null }) | null;
  receipt: ConfirmedCharge | null;
  paymentRejected: boolean;
  queueExpiresAt: number | null;
  ticketInput: TicketInput<Json> | null;
  ticket: Ticket<Json> | null;
  cancelRequested: boolean;
  cancelled: boolean;
  play: {
    state: S;
    startedAt: number;
    endsAt: number;
    closesAt: number;
    nextDeadlineAt: number;
  } | null;
  finish: { reason: 'played' | 'timeout' | 'forfeit'; result: R | null } | null;
  sequence: number;
  commands: Record<string, CommandReceipt>;
  timers: Partial<Record<Purpose, TimerSlot>>;
  payout: Payout | null;
  liquid?: RoundLiquidState | null;
  issue: string | null;
}

export interface MatchDocument {
  schema: 1;
  kind: 'match';
  revision: number;
  id: string;
  origin: string;
  gameId: string;
  version: number;
  match: Match<Json>;
  terms: Terms;
  /**
   * Each player's handle at pairing, by wallet; the stand-in is "stand-in".
   * Documents written before this field lack it.
   */
  usernames?: Record<string, string | null>;
  /** Each side's finish as it was settled, by wallet, written with the outcome. */
  finishes?: Record<string, { reason: 'played' | 'timeout' | 'forfeit'; result: Json | null }>;
  outcome: { kind: 'win' | 'tie'; winner: string | null } | null;
  payout: Payout | null;
  issue: string | null;
  timers: Partial<Record<Purpose, TimerSlot>>;
}

export interface EventMeta {
  engine: string;
  kind: 'payin' | 'payout' | 'deadline' | 'liquid_payout';
  path: string;
  token: string;
  baseRevision: number;
  purpose?: Purpose;
  obligationId?: string;
}
