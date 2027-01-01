import { randomUUID } from 'node:crypto';

import type { Json, Match, Ticket } from '@joinbankroll/sdk/matchmaking';
import { mockEnabled, MOCK_OPPONENT } from '@joinbankroll/sdk/mock';
import {
  ChargeMismatchError,
  type ConfirmedCharge,
  type PayRecipient,
} from '@joinbankroll/sdk/server';
import type {
  AppEvent,
  BankrollWebhookHandlers,
  MatchmakingPayoutRequested,
  ReferenceConfirmed,
} from '@joinbankroll/sdk/webhooks';

import { createBankrollPrimitives } from './bankroll';
import { createDeadlines } from './deadlines';
import { createLiquidBridge, type LiquidStatus } from './liquid';
import type {
  EventMeta,
  LiquidPayoutDocument,
  LiquidRoundIndex,
  LiquidRoundLedger,
  MatchDocument,
  Round,
  Purpose,
} from './model';
import { createPayments } from './payments';
import { createPersistence } from './storage';
import {
  EngineError,
  type Actor,
  type EngineOptions,
  type CommandResult,
  type GameContext,
  type MockOutcome,
  type Progress,
  type OperatorInspection,
  type RoundSnapshot as RoundView,
} from './types';
import {
  canonical,
  copy,
  creatorFeeAllowed,
  equal,
  hash,
  identifier,
  MAX_CREATOR_FEE_BPS,
  termsFor,
  validateGame,
} from './util';

/** The stand-in opponent's no-show window under the mock: one minute, the mock's timer granularity. */
export const MOCK_START_WINDOW_MS = 60_000;
/** The handle the stand-in opponent plays under, so a screen can name it. */
export const STAND_IN_USERNAME = 'stand-in';
/** The longest the engine waits for an app's onSettled before it moves on. */
export const SETTLED_HOOK_LIMIT_MS = 10_000;
/** The longest join path that the matchmaking service takes on a ticket. */
export const JOIN_PATH_MAX_BYTES = 512;
const MOCK_OUTCOMES: readonly MockOutcome[] = ['win', 'loss', 'tie'];

/**
 * The outcome the stand-in opponent produces for the player, under the mock:
 * BANKROLL_MOCK_OUTCOME when a developer sets it (win, loss or tie), else one
 * of the three by the match's id, so every outcome turns up across a few rounds.
 */
export function mockOutcome(matchId: string): MockOutcome {
  const asked = process.env.BANKROLL_MOCK_OUTCOME;
  if (asked === 'win' || asked === 'loss' || asked === 'tie') return asked;
  return MOCK_OUTCOMES[parseInt(hash(matchId).slice(0, 8), 16) % MOCK_OUTCOMES.length]!;
}

