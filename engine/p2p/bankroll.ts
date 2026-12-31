import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  ComputeBudgetProgram,
  Connection,
  Transaction,
  TransactionMessage,
  type TransactionInstruction,
} from '@solana/web3.js';

import {
  createMatchmaking,
  MatchmakingError,
  type Json,
  type Matchmaking,
  type Ticket,
} from '@joinbankroll/sdk/matchmaking';
import { isMockPayoutSignature, mockEnabled, mockPayoutReference } from '@joinbankroll/sdk/mock';
import { loadAppSigningKey, signAppJwt } from './liquid';
import {
  buildAndSignPayout,
  buildPayout,
  checkCharge,
  confirmPayout,
  createManagedReference,
  createTimer,
  findPayoutByReference,
  PayError,
  rpcUrl,
  sendPayout,
  type ConfirmedCharge,
  type ExpectedCharge,
  type ManagedReference,
  type PaymentSigner,
  type PayRecipient,
  type Timer,
} from '@joinbankroll/sdk/server';

export interface PreparedPayout {
  id: string;
  reference: string;
  transaction: string;
  signature: string | null;
  lastValidBlockHeight: number | null;
  mode: 'signed' | 'hosted';
}

export type PayoutEvidence =
  { status: 'paid'; signature: string } | { status: 'retryable' } | { status: 'unresolved' };

/** A terminal reference observation did not prove the prepared payout happened. */
export class PayoutReceiptMismatch extends Error {
  constructor(message = 'Payout receipt does not match the prepared transaction') {
    super(message);
    this.name = 'PayoutReceiptMismatch';
  }
}

/** The wallet service refused a hosted payout for now. Nothing was sent. */
export class PayoutRefused extends Error {
  constructor(cause: unknown) {
    super('The wallet service refused the payout for now; nothing was sent', { cause });
    this.name = 'PayoutRefused';
  }
}

const TOO_MANY_REQUESTS = 429;

/**
 * Only a rate limit counts: it is answered before anything is signed. Every
 * other failure keeps its claim, because money may have moved.
 */
function rateLimited(error: unknown): boolean {
  if (!(error instanceof PayError) || error.code !== 'send_failed') return false;
  return (error.cause as { status?: unknown } | undefined)?.status === TOO_MANY_REQUESTS;
}

export interface BankrollPrimitives {
  reference(input: {
    origin: string;
    meta: Record<string, Json>;
    expiresInSeconds?: number;
  }): Promise<ManagedReference>;
  timer(input: { origin: string; meta: Record<string, Json>; dueAt: number }): Promise<Timer>;
  matchmaking(origin: string): Matchmaking<Json>;
  charge(signature: string, expected: ExpectedCharge): Promise<ConfirmedCharge>;
  prepare(input: {
    id: string;
    reference: string;
    payee: string;
    recipients: PayRecipient[];
    memo: string;
  }): Promise<PreparedPayout>;
  /**
   * The engine must durably claim a hosted attempt before its single send.
   * Throws PayoutRefused when the wallet service turned it away unsent.
   */
  send(attempt: PreparedPayout, payee: string): Promise<string>;
  /** Transient failures throw so the originating webhook remains retryable. */
  reconcile(attempt: PreparedPayout): Promise<PayoutEvidence>;
  /** Unknown hosted signatures also require matching all prepared payout instructions. */
  verify(attempt: PreparedPayout, signature: string): Promise<void>;
}

function payoutInstructions(instructions: TransactionInstruction[]) {
  return instructions
    .filter((instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId))
    .map((instruction) => ({
      program: instruction.programId.toBase58(),
      data: instruction.data.toString('base64'),
      keys: instruction.keys.map((key) => ({
        address: key.pubkey.toBase58(),
        signer: key.isSigner,
        writable: key.isWritable,
      })),
    }));
}

async function hostedReceiptMatches(attempt: PreparedPayout, signature: string): Promise<boolean> {
  const prepared = Transaction.from(Buffer.from(attempt.transaction, 'base64'));
  let receipt;
  try {
    receipt = await new Connection(rpcUrl(), 'confirmed').getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
  } catch (cause) {
    throw new PayError('rpc_error', 'Failed to inspect hosted payout receipt', { cause });
  }
  if (!receipt || !receipt.meta)
    throw new PayError('rpc_error', 'Confirmed hosted payout receipt is not available yet');
  if (receipt.meta.err !== null || receipt.transaction.signatures[0] !== signature) return false;
  const landed = TransactionMessage.decompile(
    receipt.transaction.message,
    receipt.meta.loadedAddresses
      ? { accountKeysFromLookups: receipt.meta.loadedAddresses }
      : undefined,
  );
  // Hosting may refresh the blockhash, sponsor the network fee, or tune compute
  // limits. All payout instructions, account roles, amounts and mints must stay
  // identical. Other provider rewrites conservatively require operator review.
  return isDeepStrictEqual(
    payoutInstructions(prepared.instructions),
    payoutInstructions(landed.instructions),
  );
}

