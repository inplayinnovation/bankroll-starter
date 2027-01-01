import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HSUSD_MINT } from '@joinbankroll/sdk/server';
import type { StoreBackend } from '@joinbankroll/sdk/store';

import { createP2PEngine, defineGame, type LiquidBridge } from '..';
import { createBankrollPrimitives, PayoutRefused, type BankrollPrimitives } from '../bankroll';

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(buf: Buffer): string {
  let num = 0n;
  for (const byte of buf) num = (num << 8n) + BigInt(byte);
  const chars: string[] = [];
  while (num > 0n) {
    chars.push(B58_ALPHABET[Number(num % 58n)]!);
    num /= 58n;
  }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) chars.push('1');
  return chars.reverse().join('');
}

function makeTestAppKey(): string {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const seed = privDer.subarray(privDer.length - 32);
  const pub = Buffer.from(pubJwk.x!, 'base64url');
  return encodeBase58(Buffer.concat([seed, pub]));
}

function memoryStore(): StoreBackend {
  const data = new Map<string, { value: unknown; version: number }>();
  return {
    async readJson<T>(key: string) {
      const row = data.get(key);
      return row ? { value: structuredClone(row.value) as T, etag: String(row.version) } : null;
    },
    async writeJson<T>(key: string, value: T, ifMatch?: string) {
      const row = data.get(key);
      if (ifMatch && (!row || String(row.version) !== ifMatch)) {
        const err = new Error('Precondition failed') as Error & { code?: string };
        err.code = 'precondition_failed';
        throw err;
      }
      const next = (row?.version ?? 0) + 1;
      data.set(key, { value: structuredClone(value), version: next });
    },
    async createIfAbsent<T>(key: string, value: T) {
      if (data.has(key)) return false;
      data.set(key, { value: structuredClone(value), version: 1 });
      return true;
    },
    async list<T>(prefix: string) {
      const items: T[] = [];
      for (const [k, row] of data) {
        if (k.startsWith(prefix)) items.push(structuredClone(row.value) as T);
      }
      return { items, cursor: undefined };
    },
  };
}

const tapGame = defineGame<
  { target: number },
  { clicks: number },
  { tap: number },
  { score: number },
  { clicks: number; target: number }
>({
  id: 'tap-duel',
  version: 1,
  durationMs: 10_000,
  challenge: (seed) => ({ target: 5 + (seed.length % 5) }),
  parseChallenge: (v) => v as { target: number },
  parseAction: (v) => v as { tap: number },
  start: () => ({ status: 'running', state: { clicks: 0 } }),
  step: (state, event, ctx) => {
    if (event.type === 'deadline') return { status: 'finished', state, result: { score: state.clicks } };
    const next = { clicks: state.clicks + Math.max(0, Math.min(10, event.action.tap)) };
    if (next.clicks >= ctx.challenge.target) return { status: 'finished', state: next, result: { score: next.clicks } };
    return { status: 'running', state: next };
  },
  view: (state, ctx) => ({ clicks: state.clicks, target: ctx.challenge.target }),
  compare: (a, b) => (a.score === b.score ? 'tie' : a.score > b.score ? 'a' : 'b'),
  humanSim: {
    inputRegime: { spatial: 'none', timing: 'self_paced' },
    pointerToAction: (g) => ({ tap: Math.max(1, Math.round((g.releasedAtMs % 5) + 1)) }),
    scoreResult: (r) => r.score,
  },
});

const TREASURY = 'D1FPV35c5ptcvs8HXWPbz2ngoK6DgDijLthMozTCb4Ez';
const CREATOR = 'FrmbeiQ8NJMvyyhLYvNbEiqkeQn5Hjnx6eKWqzVD1Uob';
const PLAYER = '7T7sh6KNS6rs4ezytiexk9TGPvXtL9dzk6PChXeoT3Dh';
const WINNER = 'EhCCBbrNc1zXf3pf5j4vdRPKKEewCaqy7iu4nB8PUqj';