/** A server-only engine. The caller supplies verified identities, never client wallet claims. */
export function createLifecycle<C, S, A, R, V>(options: EngineOptions<C, S, A, R, V>) {
  type Entry = Round<C, S, R>;
  const game = options.game;
  const versions = new Map<number, typeof game>();
  for (const definition of [...(options.previousVersions ?? []), game]) {
    validateGame(definition);
    if (definition.id !== game.id || versions.has(definition.version))
      throw new EngineError('invalid_game_configuration');
    versions.set(definition.version, definition);
  }
  const namespace = options.namespace ?? `p2p/${game.id}`;
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(namespace))
    throw new EngineError('invalid_namespace');
  const now = options.now ?? Date.now;
  const primitives =
    options.primitives ??
    createBankrollPrimitives({ payoutSigner: (id) => options.treasury.signer(id), now });
  const store = createPersistence(options.store);
  const deadlines = createDeadlines({ store, primitives, namespace });
  const payments = createPayments({
    store,
    primitives,
    namespace,
    now,
    watchSeconds: (id) => (options.treasury.signer(id).signTransaction ? 900 : 86_400),
  });
  const offers = options.offers ?? { default: {} };
  const liquidEnabled = (options.liquid?.enabled ?? true) && Boolean(game.humanSim);
  const liquidBridge = liquidEnabled
    ? (options.liquid?.bridge ?? createLiquidBridge({ apiUrl: options.liquid?.apiUrl }))
    : null;
  const liquidRoundPath = (id: string) => `${namespace}/liquid-rounds/${id}.json`;
  const liquidLedgerPath = (id: string) => `${namespace}/liquid-ledger/${id}.json`;
  const liquidPayoutPath = (obligationId: string) => `${namespace}/liquid-payouts/${obligationId}.json`;
  // A creator fee over the limit stops the engine here, so the app's build
  // fails and no player pays into such an offer.
  for (const [offerId, { creatorFeeBps }] of Object.entries(offers)) {
    if (creatorFeeBps !== undefined && !creatorFeeAllowed(creatorFeeBps))
      throw new EngineError(
        'invalid_offer',
        `The offer "${offerId}" has creatorFeeBps ${creatorFeeBps}. It must be a whole number from 0 to ${MAX_CREATOR_FEE_BPS} (20% of the pot).`,
      );
  }
  // The matchmaking service refuses a ticket whose join path is not text
  // within its limit, and an entry is paid before its ticket is made. So a
  // path that the service cannot take, or one for no offer, stops the engine
  // here, before any entry.
  const joinPaths = options.joinPaths ?? {};
  for (const [offerId, path] of Object.entries(joinPaths)) {
    if (
      !Object.hasOwn(offers, offerId) ||
      typeof path !== 'string' ||
      new TextEncoder().encode(path).length > JOIN_PATH_MAX_BYTES
    )
      throw new EngineError('invalid_game_configuration');
  }
  const roundPrefix = (wallet: string) => `${namespace}/rounds/${hash(identifier(wallet))}/`;
  const roundPath = (wallet: string, id: string) => {
    if (!/^\d{16}-[a-f0-9]{32}$/.test(id)) throw new EngineError('invalid_round_id');
    return `${roundPrefix(wallet)}${id}.json`;
  };
  const matchPath = (id: string) => `${namespace}/matches/${hash(id)}.json`;
  const required = async <D extends { revision: number }>(path: string): Promise<D> => {
    const found = await store.read<D>(path);
    if (!found) throw new EngineError('not_found');
    return found.value;
  };
  const definition = (entry: Entry) => {
    const found = versions.get(entry.version);
    if (!found) throw new EngineError('game_version_unavailable');
    return found;
  };
  const context = (entry: Entry, at: number): GameContext<C> => ({
    challenge: copy(entry.challenge),
    startedAt: entry.play!.startedAt,
    endsAt: entry.play!.endsAt,
    closesAt: entry.play!.closesAt,
    now: at,
  });
  const matched = (entry: Entry) => (entry.ticket?.state === 'matched' ? entry.ticket.match : null);
  const startDeadline = (entry: Entry) => {
    const match = matched(entry);
    return match ? match.matchedAt + entry.terms.startWindowMs : null;
  };
  const synthetic = (wallet: string) => mockEnabled() && wallet === MOCK_OPPONENT;

  /**
   * Development only. What the stand-in opponent plays, once the player's own
   * round is done: the game's answer to the outcome the developer asked for,
   * or null when the game has no hook, and the stand-in forfeits as before.
   * A hook that throws, or answers something that is not JSON, is a game
   * fault on the match: visible, never a made-up result.
   */
  function standIn(match: Match<Json>, entries: Array<Entry | null>): Entry | null {
    const admission = match.tickets.find((ticket) => synthetic(ticket.input.player));
    const real = entries.find((entry): entry is Entry => entry !== null);
    // Nothing to play against until the player's own round is over, with a result.
    if (!admission || !real || !real.finish || real.finish.reason === 'forfeit') return null;
    const result = real.finish.result;
    if (result === null) return null;
    const rules = definition(real);
    if (!rules.mockOpponent) return null;
    const played = rules.mockOpponent({
      challenge: copy(real.challenge),
      own: copy(result),
      wanted: mockOutcome(match.id),
    });
    if (played === null) return null;
    return {
      ...real,
      id: admission.input.id,
      wallet: admission.input.player,
      payment: null,
      receipt: null,
      ticket: null,
      ticketInput: null,
      play: null,
      finish: { reason: 'played', result: copy(played) },
      payout: null,
      timers: {},
      commands: {},
      sequence: 0,
      issue: null,
    };
  }

  function progress(
    entry: Entry,
    value: Progress<S, R>,
    at: number,
    reason: 'played' | 'timeout',
  ): Entry {
    if (!entry.play || !value || (value.status !== 'finished' && value.status !== 'running'))
      throw new Error('Invalid game transition');
    const state = copy(value.state);
    if (value.status === 'finished')
      return {
        ...entry,
        play: { ...entry.play, state },
        finish: { reason, result: copy(value.result) },
      };
    const due = value.nextDeadlineAt ?? entry.play.closesAt;
    if (!Number.isSafeInteger(due) || due <= at || due > entry.play.closesAt)
      throw new Error('Invalid game deadline');
    return { ...entry, play: { ...entry.play, state, nextDeadlineAt: due } };
  }

  async function advance(path: string, at: number): Promise<Entry> {
    return deadlines.update<Entry>(path, (entry) => {
      if (entry.issue || entry.finish || entry.cancelled) return { value: entry };
      if (!entry.play) {
        const due = startDeadline(entry);
        return {
          value:
            due !== null && at >= due
              ? {
                  ...entry,
                  sequence: entry.sequence + 1,
                  finish: { reason: 'forfeit', result: null },
                }
              : entry,
        };
      }
      if (entry.play.nextDeadlineAt > at) return { value: entry };
      let next = entry;
      try {
        const rules = definition(entry);
        for (let count = 0; !next.finish && next.play!.nextDeadlineAt <= at; count++) {
          if (count === 64) throw new Error('Too many game deadlines');
          const due = next.play!.nextDeadlineAt;
          next = progress(
            next,
            rules.step(copy(next.play!.state), { type: 'deadline' }, context(next, due)),
            due,
            'timeout',
          );
        }
      } catch (error) {
        if (error instanceof EngineError && error.code === 'game_version_unavailable') throw error;
        return { value: { ...entry, issue: 'game_fault' } };
      }
      return {
        value: { ...next, sequence: entry.sequence + 1 },
        ...(!next.finish ? { deadlines: { game: next.play!.nextDeadlineAt } } : {}),
      };
    });
  }

  async function adopt(path: string, ticket: Ticket<Json>): Promise<Entry> {
    if ((ticket as { state: string }).state === 'liquid') {
      return deadlines.update<Entry>(path, (entry) => ({
        value: {
          ...entry,
          cancelled: false,
          cancelRequested: false,
          liquid: entry.liquid ? { ...entry.liquid, retired: true } : entry.liquid,
        },
        deadlines: { queue: null },
      }));
    }
    return deadlines.update<Entry>(path, (entry) => {
      if (entry.liquid?.retired) return { value: entry };
      if (entry.ticket?.state === 'matched') {
        if (ticket.state === 'matched' && !equal(entry.ticket.match, ticket.match))
          throw new Error('Match changed');
        return { value: entry };
      }
      if (entry.ticket?.state === 'cancelled') {
        if (ticket.state === 'matched') throw new Error('Cancelled ticket became matched');
        return { value: entry };
      }
      if (ticket.id !== entry.id) throw new Error('Wrong matchmaking ticket');
      if (ticket.admission && !equal(ticket.admission.input, entry.ticketInput))
        throw new Error('Admission terms changed');
      let challenge = entry.challenge;
      let issue = entry.issue;
      if (ticket.admission) {
        try {
          challenge = copy(definition(entry).parseChallenge(ticket.admission.payload));
          if (entry.play && !equal(challenge, entry.challenge))
            throw new Error('Playing challenge changed');
        } catch (error) {
          if (error instanceof EngineError && error.code === 'game_version_unavailable')
            throw error;
          issue = 'invalid_match_challenge';
          challenge = entry.challenge;
        }
      }
      const next = {
        ...entry,
        challenge,
        ticket,
        issue,
        cancelRequested: ticket.state === 'matched' ? false : entry.cancelRequested,
        cancelled: ticket.state === 'cancelled',
      };
      const due =
        ticket.state === 'matched' && !entry.play && !entry.finish
          ? { 'no-show': ticket.match.matchedAt + entry.terms.startWindowMs }
          : undefined;
      return equal(entry, next) ? { value: entry } : { value: next, deadlines: due };
    });
  }

  async function refund(path: string): Promise<void> {
    for (let count = 0; count < 20; count++) {
      const entry = await required<Entry>(path);
      if (entry.payout) {
        await payments.send(path);
        return;
      }
      const receipt = entry.receipt;
      if (!receipt || !entry.cancelled) return;
      if (
        receipt.payee !== entry.terms.payee ||
        receipt.mint !== entry.terms.mint ||
        !Number.isSafeInteger(receipt.amountCents) ||
        receipt.amountCents <= 0
      ) {
        await store.change<Entry>(path, (current) =>
          current.issue === 'payment_cannot_refund'
            ? current
            : { ...current, issue: 'payment_cannot_refund' },
        );
        return;
      }
      const installed = await payments.install<Entry>(
        path,
        entry.revision,
        {
          id: `refund:${entry.id}`,
          payee: entry.terms.payee,
          recipients: [{ to: receipt.payer, amountCents: receipt.amountCents }],
          memo: `p2p:refund:${entry.id}`,
        },
        (current, payout) => ({ ...current, payout }),
      );
      if (installed) {
        await payments.send(path);
        return;
      }
    }
    throw new Error('Refund preparation contended');
  }

  async function clearTimers(path: string, purposes: Purpose[]) {
    await deadlines.update<Entry>(path, (entry) => ({
      value: entry,
      deadlines: Object.fromEntries(purposes.map((purpose) => [purpose, null])),
    }));
  }

  /**
   * Tell the app that a match is settled. Built from the stored match alone,
   * so the app hears what each player's own view shows. It never throws and
   * never waits longer than SETTLED_HOOK_LIMIT_MS: a notification that fails
   * or hangs must not hold up the request that settled the match.
   */
  async function announce(document: MatchDocument): Promise<void> {
    const hook = options.onSettled;
    const outcome = document.outcome;
    if (!hook || !outcome) return;
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const tickets = document.match.tickets;
      const players = tickets
        .filter((admission) => !synthetic(admission.input.player))
        .map((admission) => {
          const wallet = admission.input.player;
          const opponent =
            tickets.find((other) => other.input.player !== wallet)?.input.player ?? null;
          const kind: 'win' | 'loss' | 'tie' =
            outcome.kind === 'tie' ? 'tie' : outcome.winner === wallet ? 'win' : 'loss';
          return {
            wallet,
            username: document.usernames?.[wallet] ?? null,
            roundId: admission.input.id,
            outcome: {
              kind,
              amountCents:
                kind === 'tie'
                  ? document.terms.entryCents
                  : kind === 'win'
                    ? document.terms.prizeCents
                    : 0,
            },
            result: copy((document.finishes?.[wallet]?.result ?? null) as R | null),
            opponentUsername: opponent ? (document.usernames?.[opponent] ?? null) : null,
            opponentResult: copy(
              (opponent ? (document.finishes?.[opponent]?.result ?? null) : null) as R | null,
            ),
          };
        });
      await Promise.race([
        (async () =>
          hook({
            matchId: document.id,
            origin: document.origin,
            offerId: document.terms.offerId,
            entryCents: document.terms.entryCents,
            players,
          }))(),
        new Promise<never>((_, reject) => {
          limit = setTimeout(
            () => reject(new Error(`onSettled did not finish in ${SETTLED_HOOK_LIMIT_MS} ms`)),
            SETTLED_HOOK_LIMIT_MS,
          );
        }),
      ]);
    } catch (error) {
      console.error(`[p2p] onSettled failed for match ${document.id}`, error);
    } finally {
      clearTimeout(limit);
    }
  }

  async function settle(path: string, entries: Array<Entry | null>): Promise<void> {
    for (let count = 0; count < 20; count++) {
      const document = await required<MatchDocument>(path);
      if (document.payout) {
        await payments.send(path);
        return;
      }
      if (document.issue) return;
      let winner: string | null = null;
      const [a, b] = entries;
      const forfeitA = !a || a.finish!.reason === 'forfeit';
      const forfeitB = !b || b.finish!.reason === 'forfeit';
      try {
        if (forfeitA !== forfeitB) winner = forfeitA ? b!.wallet : a!.wallet;
        else if (!forfeitA) {
          const result = definition(a!).compare(copy(a!.finish!.result!), copy(b!.finish!.result!));
          if (result !== 'a' && result !== 'b' && result !== 'tie')
            throw new Error('Invalid comparison');
          winner = result === 'a' ? a!.wallet : result === 'b' ? b!.wallet : null;
        }
      } catch (error) {
        if (error instanceof EngineError && error.code === 'game_version_unavailable') throw error;
        await store.change<MatchDocument>(path, (current) => ({ ...current, issue: 'game_fault' }));
        return;
      }
      // The stand-in opponent is never paid; under the mock nothing moves anyway.
      const recipients: PayRecipient[] = entries
        .filter((entry): entry is Entry => entry !== null && !synthetic(entry.wallet))
        .map((entry) => ({
          to: entry.wallet,
          amountCents:
            winner === null
              ? document.terms.entryCents
              : winner === entry.wallet
                ? document.terms.prizeCents
                : 0,
        }));
      if (document.terms.creatorWallet !== document.terms.payee) {
        const amount = winner === null ? 0 : document.terms.creatorFeeCents;
        const recipient = recipients.find((item) => item.to === document.terms.creatorWallet);
        if (recipient) recipient.amountCents += amount;
        else recipients.push({ to: document.terms.creatorWallet, amountCents: amount });
      }
      const installed = await payments.install<MatchDocument>(
        path,
        document.revision,
        {
          id: `match:${document.id}`,
          payee: document.terms.payee,
          recipients,
          memo: `p2p:match:${document.id}`,
        },
        (current, payout) => ({
          ...current,
          outcome: { kind: winner === null ? 'tie' : 'win', winner },
          finishes: Object.fromEntries(
            entries
              .filter((entry): entry is Entry => entry !== null)
              .map((entry) => [
                entry.wallet,
                { reason: entry.finish!.reason, result: entry.finish!.result as Json | null },
              ]),
          ),
          payout,
        }),
      );
      if (installed) {
        // Money first. A new revision means this call wrote the outcome, so
        // it is the one call that tells the app; the app is told even when
        // the send fails here, and the send's error still reaches the caller.
        try {
          await payments.send(path);
        } finally {
          if (installed.revision !== document.revision) await announce(installed);
        }
        return;
      }
    }
    throw new Error('Match settlement contended');
  }

  async function processMatch(match: Match<Json>, source: Entry, at: number): Promise<void> {
    if (
      match.queue !== source.terms.queue ||
      match.tickets.length !== 2 ||
      match.tickets[0].input.player === match.tickets[1].input.player ||
      !match.tickets.some(
        (admission) => admission.input.id === source.id && admission.input.player === source.wallet,
      )
    )
      throw new Error('Invalid matchmaking result');
    // Each player's handle, kept on the match so a view can name the opponent
    // without reading the opponent's round. The stand-in plays under its own.
    const usernames: Record<string, string | null> = {};
    for (const admission of match.tickets) {
      const player = admission.input.player;
      usernames[player] = synthetic(player)
        ? STAND_IN_USERNAME
        : ((await store.read<Entry>(roundPath(player, admission.input.id)))?.value.username ??
          null);
    }
    const path = matchPath(match.id);
    const document = await store.create<MatchDocument>(path, {
      schema: 1,
      kind: 'match',
      revision: 0,
      id: match.id,
      origin: source.origin,
      gameId: source.gameId,
      version: source.version,
      match,
      terms: source.terms,
      usernames,
      outcome: null,
      payout: null,
      issue: null,
      timers: {},
    });
    if (!equal(document.match, match) || !equal(document.terms, source.terms))
      throw new Error('Match terms changed');
    const entries: Array<Entry | null> = [];
    for (const admission of match.tickets) {
      if (synthetic(admission.input.player)) {
        entries.push(null);
        continue;
      }
      const playerPath = roundPath(admission.input.player, admission.input.id);
      const player = await required<Entry>(playerPath);
      if (!player.receipt || player.paymentRejected || player.terms.queue !== source.terms.queue)
        throw new Error('Unfunded or incompatible opponent');
      await adopt(playerPath, { id: player.id, state: 'matched', admission, match });
      entries.push(await advance(playerPath, at));
    }
    const hasSynthetic = entries.some((entry) => entry === null);
    // The stand-in never starts, so its no-show window is the mock's short
    // one: the mock's timers fire to the minute, and a minute is the shortest
    // wait that still ends by itself when nobody asks.
    const mockDue =
      match.matchedAt + (hasSynthetic ? MOCK_START_WINDOW_MS : source.terms.startWindowMs);
    let opponent: Entry | null = null;
    if (hasSynthetic && !document.payout && !document.issue) {
      try {
        opponent = standIn(match, entries);
      } catch (error) {
        if (error instanceof EngineError && error.code === 'game_version_unavailable') throw error;
        await store.change<MatchDocument>(path, (current) =>
          current.issue ? current : { ...current, issue: 'game_fault' },
        );
      }
    }
    if (hasSynthetic && at < mockDue && !document.payout) {
      await deadlines.update<MatchDocument>(path, (current) => ({
        value: current,
        deadlines: { 'no-show': mockDue },
      }));
    }
    if (entries.some((entry) => entry?.issue)) {
      await store.change<MatchDocument>(path, (current) =>
        current.issue ? current : { ...current, issue: 'player_needs_attention' },
      );
    } else if (
      entries.every((entry) => (entry ? Boolean(entry.finish) : opponent !== null || at >= mockDue))
    ) {
      await settle(
        path,
        entries.map((entry) => entry ?? opponent),
      );
    }
    const current = await required<MatchDocument>(path);
    for (const entry of entries) {
      if (!entry) continue;
      // A watched payout, explicit fault, or the other player's real deadline
      // owns the next consequence before a finished player's timer is retired.
      const peerOwnsDeadline =
        entries.some(
          (peer) =>
            peer &&
            peer.id !== entry.id &&
            !peer.finish &&
            Object.keys(peer.timers).some((key) => key !== 'queue'),
        ) ||
        (hasSynthetic && at < mockDue);
      const remove: Purpose[] =
        current.payout || current.issue || (entry.finish && peerOwnsDeadline)
          ? ['queue', 'no-show', 'game']
          : entry.play
            ? ['queue', 'no-show']
            : ['queue'];
      await clearTimers(roundPath(entry.wallet, entry.id), remove);
    }
    if (current.payout || current.issue)
      await deadlines.update<MatchDocument>(path, (value) => ({
        value,
        deadlines: { 'no-show': null },
      }));
  }

  async function tryAdmitLiquid(path: string): Promise<Entry> {
    const entry = await required<Entry>(path);
    if (
      !liquidBridge ||
      !entry.liquid?.enrolled ||
      entry.liquid.admitted ||
      !entry.receipt ||
      entry.paymentRejected ||
      !entry.payment ||
      !entry.queueExpiresAt
    ) {
      return entry;
    }
    try {
      await liquidBridge.admit(entry.origin, {
        roundId: entry.id,
        reference: entry.payment.reference,
        signature: entry.receipt.signature,
        slot: entry.receipt.slot,
        expiresAt: entry.queueExpiresAt,
      });
      return await store.change<Entry>(path, (current) =>
        current.liquid && !current.liquid.admitted
          ? { ...current, liquid: { ...current.liquid, admitted: true } }
          : current,
      );
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        return await store.change<Entry>(path, (current) =>
          current.liquid?.enrolled
            ? { ...current, liquid: { ...current.liquid, enrolled: false } }
            : current,
        );
      }
      console.error(`[p2p] liquid admit failed for round ${entry.id}`, error);
      return entry;
    }
  }

  async function publishLiquidPlay(path: string): Promise<void> {
    if (!liquidBridge) return;
    let entry = await required<Entry>(path);
    if (
      !entry.liquid?.enrolled ||
      entry.liquid.completed ||
      entry.cancelled ||
      entry.paymentRejected ||
      !entry.receipt ||
      !entry.finish ||
      entry.finish.result === null
    )
      return;
    if (!entry.liquid.admitted) {
      entry = await tryAdmitLiquid(path);
      if (!entry.liquid?.enrolled || !entry.liquid.admitted || !entry.finish || entry.finish.result === null)
        return;
    }
    const rules = definition(entry);
    if (!rules.humanSim) return;
    const score = rules.humanSim.scoreResult(copy(entry.finish.result));
    if (!Number.isFinite(score)) return;
    try {
      await liquidBridge.complete(entry.origin, {
        roundId: entry.id,
        score,
        startedAt: entry.play?.startedAt ?? entry.createdAt,
        finishedAt: now(),
      });
      await store.change<Entry>(path, (current) =>
        current.liquid && !current.liquid.completed
          ? { ...current, liquid: { ...current.liquid, completed: true } }
          : current,
      );
    } catch (error) {
      console.error(`[p2p] liquid complete failed for round ${entry.id}`, error);
    }
  }

  async function resume(path: string, at: number): Promise<Entry> {
    let entry = await required<Entry>(path);
    if (!entry.receipt) return entry;
    const shouldCancel =
      entry.cancelRequested ||
      entry.cancelled ||
      entry.paymentRejected ||
      (entry.queueExpiresAt !== null && at >= entry.queueExpiresAt);
    if (!shouldCancel && !matched(entry)) {
      entry = await tryAdmitLiquid(path);
    }
    if (entry.liquid?.retired) {
      entry = await advance(path, at);
      if (entry.finish || entry.issue) await clearTimers(path, ['game', 'no-show', 'queue']);
      await publishLiquidPlay(path);
      return required<Entry>(path);
    }
    const knownMatch = matched(entry);
    if (knownMatch) {
      await processMatch(knownMatch, entry, at);
      return required<Entry>(path);
    }
    const matchmaking = primitives.matchmaking(entry.origin);
    if (shouldCancel) {
      entry = await adopt(path, await matchmaking.cancelTicket(entry.id));
      if (entry.liquid?.retired) {
        await clearTimers(path, ['queue']);
      } else if (matched(entry)) {
        await processMatch(matched(entry)!, entry, at);
      } else {
        await refund(path);
        await clearTimers(path, ['queue', 'no-show', 'game']);
      }
    } else if (entry.ticketInput) {
      entry = await adopt(path, await matchmaking.createTicket(entry.ticketInput));
      if (entry.liquid?.retired) {
        entry = await advance(path, at);
        if (entry.finish || entry.issue) await clearTimers(path, ['game', 'no-show', 'queue']);
        await publishLiquidPlay(path);
      } else if (matched(entry)) {
        await processMatch(matched(entry)!, entry, at);
      } else if (entry.cancelled) {
        await refund(path);
        await clearTimers(path, ['queue', 'no-show', 'game']);
      } else {
        entry = await advance(path, at);
        if (entry.finish || entry.issue) await clearTimers(path, ['game', 'no-show']);
        await publishLiquidPlay(path);
      }
    }
    return required<Entry>(path);
  }

  async function acceptPayment(path: string, event: ReferenceConfirmed): Promise<void> {
    let entry = await required<Entry>(path);
    if (entry.receipt && entry.receipt.signature !== event.signature)
      throw new Error('Pay-in reference changed its receipt');
    if (!entry.receipt) {
      if (!entry.payment) throw new Error('Pay-in is not installed');
      let receipt: ConfirmedCharge;
      let rejected = false;
      try {
        receipt = await primitives.charge(event.signature, {
          payer: entry.wallet,
          payee: entry.terms.payee,
          mint: entry.terms.mint,
          amountCents: entry.terms.entryCents,
          memo: entry.payment.memo,
        });
      } catch (error) {
        if (!(error instanceof ChargeMismatchError)) throw error;
        receipt = error.charge;
        rejected = true;
      }
      const claim = await store.create(
        `${'p2p-receipts'}/${hash(entry.terms.payee)}/${hash(receipt.signature)}.json`,
        {
          revision: 0,
          owner: path,
          receipt,
        },
      );
      if (claim.owner !== path) {
        await store.change<Entry>(path, (current) => ({
          ...current,
          cancelled: true,
          issue: 'payment_already_used',
        }));
        return;
      }
      const acceptedAt = now();
      entry = await deadlines.update<Entry>(path, (current) => {
        if (current.receipt) return { value: current };
        const queueExpiresAt = acceptedAt + current.terms.queueWindowMs;
        const cancelled = current.cancelled || rejected;
        return {
          value: {
            ...current,
            receipt,
            paymentRejected: rejected,
            cancelled,
            payment: { ...current.payment!, signature: receipt.signature },
            queueExpiresAt,
            // The ticket states the game's entry price, for Bankroll to show,
            // and the path that opens its offer, when the app names one.
            ticketInput: {
              id: current.id,
              player: current.wallet,
              queue: { key: current.terms.queue, size: 2 },
              payload: copy(current.challenge) as Json,
              expiresAt: queueExpiresAt,
              displayEntryCents: current.terms.entryCents,
              ...(Object.hasOwn(joinPaths, current.terms.offerId)
                ? { joinPath: joinPaths[current.terms.offerId] }
                : {}),
            },
            issue: rejected ? 'payment_mismatch' : current.issue,
          },
          deadlines: cancelled ? {} : { queue: queueExpiresAt },
        };
      });
    }
    await resume(path, now());
  }

  function eventMeta(event: AppEvent): EventMeta | null {
    const value = event.meta;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.engine !== namespace)
      return null;
    if (
      typeof value.path !== 'string' ||
      (!value.path.startsWith(`${namespace}/rounds/`) &&
        !value.path.startsWith(`${namespace}/matches/`) &&
        !value.path.startsWith(`${namespace}/liquid-payouts/`)) ||
      value.path.includes('..') ||
      typeof value.token !== 'string' ||
      !Number.isSafeInteger(value.baseRevision) ||
      Number(value.baseRevision) < 0 ||
      !['payin', 'payout', 'deadline', 'liquid_payout'].includes(String(value.kind))
    )
      throw new Error('Invalid engine event metadata');
    if (value.kind === 'deadline' && !['queue', 'no-show', 'game'].includes(String(value.purpose)))
      throw new Error('Invalid deadline purpose');
    return value as unknown as EventMeta;
  }

  async function onEvent(event: AppEvent): Promise<void> {
    const meta = eventMeta(event);
    if (!meta) return;
    type Owned = Entry | MatchDocument | LiquidPayoutDocument;
    let document = await required<Owned>(meta.path);
    const active = (value: Owned) => {
      if (meta.kind === 'deadline')
        return (
          value.kind !== 'liquid_payout' &&
          event.type === 'timer.fired' &&
          value.timers[meta.purpose!]?.token === meta.token &&
          value.timers[meta.purpose!]?.id === event.id
        );
      if (event.type === 'timer.fired') return false;
      if (meta.kind === 'payin')
        return (
          value.kind === 'round' &&
          value.payment?.reference === event.reference &&
          value.payment.idempotencyKey === meta.token
        );
      return (
        value.payout?.attempt.id === meta.token &&
        value.payout.attempt.reference === event.reference
      );
    };
    if (!active(document)) {
      await store.fence(meta.path, meta.baseRevision);
      document = await required<Owned>(meta.path);
      if (!active(document)) return;
    }
    if (meta.kind === 'payout' || meta.kind === 'liquid_payout') {
      if (event.type === 'reference.confirmed') {
        await payments.confirm(meta.path, event.reference, event.signature);
        if (document.kind === 'liquid_payout' && liquidBridge) {
          await liquidBridge.reportSubmitted(document.origin, document.obligationId, {
            reference: event.reference,
            signature: event.signature,
          });
        }
      } else if (event.type === 'reference.expired') {
        await payments.expire(meta.path, event.reference);
        if (document.kind === 'liquid_payout' && liquidBridge) {
          const latest = await required<LiquidPayoutDocument>(meta.path);
          if (latest.payout && !latest.payout.attempt.held) {
            await liquidBridge.reportSubmitted(document.origin, document.obligationId, {
              reference: latest.payout.attempt.reference,
              ...(latest.payout.attempt.signature
                ? { signature: latest.payout.attempt.signature }
                : {}),
            });
          }
        }
      }
      return;
    }
    if (document.kind === 'liquid_payout') return;
    if (document.kind === 'match') {
      const admission = document.match.tickets.find((item) => !synthetic(item.input.player));
      if (!admission) throw new Error('Match has no real player');
      await processMatch(
        document.match,
        await required<Entry>(roundPath(admission.input.player, admission.input.id)),
        now(),
      );
      return;
    }
    if (meta.kind === 'payin' && event.type === 'reference.confirmed')
      await acceptPayment(meta.path, event);
    else if (meta.kind === 'payin' && event.type === 'reference.expired') {
      await store.change<Entry>(meta.path, (current) =>
        current.receipt || current.cancelled ? current : { ...current, cancelled: true },
      );
      await resume(meta.path, now());
    } else if (event.type === 'timer.fired') {
      const slot = document.timers[meta.purpose!]!;
      if (now() < slot.dueAt) throw new Error('Deadline delivered before its business cutoff');
      await advance(meta.path, now());
      await resume(meta.path, now());
    }
  }

  async function view(entry: Entry): Promise<RoundView<V, R>> {
    const match = matched(entry);
    const settlement = match
      ? ((await store.read<MatchDocument>(matchPath(match.id)))?.value ?? null)
      : null;
    const opponentWallet =
      match?.tickets.find((admission) => admission.input.player !== entry.wallet)?.input.player ??
      null;
    const payout = entry.payout ?? settlement?.payout;
    let issue = entry.issue ?? settlement?.issue ?? payout?.issue ?? null;
    let gameView: V | null = null;
    if (entry.play) {
      try {
        gameView = copy(definition(entry).view(copy(entry.play.state), context(entry, now())));
      } catch (error) {
        if (error instanceof EngineError && error.code === 'game_version_unavailable') throw error;
        issue ??= 'game_view_fault';
      }
    }
    const at = now();
    const startAt = startDeadline(entry);
    const live = Boolean(
      entry.receipt &&
      entry.ticket &&
      entry.ticket.state !== 'cancelled' &&
      !entry.paymentRejected &&
      !entry.cancelled &&
      !entry.cancelRequested &&
      !issue &&
      (match || (entry.queueExpiresAt !== null && at < entry.queueExpiresAt)),
    );
    const payment =
      entry.payment &&
      !entry.receipt &&
      !entry.cancelled &&
      !issue &&
      Date.parse(entry.payment.expiresAt) > at
        ? {
            amountCents: entry.payment.amountCents,
            reference: entry.payment.reference,
            memo: entry.payment.memo,
            idempotencyKey: entry.payment.idempotencyKey,
            expiresAt: entry.payment.expiresAt,
          }
        : null;
    return {
      id: entry.id,
      gameId: entry.gameId,
      version: entry.version,
      createdAt: entry.createdAt,
      status:
        issue || payout?.status === 'needs_attention'
          ? 'needs_attention'
          : entry.cancelled
            ? 'cancelled'
            : entry.finish
              ? entry.finish.reason === 'forfeit'
                ? 'forfeited'
                : 'finished'
              : entry.play
                ? 'playing'
                : entry.receipt
                  ? entry.ticket
                    ? 'ready'
                    : 'initializing'
                  : entry.payment
                    ? 'awaiting_payment'
                    : 'initializing',
      sequence: entry.sequence,
      entryCents: entry.terms.entryCents,
      payment,
      paid: Boolean(entry.receipt && !entry.paymentRejected),
      opponent: match ? 'matched' : entry.cancelled ? 'cancelled' : 'waiting',
      opponentUsername: opponentWallet ? (settlement?.usernames?.[opponentWallet] ?? null) : null,
      opponentResult: opponentWallet
        ? ((settlement?.finishes?.[opponentWallet]?.result as R | null | undefined) ?? null)
        : null,
      game: gameView,
      result: entry.finish?.result ?? null,
      deadlines: {
        queue: entry.queueExpiresAt,
        start: startAt,
        play: entry.play?.endsAt ?? null,
        submission: entry.play?.closesAt ?? null,
      },
      allowed: {
        start: live && !entry.play && !entry.finish && (startAt === null || at < startAt),
        act: live && Boolean(entry.play && !entry.finish && at < entry.play.closesAt),
      },
      outcome: settlement?.outcome
        ? {
            kind:
              settlement.outcome.kind === 'tie'
                ? 'tie'
                : settlement.outcome.winner === entry.wallet
                  ? 'win'
                  : 'loss',
            amountCents:
              settlement.outcome.kind === 'tie'
                ? entry.terms.entryCents
                : settlement.outcome.winner === entry.wallet
                  ? entry.terms.prizeCents
                  : 0,
          }
        : null,
      payout: payout
        ? {
            kind: entry.payout ? 'refund' : 'prize',
            status: payout.status,
            signature: payout.signature,
          }
        : null,
      liquid: entry.liquid
        ? {
            enrolled: entry.liquid.enrolled,
            retired: entry.liquid.retired,
            termsVersion: entry.liquid.termsVersion,
          }
        : null,
      issue,
    };
  }

  const commandKey = (commandId: string) => hash(identifier(commandId));
  function duplicate(entry: Entry, commandId: string, fingerprint: string) {
    const receipt = entry.commands[commandKey(commandId)];
    if (receipt && receipt.fingerprint !== fingerprint) throw new EngineError('command_conflict');
    return receipt;
  }
  const acknowledge = (
    entry: Entry,
    commandId: string,
    fingerprint: string,
    at: number,
  ): Entry => ({
    ...entry,
    sequence: entry.sequence + 1,
    commands: {
      ...entry.commands,
      [commandKey(commandId)]: { fingerprint, acceptedAt: at, sequence: entry.sequence + 1 },
    },
  });
  async function response(path: string, commandId: string): Promise<CommandResult<V, R>> {
    const entry = await required<Entry>(path);
    return {
      command: { id: commandId, sequence: entry.commands[commandKey(commandId)].sequence },
      round: await view(entry),
    };
  }

  async function enter(
    actor: Actor,
    input: { commandId: string; offerId?: string; liquid?: boolean },
  ): Promise<CommandResult<V, R>> {
    identifier(actor.wallet);
    const key = commandKey(input.commandId);
    const offerId = input.offerId ?? 'default';
    const wantLiquid = input.liquid !== false && Boolean(liquidBridge);
    identifier(offerId);
    const fingerprint = canonical({
      type: 'enter',
      offerId,
      ...(typeof input.liquid === 'boolean' ? { liquid: input.liquid } : {}),
    });
    const intentPath = `${namespace}/commands/${hash(actor.wallet)}/${key}.json`;
    type Intent = { revision: number; fingerprint: string; round: Entry };
    let intent = (await store.read<Intent>(intentPath))?.value;
    if (!intent) {
      if (!Object.hasOwn(offers, offerId)) throw new EngineError('unknown_offer');
      const at = now();
      const id = `${String(1_000_000_000_000_000 - at).padStart(16, '0')}-${randomUUID().replaceAll('-', '')}`;
      const origin = await options.origin();
      const url = new URL(origin);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin)
        throw new EngineError('invalid_origin');
      const terms = termsFor(
        game.id,
        game.version,
        game.durationMs,
        game.submissionGraceMs ?? 0,
        offerId,
        offers[offerId],
        options.treasury.terms(),
      );
      let seed: string = randomUUID();
      let payment: Entry['payment'] = null;
      let liquidState: Entry['liquid'] = null;
      const path = roundPath(actor.wallet, id);
      if (wantLiquid && liquidBridge) {
        const status = await liquidBridge.status(origin);
        if (status.open && Object.hasOwn(status.offers, offerId)) {
          const token = randomUUID();
          const reference = await primitives.reference({
            origin,
            meta: { engine: namespace, kind: 'payin', path, token, baseRevision: 0 },
          });
          if (Date.parse(reference.expiresAt) <= now())
            throw new Error('Entry reference expired during preparation');
          payment = {
            amountCents: terms.entryCents,
            ...reference,
            memo: `p2p:entry:${id}`,
            idempotencyKey: token,
            signature: null,
          };
          try {
            const prepared = await liquidBridge.prepare(origin, {
              roundId: id,
              offerId,
              player: actor.wallet,
              reference: reference.reference,
              expiresAt: at + terms.queueWindowMs,
            });
            seed = prepared.seed;
            liquidState = {
              enrolled: true,
              seed: prepared.seed,
              calibrationId: prepared.calibrationId,
              termsVersion: prepared.termsVersion,
              admitted: false,
              completed: false,
              retired: false,
            };
            await store.create<LiquidRoundIndex>(liquidRoundPath(id), {
              revision: 0,
              wallet: actor.wallet,
              roundPath: path,
            });
          } catch {
            // Fall back cleanly to native same-game matchmaking using the same payment reference.
          }
        }
      }
      const challenge = copy(game.parseChallenge(game.challenge(seed)));
      const round: Entry = {
        schema: 1,
        kind: 'round',
        revision: 0,
        id,
        wallet: actor.wallet,
        username: actor.username ?? null,
        origin,
        createdAt: at,
        gameId: game.id,
        version: game.version,
        terms,
        challenge,
        payment,
        receipt: null,
        paymentRejected: false,
        queueExpiresAt: null,
        ticketInput: null,
        ticket: null,
        cancelRequested: false,
        cancelled: false,
        play: null,
        finish: null,
        sequence: 0,
        commands: { [key]: { fingerprint, acceptedAt: at, sequence: 0 } },
        timers: {},
        payout: null,
        liquid: liquidState,
        issue: null,
      };
      intent = await store.create<Intent>(intentPath, { revision: 0, fingerprint, round });
    }
    if (intent.fingerprint !== fingerprint) throw new EngineError('command_conflict');
    const path = roundPath(actor.wallet, intent.round.id);
    await store.create(path, intent.round);
    for (let count = 0; count < 20; count++) {
      const entry = await required<Entry>(path);
      if (entry.payment || entry.cancelled) {
        await resume(path, now());
        return response(path, input.commandId);
      }
      const token = randomUUID();
      const reference = await primitives.reference({
        origin: entry.origin,
        meta: { engine: namespace, kind: 'payin', path, token, baseRevision: entry.revision },
      });
      if (Date.parse(reference.expiresAt) <= now())
        throw new Error('Entry reference expired during preparation');
      const installed = await store.conditional<Entry>(path, entry.revision, (current) => ({
        ...current,
        payment: {
          amountCents: current.terms.entryCents,
          ...reference,
          memo: `p2p:entry:${current.id}`,
          idempotencyKey: token,
          signature: null,
        },
      }));
      if (installed) return response(path, input.commandId);
    }
    throw new Error('Entry preparation contended');
  }

  type Command = { roundId: string; commandId: string };
  async function run(
    actor: Actor,
    input: Command,
    operation: 'start' | 'act',
    action?: { sequence: number; value: unknown },
  ): Promise<CommandResult<V, R>> {
    commandKey(input.commandId);
    const path = roundPath(actor.wallet, input.roundId);
    const at = now();
    const fingerprint = canonical({
      type: operation,
      ...(action ? { sequence: action.sequence, action: action.value } : {}),
    });
    const before = await required<Entry>(path);
    if (duplicate(before, input.commandId, fingerprint)) {
      await resume(path, at);
      return response(path, input.commandId);
    }
    await resume(path, at);
    await deadlines.update<Entry>(path, (entry) => {
      if (duplicate(entry, input.commandId, fingerprint)) return { value: entry };
      if (entry.issue) throw new EngineError('needs_attention');
      if (!entry.receipt || entry.paymentRejected) throw new EngineError('payment_required');
      if (entry.cancelled || entry.cancelRequested || entry.finish)
        throw new EngineError('round_closed');
      if (
        operation === 'act' &&
        (!Number.isSafeInteger(action!.sequence) || entry.sequence !== action!.sequence)
      )
        throw new EngineError('stale_sequence');
      let next = entry;
      try {
        const rules = definition(entry);
        if (operation === 'start') {
          const due = startDeadline(entry);
          if (due !== null && at >= due) throw new EngineError('start_window_closed');
          if (!entry.play) {
            next = {
              ...entry,
              play: {
                state: null as S,
                startedAt: at,
                endsAt: at + rules.durationMs,
                closesAt: at + rules.durationMs + (rules.submissionGraceMs ?? 0),
                nextDeadlineAt: 0,
              },
            };
            next = progress(next, rules.start(context(next, at)), at, 'played');
          }
        } else {
          if (!entry.play) throw new EngineError('not_started');
          if (at >= entry.play.closesAt) throw new EngineError('round_closed');
          const parsed = rules.parseAction(copy(action!.value));
          next = progress(
            entry,
            rules.step(
              copy(entry.play.state),
              { type: 'action', action: parsed },
              context(entry, at),
            ),
            at,
            'played',
          );
        }
      } catch (error) {
        if (
          error instanceof EngineError &&
          [
            'invalid_action',
            'game_version_unavailable',
            'start_window_closed',
            'not_started',
            'round_closed',
          ].includes(error.code)
        )
          throw error;
        return {
          value: acknowledge({ ...entry, issue: 'game_fault' }, input.commandId, fingerprint, at),
        };
      }
      return {
        value: acknowledge(next, input.commandId, fingerprint, at),
        ...(!next.finish && next.play ? { deadlines: { game: next.play.nextDeadlineAt } } : {}),
      };
    });
    await resume(path, at);
    return response(path, input.commandId);
  }

  async function history(actor: Actor, input: { cursor?: string; limit?: number } = {}) {
    const prefix = roundPrefix(actor.wallet);
    const limit = input.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new EngineError('invalid_limit');
    let cursor: string | undefined;
    if (input.cursor) {
      try {
        if (input.cursor.length > 8_192) throw new Error('Cursor too large');
        const decoded = JSON.parse(Buffer.from(input.cursor, 'base64url').toString());
        if (decoded.owner !== prefix || typeof decoded.cursor !== 'string')
          throw new Error('Wrong cursor owner');
        cursor = decoded.cursor;
      } catch {
        throw new EngineError('invalid_cursor');
      }
    }
    const page = await options.store.list<Entry>(prefix, { limit, ...(cursor ? { cursor } : {}) });
    return {
      rounds: await Promise.all(page.items.map(view)),
      cursor: page.cursor
        ? Buffer.from(JSON.stringify({ owner: prefix, cursor: page.cursor })).toString('base64url')
        : null,
    };
  }

  async function inspect(
    actor: Actor,
    input: { wallet: string; roundId: string },
  ): Promise<Omit<OperatorInspection<V, R>, 'round'> & { round: RoundView<V, R> }> {
    if (!(await options.authorizeOperator?.(actor))) throw new EngineError('forbidden');
    const entry = await required<Entry>(roundPath(input.wallet, input.roundId));
    const match = matched(entry);
    const settlement = match ? (await store.read<MatchDocument>(matchPath(match.id)))?.value : null;
    const payout = entry.payout ?? settlement?.payout;
    return {
      round: await view(entry),
      receipt: copy(entry.receipt),
      matchId: match?.id ?? null,
      payment: payout
        ? {
            id: payout.id,
            payee: payout.payee,
            recipients: copy(payout.recipients),
            status: payout.status,
            signature: payout.signature,
            issue: payout.issue,
            attempts: [...payout.retired, payout.attempt].map((attempt) => ({
              id: attempt.id,
              reference: attempt.reference,
              mode: attempt.mode,
              signature: attempt.signature,
              expiresAt: attempt.expiresAt,
              lastValidBlockHeight: attempt.lastValidBlockHeight,
              claimed: attempt.claim !== null,
            })),
          }
        : null,
    };
  }

  async function reconcile(actor: Actor, input: { wallet: string; roundId: string }) {
    if (!(await options.authorizeOperator?.(actor))) throw new EngineError('forbidden');
    const path = roundPath(input.wallet, input.roundId);
    const entry = await required<Entry>(path);
    await payments.reconcile(
      entry.payout ? path : matched(entry) ? matchPath(matched(entry)!.id) : path,
    );
    if (entry.liquid?.enrolled) {
      const ledger = (await store.read<LiquidRoundLedger>(liquidLedgerPath(entry.id)))?.value;
      if (ledger) {
        for (const obId of Object.keys(ledger.obligations)) {
          const docPath = liquidPayoutPath(obId);
          const existing = (await store.read<LiquidPayoutDocument>(docPath))?.value;
          if (!existing?.payout) continue;
          await payments.reconcile(docPath);
          const latest = await required<LiquidPayoutDocument>(docPath);
          if (latest.payout && !latest.payout.attempt.held && liquidBridge) {
            await liquidBridge.reportSubmitted(entry.origin, obId, {
              reference: latest.payout.attempt.reference,
              ...(latest.payout.attempt.signature
                ? { signature: latest.payout.attempt.signature }
                : {}),
            });
          }
        }
      }
    }
    return view(await required<Entry>(path));
  }

  async function handleLiquidPayout(event: MatchmakingPayoutRequested): Promise<void> {
    if (!liquidBridge) return;
    const origin = await options.origin();
    const ob = await liquidBridge.getObligation(origin, event.obligationId);
    if (ob.state === 'paid') return;

    const index = (await store.read<LiquidRoundIndex>(liquidRoundPath(ob.fromRoundId)))?.value;
    if (!index) throw new Error(`Unknown Liquid round ${ob.fromRoundId}`);
    const entry = await required<Entry>(index.roundPath);
    if (!entry.liquid?.enrolled || !entry.receipt || entry.paymentRejected) {
      throw new Error(`Round ${ob.fromRoundId} is not an admitted Liquid entry`);
    }
    if (
      ob.mint !== entry.receipt.mint ||
      ob.treasury !== entry.terms.payee ||
      !Number.isSafeInteger(ob.playerCents) ||
      ob.playerCents <= 0 ||
      !Number.isSafeInteger(ob.creatorCents) ||
      ob.creatorCents < 0 ||
      (ob.kind !== 'prize' && ob.creatorCents !== 0)
    ) {
      throw new Error(`Liquid obligation ${ob.id} failed local verification`);
    }

    const totalCents = ob.playerCents + ob.creatorCents;
    const ledgerPath = liquidLedgerPath(entry.id);
    await store.create<LiquidRoundLedger>(ledgerPath, {
      revision: 0,
      claimedCents: 0,
      obligations: {},
    });
    // Independently enforce on the game's own store that cumulative payouts
    // for a round can NEVER exceed what the player paid into this round.
    await store.change<LiquidRoundLedger>(ledgerPath, (ledger) => {
      if (Object.hasOwn(ledger.obligations, ob.id)) {
        if (ledger.obligations[ob.id] !== totalCents) {
          throw new Error(`Liquid obligation ${ob.id} amount changed`);
        }
        return ledger;
      }
      if (ledger.claimedCents + totalCents > entry.receipt!.amountCents) {
        throw new Error(`Liquid obligations exceed paid amount for round ${entry.id}`);
      }
      return {
        ...ledger,
        claimedCents: ledger.claimedCents + totalCents,
        obligations: { ...ledger.obligations, [ob.id]: totalCents },
      };
    });

    const payoutDocPath = liquidPayoutPath(ob.id);
    const recipients: PayRecipient[] = [{ to: ob.toWallet, amountCents: ob.playerCents }];
    if (ob.creatorCents > 0 && ob.creatorWallet !== ob.treasury) {
      const existing = recipients.find((r) => r.to === ob.creatorWallet);
      if (existing) existing.amountCents += ob.creatorCents;
      else recipients.push({ to: ob.creatorWallet, amountCents: ob.creatorCents });
    }

    await store.create<LiquidPayoutDocument>(payoutDocPath, {
      schema: 1,
      kind: 'liquid_payout',
      revision: 0,
      obligationId: ob.id,
      fromRoundId: entry.id,
      origin: entry.origin,
      payout: null,
    });

    for (let count = 0; count < 20; count++) {
      const doc = await required<LiquidPayoutDocument>(payoutDocPath);
      if (doc.payout) {
        await payments.send(payoutDocPath);
        const latest = await required<LiquidPayoutDocument>(payoutDocPath);
        if (latest.payout && !latest.payout.attempt.held) {
          await liquidBridge.reportSubmitted(entry.origin, ob.id, {
            reference: latest.payout.attempt.reference,
            ...(latest.payout.attempt.signature ? { signature: latest.payout.attempt.signature } : {}),
          });
        }
        return;
      }
      const installed = await payments.install<LiquidPayoutDocument>(
        payoutDocPath,
        doc.revision,
        {
          id: `liquid:${ob.id}`,
          payee: ob.treasury,
          recipients,
          memo: ob.memo,
        },
        (current, payout) => ({ ...current, payout }),
      );
      if (installed) {
        await payments.send(payoutDocPath);
        const latest = await required<LiquidPayoutDocument>(payoutDocPath);
        if (latest.payout && !latest.payout.attempt.held) {
          await liquidBridge.reportSubmitted(entry.origin, ob.id, {
            reference: latest.payout.attempt.reference,
            ...(latest.payout.attempt.signature ? { signature: latest.payout.attempt.signature } : {}),
          });
        }
        return;
      }
    }
    throw new Error('Liquid payout preparation contended');
  }

  async function liquidStatus(): Promise<LiquidStatus> {
    if (!liquidBridge) return { open: false, termsVersion: 'liquid-v1', offers: {} };
    const origin = await options.origin();
    return liquidBridge.status(origin);
  }

  async function liquidResult(actor: Actor, roundId: string): Promise<unknown | null> {
    if (!liquidBridge) return null;
    identifier(actor.wallet);
    const path = roundPath(actor.wallet, roundId);
    const entry = await required<Entry>(path);
    if (!entry.liquid?.enrolled) return null;
    if (entry.finish && !entry.liquid.completed) await publishLiquidPlay(path);
    return liquidBridge.receipt(entry.origin, { roundId: entry.id, player: actor.wallet });
  }

  const webhook: BankrollWebhookHandlers = {
    onConfirmed: onEvent,
    onExpired: onEvent,
    onFired: onEvent,
    onPayoutRequested: handleLiquidPayout,
  };
  return {
    enter,
    start: (actor: Actor, input: Command) => run(actor, input, 'start'),
    act: (actor: Actor, input: Command & { sequence: number; action: unknown }) =>
      run(actor, input, 'act', { sequence: input.sequence, value: input.action }),
    resumeExisting: async (actor: Actor, roundId: string) =>
      view(await resume(roundPath(actor.wallet, roundId), now())),
    get: async (actor: Actor, roundId: string) =>
      view(await required<Entry>(roundPath(actor.wallet, roundId))),
    history,
    inspect,
    reconcile,
    liquidStatus,
    liquidResult,
    webhook,
  };
}