function signedIdentity(attempt: PreparedPayout) {
  if (
    !attempt.signature ||
    attempt.lastValidBlockHeight === null ||
    !Number.isSafeInteger(attempt.lastValidBlockHeight) ||
    attempt.lastValidBlockHeight < 0
  )
    throw new Error('A signed payout requires its signature and last valid block height');
  return { signature: attempt.signature, lastValidBlockHeight: attempt.lastValidBlockHeight };
}

const MATCHMAKING_SERVER_CODES = new Set([
  'unauthenticated',
  'app_not_verified',
  'invalid_argument',
  'ticket_conflict',
  'queue_conflict',
  'unavailable',
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isFiniteNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function snapshotJson(value: unknown, ancestors = new Set<object>()): Json {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    isFiniteNum(value)
  ) {
    return value;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new MatchmakingError(
      'invalid_argument',
      'Matchmaking input must contain only plain, finite JSON values',
    );
  }
  const array = Array.isArray(value);
  if (
    !array &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    throw new MatchmakingError(
      'invalid_argument',
      'Matchmaking input must contain only plain, finite JSON values',
    );
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (array && keys.length !== (value as unknown[]).length + 1) {
    throw new MatchmakingError(
      'invalid_argument',
      'Matchmaking input must contain only plain, finite JSON values',
    );
  }
  ancestors.add(value);
  try {
    const entries: Array<[string, Json]> = [];
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string') {
        throw new MatchmakingError(
          'invalid_argument',
          'Matchmaking input must contain only plain, finite JSON values',
        );
      }
      const descriptor = descriptors[key]!;
      if (!descriptor.enumerable || !('value' in descriptor)) {
        throw new MatchmakingError(
          'invalid_argument',
          'Matchmaking input must contain only plain, finite JSON values',
        );
      }
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= (value as unknown[]).length)) {
        throw new MatchmakingError(
          'invalid_argument',
          'Matchmaking input must contain only plain, finite JSON values',
        );
      }
      entries.push([key, snapshotJson(descriptor.value, ancestors)]);
    }
    return array ? entries.map(([, item]) => item) : Object.fromEntries(entries);
  } finally {
    ancestors.delete(value);
  }
}

function parseMatchmakingEndpoint(value: string, issuer: boolean): string {
  try {
    const url = new URL(value);
    const host = url.hostname;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('bad url');
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && !issuer)) {
      throw new Error('bad protocol');
    }
    if (
      issuer &&
      (url.origin !== value ||
        !host.includes('.') ||
        host.startsWith('[') ||
        /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
        ['.localhost', '.local', '.internal', '.home.arpa'].some((suffix) => host.endsWith(suffix)))
    ) {
      throw new Error('bad issuer');
    }
    return url.origin;
  } catch {
    throw new MatchmakingError(
      'invalid_argument',
      issuer
        ? 'origin must be a canonical public HTTPS origin'
        : 'apiUrl must be an HTTPS origin or loopback HTTP origin',
    );
  }
}

function validAdmission(value: unknown): value is { input: { id: string } } {
  if (!isPlainRecord(value) || !isPlainRecord(value.input) || !isPlainRecord(value.input.queue)) {
    return false;
  }
  return (
    typeof value.input.id === 'string' &&
    typeof value.input.player === 'string' &&
    typeof value.input.queue.key === 'string' &&
    value.input.queue.size === 2 &&
    'payload' in value.input &&
    'payload' in value &&
    isFiniteNum(value.createdAt)
  );
}

/**
 * Runtime validator matching `@joinbankroll/sdk/matchmaking` plus `state: 'liquid'`
 * so games pinned to SDK 0.39.2 cleanly adopt tickets retired into Liquid Matchmaking.
 */
function validMatchmakingTicket(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.id !== 'string') return false;
  if (value.state === 'cancelled') {
    return (
      (value.admission === null ||
        (validAdmission(value.admission) && value.admission.input.id === value.id)) &&
      (value.reason === 'requested' || value.reason === 'expired') &&
      isFiniteNum(value.cancelledAt)
    );
  }
  if (!validAdmission(value.admission) || value.admission.input.id !== value.id) return false;
  if (value.state === 'waiting' || value.state === 'liquid') return true;
  if (value.state !== 'matched' || !isPlainRecord(value.match)) return false;
  return (
    typeof value.match.id === 'string' &&
    typeof value.match.queue === 'string' &&
    isFiniteNum(value.match.matchedAt) &&
    'payload' in value.match &&
    Array.isArray(value.match.tickets) &&
    value.match.tickets.length === 2 &&
    value.match.tickets.every(validAdmission)
  );
}