describe('Starter built-in Liquid Matchmaking', () => {
  it('enrolls before payment with a rotated seed, admits, publishes score, suppresses native refund on retirement, and caps payouts at entryCents', async () => {
    const store = memoryStore();
    let clock = 1_750_000_000_000;
    let refCounter = 0;
    let retired = false;
    const sentPayouts: Array<{ id: string; recipients: unknown[] }> = [];
    const submittedReports: Array<{ id: string; ref: string; sig?: string }> = [];
    const obligations = new Map<string, ReturnType<LiquidBridge['getObligation']> extends Promise<infer T> ? T : never>();

    const primitives: BankrollPrimitives = {
      async reference({ meta }) {
        refCounter += 1;
        const ref = `Ref${String(refCounter).padStart(41, '1')}`;
        return { reference: ref, expiresAt: new Date(clock + 600_000).toISOString(), meta };
      },
      async timer({ dueAt }) {
        return { id: `timer-${dueAt}`, at: new Date(dueAt).toISOString() };
      },
      matchmaking() {
        return {
          async createTicket(input) {
            return retired
              ? ({ id: input.id, state: 'liquid', admission: { input, createdAt: clock, payload: input.payload } } as never)
              : { id: input.id, state: 'waiting', admission: { input, createdAt: clock, payload: input.payload } };
          },
          async cancelTicket(id) {
            if (retired) {
              return { id, state: 'liquid', admission: null } as never;
            }
            return { id, state: 'cancelled', admission: null, reason: 'requested', cancelledAt: clock };
          },
          async listTickets() {
            return { tickets: [], nextCursor: null };
          },
        };
      },
      async charge(sig, expected) {
        return {
          signature: sig,
          slot: 100,
          payer: expected.payer,
          payee: expected.payee,
          mint: expected.mint,
          amountCents: expected.amountCents,
          memo: expected.memo ?? null,
        };
      },
      async prepare({ id, reference, recipients }) {
        sentPayouts.push({ id, recipients });
        return { id, reference, transaction: 'dHg=', signature: null, lastValidBlockHeight: null, mode: 'hosted' };
      },
      async send(attempt) {
        return `sig-${attempt.reference}`;
      },
      async reconcile() {
        return { status: 'unresolved' };
      },
      async verify() {},
    };

    const prepareSpy = vi.fn(async (_origin, input) => ({
      entryId: `1:${input.roundId}`,
      seed: 'rotated-seed-07',
      calibrationId: 'cal-07',
      termsVersion: 'liquid-v1',
      entryCents: 100,
      feeCents: 10,
    }));
    const admitSpy = vi.fn(async () => ({ admitted: true }));
    const completeSpy = vi.fn(async () => ({ completed: true }));

    const bridge: LiquidBridge = {
      status: async () => ({ open: true, termsVersion: 'liquid-v1', offers: { default: { entryCents: 100, feeCents: 10, queueWindowMs: 86_400_000 } } }),
      prepare: prepareSpy,
      admit: admitSpy,
      complete: completeSpy,
      getObligation: async (_origin, id) => {
        const ob = obligations.get(id);
        if (!ob) throw new Error('not_found');
        return ob;
      },
      reportSubmitted: async (_origin, id, input) => {
        submittedReports.push({ id, ref: input.reference, sig: input.signature });
      },
      receipt: async () => ({ version: 2 }),
    };

    const engine = createP2PEngine({
      game: tapGame,
      store,
      origin: () => 'https://tap-duel.vercel.app',
      offers: { default: { entryCents: 100, creatorFeeBps: 1_000 } },
      treasury: {
        terms: () => ({ payee: TREASURY, creatorWallet: CREATOR, mint: HSUSD_MINT }),
        signer: () => ({ address: TREASURY, sendTransaction: async () => 'sig' }) as never,
      },
      primitives,
      liquid: { bridge },
      now: () => clock,
    });

    // 1. Play with no explicit liquid flag enrolls by default before payment and pins rotated seed.
    const entered = await engine.handle({ wallet: PLAYER }, { type: 'play', commandId: 'cmd-1', offerId: 'default' });
    expect(entered.kind).toBe('round');
    if (entered.kind !== 'round') throw new Error('expected round');
    expect(entered.payment).not.toBeNull();
    expect(entered.round.liquid).toEqual({ enrolled: true, retired: false, termsVersion: 'liquid-v1' });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    // If prepare rejects (e.g. creator opted out or intake closed), play falls back cleanly to native.
    prepareSpy.mockRejectedValueOnce(new Error('liquid_unavailable'));
    const fallbackRound = await engine.handle({ wallet: WINNER }, { type: 'play', commandId: 'cmd-fallback', offerId: 'default' });
    expect(fallbackRound.kind).toBe('round');
    if (fallbackRound.kind === 'round') {
      expect(fallbackRound.payment).not.toBeNull();
      expect(fallbackRound.round.liquid).toBeNull();
    }

    // 2. Payment confirms -> Liquid admit runs automatically.
    const roundPath = `p2p/tap-duel/rounds/${(await import('node:crypto')).createHash('sha256').update(PLAYER).digest('hex')}/${entered.round.id}.json`;
    await engine.webhook.onConfirmed({
      type: 'reference.confirmed',
      reference: entered.payment!.reference,
      signature: 'payin-sig-1',
      slot: 100,
      meta: { engine: 'p2p/tap-duel', kind: 'payin', path: roundPath, token: entered.payment!.idempotencyKey, baseRevision: 0 },
    });
    expect(admitSpy).toHaveBeenCalledTimes(1);

    // 3. Player starts and plays -> score publishes to Liquid automatically.
    const started = await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered.round.id });
    if (started.kind !== 'round') throw new Error('expected round');
    const finished = await engine.handle(
      { wallet: PLAYER },
      { type: 'act', roundId: entered.round.id, commandId: 'act-1', sequence: started.sequence, action: { tap: 10 } },
    );
    expect(finished.kind).toBe('round');
    expect(completeSpy).toHaveBeenCalledWith(
      'https://tap-duel.vercel.app',
      expect.objectContaining({ roundId: entered.round.id, score: 10 }),
    );

    // 4. Ticket retires into Liquid -> native queue expiry must NOT issue a duplicate native refund!
    retired = true;
    clock += 24 * 60 * 60 * 1000 + 1000;
    const afterExpiry = await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered.round.id });
    if (afterExpiry.kind !== 'round') throw new Error('expected round');
    expect(afterExpiry.round.liquid?.retired).toBe(true);
    expect(sentPayouts).toHaveLength(0);

    // 5. Svix payout notice arrives for 90c prize + 10c fee (= 100c total).
    const ob1 = '11111111-1111-4111-8111-111111111111';
    obligations.set(ob1, {
      id: ob1,
      fromRoundId: entered.round.id,
      kind: 'prize',
      treasury: TREASURY,
      mint: HSUSD_MINT,
      toWallet: WINNER,
      playerCents: 90,
      creatorWallet: CREATOR,
      creatorCents: 10,
      memo: `liquid:${ob1}`,
      state: 'dispatched',
    });
    await engine.webhook.onPayoutRequested!({ type: 'matchmaking.payout_requested', obligationId: ob1, revision: 1 });
    expect(sentPayouts).toHaveLength(1);
    expect(sentPayouts[0]!.recipients).toEqual([
      { to: WINNER, amountCents: 90 },
      { to: CREATOR, amountCents: 10 },
    ]);
    expect(submittedReports).toHaveLength(1);

    // 6. A second bogus obligation trying to overspend past entryCents MUST be rejected locally!
    const ob2 = '22222222-2222-4222-8222-222222222222';
    obligations.set(ob2, {
      id: ob2,
      fromRoundId: entered.round.id,
      kind: 'refund',
      treasury: TREASURY,
      mint: HSUSD_MINT,
      toWallet: PLAYER,
      playerCents: 1,
      creatorWallet: CREATOR,
      creatorCents: 0,
      memo: `liquid:${ob2}`,
      state: 'dispatched',
    });
    await expect(
      engine.webhook.onPayoutRequested!({ type: 'matchmaking.payout_requested', obligationId: ob2, revision: 1 }),
    ).rejects.toThrow(/exceed paid amount/);
    expect(sentPayouts).toHaveLength(1);
  });

  it('accepts state="liquid" through the real createBankrollPrimitives HTTP matchmaking client on createTicket, cancelTicket, listTickets, resume, and 24h timer expiry', async () => {
    const prevMock = process.env.BANKROLL_MOCK;
    delete process.env.BANKROLL_MOCK;
    try {
      const appKey = makeTestAppKey();
      const store = memoryStore();
      let clock = 1_750_000_000_000;
      let workerRetired = false;
      let storedAdmission: Record<string, unknown> | null = null;
      const sentPayouts: Array<{ id: string }> = [];

      const fakeFetch: typeof fetch = async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as {
          operation: 'createTicket' | 'cancelTicket' | 'listTickets';
          input: Record<string, unknown>;
        };
        if (parsed.operation === 'createTicket') {
          if (!storedAdmission) {
            storedAdmission = { input: parsed.input, createdAt: clock, payload: parsed.input.payload };
          }
          const body = workerRetired
            ? { id: parsed.input.id, state: 'liquid', admission: storedAdmission }
            : { id: parsed.input.id, state: 'waiting', admission: storedAdmission };
          return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (parsed.operation === 'cancelTicket') {
          const body = workerRetired
            ? { id: parsed.input.id, state: 'liquid', admission: storedAdmission }
            : { id: parsed.input.id, state: 'cancelled', admission: storedAdmission, reason: 'expired', cancelledAt: clock };
          return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({
            tickets: storedAdmission
              ? [
                  { id: (storedAdmission.input as { id: string }).id, state: 'liquid', admission: storedAdmission },
                  { id: 'other-ticket', state: 'cancelled', admission: null, reason: 'requested', cancelledAt: clock },
                ]
              : [],
            nextCursor: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const realPrimitives = createBankrollPrimitives({
        payoutSigner: () => ({ address: TREASURY, sendTransaction: async () => 'sig' }) as never,
        now: () => clock,
        apiUrl: 'https://api.joinbankroll.com',
        appKey,
        fetch: fakeFetch,
      });

      let timerCounter = 0;
      const recordedTimers: Array<{ id: string; meta: Record<string, unknown> }> = [];
      const primitives: BankrollPrimitives = {
        ...realPrimitives,
        async reference({ meta }) {
          return { reference: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', expiresAt: new Date(clock + 600_000).toISOString(), meta };
        },
        async timer({ meta, dueAt }) {
          timerCounter += 1;
          const id = `timer-${timerCounter}`;
          recordedTimers.push({ id, meta });
          return { id, at: new Date(dueAt).toISOString() };
        },
        async charge(sig, expected) {
          return {
            signature: sig,
            slot: 101,
            payer: expected.payer,
            payee: expected.payee,
            mint: expected.mint,
            amountCents: expected.amountCents,
            memo: expected.memo ?? null,
          };
        },
        async prepare({ id, reference }) {
          sentPayouts.push({ id });
          return { id, reference, transaction: 'dHg=', signature: null, lastValidBlockHeight: null, mode: 'hosted' };
        },
      };

      const bridge: LiquidBridge = {
        status: async () => ({ open: true, termsVersion: 'liquid-v1', offers: { default: { entryCents: 100, feeCents: 10, queueWindowMs: 86_400_000 } } }),
        prepare: async (_origin, input) => ({
          entryId: `1:${input.roundId}`,
          seed: 'seed-real-http',
          calibrationId: 'cal-01',
          termsVersion: 'liquid-v1',
          entryCents: 100,
          feeCents: 10,
        }),
        admit: async () => ({ admitted: true }),
        complete: async () => ({ completed: true }),
        getObligation: async () => {
          throw new Error('not_found');
        },
        reportSubmitted: async () => {},
        receipt: async () => ({ version: 2 }),
      };

      const engine = createP2PEngine({
        game: tapGame,
        store,
        origin: () => 'https://tap-duel.vercel.app',
        offers: { default: { entryCents: 100, creatorFeeBps: 1_000 } },
        treasury: {
          terms: () => ({ payee: TREASURY, creatorWallet: CREATOR, mint: HSUSD_MINT }),
          signer: () => ({ address: TREASURY, sendTransaction: async () => 'sig' }) as never,
        },
        primitives,
        liquid: { bridge },
        now: () => clock,
      });

      const entered = await engine.handle({ wallet: PLAYER }, { type: 'play', commandId: 'cmd-http-1', offerId: 'default' });
      if (entered.kind !== 'round') throw new Error('expected round');
      const roundPath = `p2p/tap-duel/rounds/${(await import('node:crypto')).createHash('sha256').update(PLAYER).digest('hex')}/${entered.round.id}.json`;
      await engine.webhook.onConfirmed({
        type: 'reference.confirmed',
        reference: entered.payment!.reference,
        signature: 'payin-http-1',
        slot: 101,
        meta: { engine: 'p2p/tap-duel', kind: 'payin', path: roundPath, token: entered.payment!.idempotencyKey, baseRevision: 0 },
      });

      // Worker retires the ticket into Liquid; real HTTP client must accept state="liquid" on listTickets, createTicket (resume), and cancelTicket (24h timer)!
      workerRetired = true;
      const client = realPrimitives.matchmaking('https://tap-duel.vercel.app');
      const listed = await client.listTickets({ player: PLAYER });
      expect(listed.tickets).toHaveLength(2);
      expect((listed.tickets[0] as { state: string }).state).toBe('liquid');

      const resumed = await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered.round.id });
      if (resumed.kind !== 'round') throw new Error('expected round');
      expect(resumed.round.liquid?.retired).toBe(true);

      // Even if a 24h queue timer webhook fires directly against cancelTicket on a retired round, it succeeds cleanly with 0 native refunds.
      clock += 24 * 60 * 60 * 1000 + 1000;
      const queueTimer = recordedTimers.find((t) => t.meta.purpose === 'queue');
      if (queueTimer) {
        await engine.webhook.onFired!({
          type: 'timer.fired',
          id: queueTimer.id,
          at: new Date(clock).toISOString(),
          meta: queueTimer.meta as never,
        });
      }
      const cancelled = await client.cancelTicket(entered.round.id);
      expect((cancelled as { state: string }).state).toBe('liquid');
      expect(sentPayouts).toHaveLength(0);
    } finally {
      if (prevMock === undefined) delete process.env.BANKROLL_MOCK;
      else process.env.BANKROLL_MOCK = prevMock;
    }
  });

  it('withholds reporting a 429-held backoff reference and reports the sent replacement reference after retry', async () => {
    const store = memoryStore();
    let clock = 1_750_000_000_000;
    let refCounter = 0;
    let sendCalls = 0;
    const refs: Array<{ reference: string; meta: Record<string, unknown> }> = [];
    const submittedReports: Array<{ id: string; ref: string; sig?: string }> = [];
    const obId = '33333333-3333-4333-8333-333333333333';

    const primitives: BankrollPrimitives = {
      async reference({ meta }) {
        refCounter += 1;
        const ref = `Ref${String(refCounter).padStart(41, '1')}`;
        refs.push({ reference: ref, meta: meta as Record<string, unknown> });
        return { reference: ref, expiresAt: new Date(clock + 600_000).toISOString(), meta };
      },
      async timer({ dueAt }) {
        return { id: `timer-${dueAt}`, at: new Date(dueAt).toISOString() };
      },
      matchmaking() {
        return {
          async createTicket(input) {
            return { id: input.id, state: 'waiting', admission: { input, createdAt: clock, payload: input.payload } };
          },
          async cancelTicket(id) {
            return { id, state: 'cancelled', admission: null, reason: 'requested', cancelledAt: clock };
          },
          async listTickets() {
            return { tickets: [], nextCursor: null };
          },
        };
      },
      async charge(sig, expected) {
        return {
          signature: sig,
          slot: 100,
          payer: expected.payer,
          payee: expected.payee,
          mint: expected.mint,
          amountCents: expected.amountCents,
          memo: expected.memo ?? null,
        };
      },
      async prepare({ id, reference }) {
        return { id, reference, transaction: 'dHg=', signature: null, lastValidBlockHeight: null, mode: 'hosted' };
      },
      async send(attempt) {
        sendCalls += 1;
        if (sendCalls === 1) throw new PayoutRefused(new Error('429'));
        return `sig-${attempt.reference}`;
      },
      async reconcile() {
        return { status: 'unresolved' };
      },
      async verify() {},
    };

    const bridge: LiquidBridge = {
      status: async () => ({ open: true, termsVersion: 'liquid-v1', offers: { default: { entryCents: 100, feeCents: 10, queueWindowMs: 86_400_000 } } }),
      prepare: async (_origin, input) => ({
        entryId: `1:${input.roundId}`,
        seed: 'seed-retry',
        calibrationId: 'cal-01',
        termsVersion: 'liquid-v1',
        entryCents: 100,
        feeCents: 10,
      }),
      admit: async () => ({ admitted: true }),
      complete: async () => ({ completed: true }),
      getObligation: async () => ({
        id: obId,
        fromRoundId: roundId,
        kind: 'prize',
        treasury: TREASURY,
        mint: HSUSD_MINT,
        toWallet: WINNER,
        playerCents: 90,
        creatorWallet: CREATOR,
        creatorCents: 10,
        memo: `liquid:${obId}`,
        state: 'dispatched',
      }),
      reportSubmitted: async (_origin, id, input) => {
        submittedReports.push({ id, ref: input.reference, sig: input.signature });
      },
      receipt: async () => ({ version: 2 }),
    };

    const engine = createP2PEngine({
      game: tapGame,
      store,
      origin: () => 'https://tap-duel.vercel.app',
      offers: { default: { entryCents: 100, creatorFeeBps: 1_000 } },
      treasury: {
        terms: () => ({ payee: TREASURY, creatorWallet: CREATOR, mint: HSUSD_MINT }),
        signer: () => ({ address: TREASURY, sendTransaction: async () => 'sig' }) as never,
      },
      primitives,
      liquid: { bridge },
      now: () => clock,
    });

    const entered = await engine.handle({ wallet: PLAYER }, { type: 'play', commandId: 'cmd-r1', offerId: 'default' });
    if (entered.kind !== 'round') throw new Error('expected round');
    const roundId = entered.round.id;
    const roundPath = `p2p/tap-duel/rounds/${(await import('node:crypto')).createHash('sha256').update(PLAYER).digest('hex')}/${roundId}.json`;
    await engine.webhook.onConfirmed({
      type: 'reference.confirmed',
      reference: entered.payment!.reference,
      signature: 'payin-r1',
      slot: 100,
      meta: { engine: 'p2p/tap-duel', kind: 'payin', path: roundPath, token: entered.payment!.idempotencyKey, baseRevision: 0 },
    });

    // First payout send hits HTTP 429 -> installs a held backoff reference and does NOT report it as submitted!
    await engine.webhook.onPayoutRequested!({ type: 'matchmaking.payout_requested', obligationId: obId, revision: 1 });
    expect(submittedReports).toHaveLength(0);

    // Held backoff reference expires -> retry mints and sends the replacement reference, reporting it cleanly!
    const heldRef = refs[refs.length - 1]!;
    clock += 60_000;
    await engine.webhook.onExpired({
      type: 'reference.expired',
      reference: heldRef.reference,
      expiredAt: new Date(clock).toISOString(),
      meta: heldRef.meta as never,
    });
    expect(submittedReports).toHaveLength(1);
    const sentRef = refs[refs.length - 1]!.reference;
    expect(submittedReports[0]).toEqual({ id: obId, ref: sentRef, sig: `sig-${sentRef}` });
  });

  it('never blocks gameplay, matchmaking ticket creation, or 24h refunds when liquidBridge.admit fails (5xx retries and self-heals; 4xx degrades to same-game P2P)', async () => {
    const store = memoryStore();
    let clock = 1_750_000_000_000;
    let admitMode: '503' | '404' | 'ok' = '503';
    const admittedRounds: string[] = [];
    const completedRounds: Array<{ roundId: string; score: number }> = [];
    const sentRefunds: string[] = [];
    let refCounter = 0;

    const primitives: BankrollPrimitives = {
      async reference({ meta }) {
        refCounter += 1;
        return {
          reference: `RefAdmit${String(refCounter).padStart(36, '1')}`,
          expiresAt: new Date(clock + 600_000).toISOString(),
          meta,
        };
      },
      async timer({ dueAt }) {
        return { id: `timer-${refCounter}`, at: new Date(dueAt).toISOString() };
      },
      async charge(sig, expected) {
        return {
          signature: sig,
          slot: 777,
          payer: expected.payer,
          payee: expected.payee,
          mint: expected.mint,
          amountCents: expected.amountCents,
          memo: expected.memo ?? null,
        };
      },
      async prepare({ id, reference, memo }) {
        sentRefunds.push(memo ?? id);
        return { id, reference, transaction: 'dHg=', signature: 'refund-sig', lastValidBlockHeight: null, mode: 'hosted' };
      },
      async send() {
        return 'refund-sig';
      },
      async reconcile() {
        return { status: 'unresolved' };
      },
      async verify() {},
      matchmaking() {
        return {
          async createTicket(input) {
            return { id: input.id, state: 'waiting', admission: { input, createdAt: clock, payload: input.payload } };
          },
          async cancelTicket(id) {
            return { id, state: 'cancelled', admission: null, reason: 'expired', cancelledAt: clock };
          },
          async listTickets() {
            return { tickets: [], nextCursor: null };
          },
        };
      },
    };

    const bridge: LiquidBridge = {
      status: async () => ({ open: true, termsVersion: 'liquid-v1', offers: { default: { entryCents: 100, feeCents: 10, queueWindowMs: 86_400_000 } } }),
      prepare: async (_origin, input) => ({
        entryId: `1:${input.roundId}`,
        seed: 'seed-fallback',
        calibrationId: 'cal-01',
        termsVersion: 'liquid-v1',
        entryCents: 100,
        feeCents: 10,
      }),
      admit: async (_origin, input) => {
        if (admitMode === '503') {
          const err = new Error('unavailable') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        if (admitMode === '404') {
          const err = new Error('not_found') as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        admittedRounds.push(input.roundId);
        return { admitted: true };
      },
      complete: async (_origin, input) => {
        completedRounds.push({ roundId: input.roundId, score: input.score });
        return { completed: true };
      },
      getObligation: async () => {
        throw new Error('not_found');
      },
      reportSubmitted: async () => {},
      receipt: async () => ({ version: 2 }),
    };

    const engine = createP2PEngine({
      game: tapGame,
      store,
      origin: () => 'https://tap-duel.vercel.app',
      offers: { default: { entryCents: 100, creatorFeeBps: 1_000 } },
      treasury: {
        terms: () => ({ payee: TREASURY, creatorWallet: CREATOR, mint: HSUSD_MINT }),
        signer: () => ({ address: TREASURY, sendTransaction: async () => 'refund-sig' }) as never,
      },
      primitives,
      liquid: { bridge },
      now: () => clock,
    });

    const playerHash = (await import('node:crypto')).createHash('sha256').update(PLAYER).digest('hex');

    // Case 1: 503 during reference.confirmed -> round still reaches "ready", player plays & finishes, and once API recovers (admitMode = "ok"), resume self-heals admit + complete!
    const entered1 = await engine.handle({ wallet: PLAYER }, { type: 'play', commandId: 'cmd-fb-1', offerId: 'default' });
    if (entered1.kind !== 'round') throw new Error('expected round');
    await engine.webhook.onConfirmed({
      type: 'reference.confirmed',
      reference: entered1.payment!.reference,
      signature: 'sig-fb-1',
      slot: 777,
      meta: { engine: 'p2p/tap-duel', kind: 'payin', path: `p2p/tap-duel/rounds/${playerHash}/${entered1.round.id}.json`, token: entered1.payment!.idempotencyKey, baseRevision: 0 },
    });

    const afterPay1 = await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered1.round.id });
    if (afterPay1.kind !== 'round') throw new Error('expected round');
    expect(afterPay1.round.status).toBe('playing');

    const acted1 = await engine.handle({ wallet: PLAYER }, { type: 'act', roundId: entered1.round.id, commandId: 'act-fb-1', sequence: afterPay1.sequence, action: { tap: 9 } });
    if (acted1.kind !== 'round') throw new Error('expected round');
    expect(acted1.round.status).toBe('finished');
    expect(completedRounds).toHaveLength(0);

    // API recovers; resuming or viewing Liquid receipt self-heals both admit and complete!
    admitMode = 'ok';
    await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered1.round.id });
    expect(admittedRounds).toContain(entered1.round.id);
    expect(completedRounds).toEqual([{ roundId: entered1.round.id, score: 9 }]);

    // Case 2: 404 permanent rejection -> degrades liquid.enrolled to false, still starts cleanly, and refunds cleanly at 24h even if admit remains broken!
    admitMode = '404';
    const entered2 = await engine.handle({ wallet: PLAYER }, { type: 'play', commandId: 'cmd-fb-2', offerId: 'default' });
    if (entered2.kind !== 'round') throw new Error('expected round');
    await engine.webhook.onConfirmed({
      type: 'reference.confirmed',
      reference: entered2.payment!.reference,
      signature: 'sig-fb-2',
      slot: 778,
      meta: { engine: 'p2p/tap-duel', kind: 'payin', path: `p2p/tap-duel/rounds/${playerHash}/${entered2.round.id}.json`, token: entered2.payment!.idempotencyKey, baseRevision: 0 },
    });

    admitMode = '503';
    clock += 24 * 60 * 60 * 1000 + 1000;
    const expired2 = await engine.handle({ wallet: PLAYER }, { type: 'resume', roundId: entered2.round.id });
    if (expired2.kind !== 'round') throw new Error('expected round');
    expect(expired2.round.liquid?.enrolled).toBe(false);
    expect(expired2.round.status).toBe('cancelled');
    expect(sentRefunds).toContain(`p2p:refund:${entered2.round.id}`);
  });

  it('auto-calibrates a Starter game with scripts/liquid-calibrate.mjs into a valid 16-seed pool', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starter-cal-test-'));
    try {
      fs.cpSync(path.join(process.cwd(), 'engine'), path.join(tmp, 'engine'), { recursive: true });
      fs.cpSync(path.join(process.cwd(), 'scripts', 'liquid-calibrate.mjs'), path.join(tmp, 'scripts', 'liquid-calibrate.mjs'));
      fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(tmp, 'node_modules'));
      fs.mkdirSync(path.join(tmp, 'src', 'game'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'src', 'game', 'flick-hoops.ts'),
        `
import { defineGame } from '../../engine/p2p/game';
export const myGame = defineGame({
  id: 'flick-hoops',
  version: 1,
  durationMs: 5000,
  challenge: (seed: string) => ({ wind: (seed.charCodeAt(0) % 7) - 3 }),
  parseChallenge: (v: unknown) => v as { wind: number },
  parseAction: (v: unknown) => v as { x: number },
  start: () => ({ status: 'running', state: { shots: 0, score: 0 } }),
  step: (state, event, ctx) => {
    if (event.type === 'deadline') return { status: 'finished', state, result: { score: state.score } };
    const hit = Math.max(0, 10 - Math.round(Math.abs(event.action.x - ctx.challenge.wind)));
    const next = { shots: state.shots + 1, score: state.score + hit };
    return next.shots >= 5 ? { status: 'finished', state: next, result: { score: next.score } } : { status: 'running', state: next };
  },
  view: (state) => state,
  compare: (a, b) => (a.score === b.score ? 'tie' : a.score > b.score ? 'a' : 'b'),
  humanSim: {
    inputRegime: { spatial: 'ballistic_flick', timing: 'self_paced' },
    pointerToAction: (g) => ({ x: Math.round((g.endXPt - 196.5) / 10) }),
    scoreResult: (r) => r.score,
  },
});
`,
      );
      fs.writeFileSync(
        path.join(tmp, 'src', 'lib', 'duel.ts'),
        `
// createP2PEngine({
//   offers: { default: { entryCents: 100, creatorFeeBps: 1_000 }, five: { entryCents: 500, creatorFeeBps: 1_000 } },
// })
`,
      );
      const out = execFileSync(process.execPath, ['scripts/liquid-calibrate.mjs'], {
        cwd: tmp,
        encoding: 'utf8',
        env: { ...process.env, LIQUID_CALIBRATE_COMMIT: 'a'.repeat(40) },
      });
      const parsed = JSON.parse(out.trim());
      expect(parsed.eligible).toBe(true);
      expect(parsed.payload.gameId).toBe('flick-hoops');
      expect(parsed.payload.calibrations).toHaveLength(16);
      expect(parsed.payload.calibrations[0].scores).toHaveLength(256);
      expect(parsed.payload.offers.default).toEqual({
        entryCents: 100,
        feeCents: 10,
        creatorFeeBps: 1000,
        queueWindowMs: 86_400_000,
      });
      expect(parsed.payload.offers.five.entryCents).toBe(500);
      expect(parsed.payload.engineDigest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