function createLiquidAwareMatchmaking(options: {
  origin: string;
  apiUrl?: string;
  key?: string;
  fetch?: typeof fetch;
}): Matchmaking<Json> {
  if (mockEnabled()) return createMatchmaking<Json>({ origin: options.origin });
  const origin = parseMatchmakingEndpoint(options.origin, true);
  const apiUrl = parseMatchmakingEndpoint(
    options.apiUrl ?? process.env.BANKROLL_API_URL ?? 'https://api.joinbankroll.com',
    false,
  );
  const fetcher = options.fetch ?? fetch;

  async function request<T>(
    operation: 'createTicket' | 'listTickets' | 'cancelTicket',
    input: unknown,
  ): Promise<T> {
    const sent = snapshotJson(input);
    const body = JSON.stringify({ operation, input: sent });
    let token: string;
    try {
      const key = loadAppSigningKey(options.key);
      if (!key) throw new Error('missing key');
      token = signAppJwt(origin, key);
    } catch {
      throw new MatchmakingError('unauthenticated', 'A valid app credential is required');
    }
    const signal = AbortSignal.timeout(30_000);
    let response: Response;
    try {
      response = await fetcher(`${apiUrl}/api/matchmaking`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch {
      throw new MatchmakingError(
        'unavailable',
        'Matchmaking outcome is unknown; retry the same input or list tickets',
      );
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new MatchmakingError(
        signal.aborted ? 'unavailable' : 'invalid_response',
        'Matchmaking reply could not be read; outcome is unknown',
        response.status,
      );
    }
    if (!response.ok) {
      const code = isPlainRecord(result) ? result.error : undefined;
      if (typeof code === 'string' && MATCHMAKING_SERVER_CODES.has(code)) {
        throw new MatchmakingError(
          code as ConstructorParameters<typeof MatchmakingError>[0],
          `Bankroll refused matchmaking: ${code}`,
          response.status,
        );
      }
      throw new MatchmakingError(
        'invalid_response',
        'Unrecognized matchmaking refusal; outcome is unknown',
        response.status,
      );
    }
    try {
      snapshotJson(result);
    } catch {
      throw new MatchmakingError(
        'invalid_response',
        'Invalid JSON in matchmaking reply; outcome is unknown',
        response.status,
      );
    }
    const valid =
      operation === 'listTickets'
        ? isPlainRecord(result) &&
          Array.isArray(result.tickets) &&
          result.tickets.every(validMatchmakingTicket) &&
          (result.nextCursor === null || typeof result.nextCursor === 'string')
        : validMatchmakingTicket(result) &&
          isPlainRecord(sent) &&
          isPlainRecord(result) &&
          result.id === sent.id &&
          (operation !== 'cancelTicket' || result.state !== 'waiting');
    if (!valid) {
      throw new MatchmakingError(
        'invalid_response',
        'Malformed matchmaking reply; outcome is unknown',
        response.status,
      );
    }
    return result as T;
  }

  return {
    createTicket: (input) => request<Ticket<Json>>('createTicket', input),
    listTickets: (query = {}) => request('listTickets', query),
    cancelTicket: (id) =>
      request<Awaited<ReturnType<Matchmaking<Json>['cancelTicket']>>>('cancelTicket', { id }),
  };
}

/** SDK primitives plus complete hosted receipt inspection; persistence stays in the engine. */
export function createBankrollPrimitives(options: {
  payoutSigner: (attemptId: string) => PaymentSigner;
  now?: () => number;
  apiUrl?: string;
  appKey?: string;
  fetch?: typeof fetch;
}): BankrollPrimitives {
  const now = options.now ?? (() => Date.now());
  const signerFor = (id: string, payee: string) => {
    const signer = options.payoutSigner(id);
    if (signer.address !== payee)
      throw new Error('Payout signer does not match the recorded treasury');
    return signer;
  };

  return {
    reference({ origin, meta, expiresInSeconds }) {
      return createManagedReference(
        { meta, ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }) },
        { origin },
      );
    },

    timer({ origin, meta, dueAt }) {
      const firesInMinutes = Math.max(1, Math.ceil((dueAt - now()) / 60_000));
      if (!Number.isFinite(dueAt) || !Number.isFinite(firesInMinutes) || firesInMinutes > 43_200)
        throw new Error('Timer deadline must be finite and within the SDK scheduling window');
      return createTimer({ meta, firesInMinutes }, { origin });
    },

    matchmaking(origin) {
      return createLiquidAwareMatchmaking({
        origin,
        apiUrl: options.apiUrl,
        key: options.appKey,
        fetch: options.fetch,
      });
    },

    charge(signature, expected) {
      return checkCharge(signature, expected);
    },

    async prepare({ id, reference, payee, recipients, memo }) {
      const signer = signerFor(id, payee);
      const input = { reference, recipients, memo };
      if (signer.signTransaction) {
        const built = await buildAndSignPayout(input, { signer });
        return {
          id,
          reference,
          transaction: built.transaction,
          signature: built.signature,
          lastValidBlockHeight: built.lastValidBlockHeight,
          mode: 'signed',
        };
      }
      const built = await buildPayout(input, { signer });
      // The provider can rebuild the transaction. This unsigned build's height
      // is not evidence that the eventual hosted transaction has expired.
      return {
        id,
        reference,
        transaction: built.transaction,
        signature: null,
        lastValidBlockHeight: null,
        mode: 'hosted',
      };
    },

    async send(attempt, payee) {
      const signer = signerFor(attempt.id, payee);
      if ((attempt.mode === 'signed') !== Boolean(signer.signTransaction))
        throw new Error('Payout signer capabilities changed after the attempt was prepared');
      if (attempt.mode === 'signed') signedIdentity(attempt);
      else if (attempt.signature !== null)
        throw new Error('A submitted hosted payout must be reconciled, not resent');
      let sent: { signature: string };
      try {
        sent = await sendPayout(attempt.transaction, { signer });
      } catch (error) {
        if (attempt.mode === 'hosted' && rateLimited(error)) throw new PayoutRefused(error);
        throw error;
      }
      if (attempt.mode === 'signed' && sent.signature !== attempt.signature)
        throw new Error('Payout signer returned a different transaction signature');
      return sent.signature;
    },

    async reconcile(attempt) {
      const identity = attempt.mode === 'signed' ? signedIdentity(attempt) : null;
      try {
        let signature = attempt.signature;
        if (signature === null) {
          const found = await findPayoutByReference(attempt.reference);
          if (!found || found.failed) return { status: 'unresolved' };
          signature = found.signature;
        }
        await confirmPayout(
          signature,
          identity ? { lastValidBlockHeight: identity.lastValidBlockHeight } : undefined,
        );
        if (attempt.signature === null && !(await hostedReceiptMatches(attempt, signature)))
          return { status: 'unresolved' };
        return { status: 'paid', signature };
      } catch (error) {
        if (
          error instanceof PayError &&
          (error.code === 'failed_on_chain' || error.code === 'expired')
        )
          return { status: attempt.mode === 'signed' ? 'retryable' : 'unresolved' };
        // A failed query or confirmation timeout is not a permanent ambiguity:
        // keep the webhook delivery alive rather than acknowledging a stuck debt.
        throw error;
      }
    },

    async verify(attempt, signature) {
      const identity = attempt.mode === 'signed' ? signedIdentity(attempt) : null;
      let inspectHosted = false;
      if (attempt.signature !== null) {
        if (signature !== attempt.signature)
          throw new PayoutReceiptMismatch(
            'Payout receipt does not match the recorded transaction signature',
          );
      } else if (
        mockEnabled() &&
        isMockPayoutSignature(signature) &&
        mockPayoutReference(attempt.transaction) === attempt.reference
      ) {
        // SDK 0.29's mock receipt hashes these bytes. Verification must never
        // invoke the SDK send wrapper, which also delivers a mock webhook.
        const expected = `mock-payout-${createHash('sha256').update(attempt.transaction).digest('hex').slice(0, 32)}`;
        if (signature !== expected)
          throw new PayoutReceiptMismatch('Mock payout receipt does not match this attempt');
      } else {
        const found = await findPayoutByReference(attempt.reference);
        if (!found)
          throw new PayError(
            'rpc_error',
            'Confirmed payout reference history is not available yet',
          );
        if (found.failed || found.signature !== signature)
          throw new PayoutReceiptMismatch(
            'Payout receipt does not match a successful transaction at its reference',
          );
        inspectHosted = true;
      }
      await confirmPayout(
        signature,
        identity ? { lastValidBlockHeight: identity.lastValidBlockHeight } : undefined,
      );
      if (inspectHosted && !(await hostedReceiptMatches(attempt, signature)))
        throw new PayoutReceiptMismatch();
    },
  };
}
