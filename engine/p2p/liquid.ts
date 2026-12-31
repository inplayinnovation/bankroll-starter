import { createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from 'node:crypto';

import { mockEnabled } from '@joinbankroll/sdk/mock';

const DEFAULT_API_URL = 'https://api.joinbankroll.com';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map(BASE58_ALPHABET.split('').map((ch, idx) => [ch, idx]));

function decodeBase58(input: string): Buffer {
  let num = 0n;
  for (const ch of input) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) throw new Error('Invalid base58 character');
    num = num * 58n + BigInt(val);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  for (let i = 0; i < input.length && input[i] === '1'; i++) bytes.push(0);
  return Buffer.from(bytes.reverse());
}

let cachedKey: { raw: string; key: KeyObject } | null = null;

export function loadAppSigningKey(explicit?: string): KeyObject | null {
  const raw = explicit ?? process.env.BANKROLL_APP_KEY ?? process.env.BANKROLL_PUSH_KEY;
  if (!raw) return null;
  if (cachedKey?.raw === raw) return cachedKey.key;
  const decoded = decodeBase58(raw);
  if (decoded.length !== 64) throw new Error('Invalid BANKROLL_APP_KEY length');
  const key = createPrivateKey({
    format: 'der',
    type: 'pkcs8',
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      decoded.subarray(0, 32),
    ]),
  });
  const pub = createPublicKey(key).export({ format: 'jwk' });
  if (!Buffer.from(pub.x!, 'base64url').equals(decoded.subarray(32))) {
    throw new Error('BANKROLL_APP_KEY public key mismatch');
  }
  cachedKey = { raw, key };
  return key;
}

export function signAppJwt(origin: string, key: KeyObject): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'bankroll-app-auth+jwt' })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({ iss: origin, aud: 'bankroll-api', iat: now, exp: now + 60 }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const sig = cryptoSign(null, Buffer.from(signingInput), key).toString('base64url');
  return `${signingInput}.${sig}`;
}

export interface LiquidOfferStatus {
  entryCents: number;
  feeCents: number;
  queueWindowMs: number;
}

export interface LiquidStatus {
  open: boolean;
  termsVersion: string;
  offers: Record<string, LiquidOfferStatus>;
}

export interface LiquidPrepareResult {
  entryId: string;
  seed: string;
  calibrationId: string;
  termsVersion: string;
  entryCents: number;
  feeCents: number;
}

export interface LiquidObligationInstruction {
  id: string;
  fromRoundId: string;
  kind: 'prize' | 'tie' | 'refund';
  treasury: string;
  mint: string;
  toWallet: string;
  playerCents: number;
  creatorWallet: string;
  creatorCents: number;
  memo: string;
  state: string;
}

export interface LiquidBridge {
  status(origin: string): Promise<LiquidStatus>;
  prepare(
    origin: string,
    input: { roundId: string; offerId: string; player: string; reference: string; expiresAt: number },
  ): Promise<LiquidPrepareResult>;
  admit(
    origin: string,
    input: { roundId: string; reference: string; signature: string; slot?: number; expiresAt: number },
  ): Promise<{ admitted: boolean }>;
  complete(
    origin: string,
    input: { roundId: string; score: number; actions?: unknown; startedAt: number; finishedAt: number },
  ): Promise<{ completed: boolean }>;
  getObligation(origin: string, obligationId: string): Promise<LiquidObligationInstruction>;
  reportSubmitted(
    origin: string,
    obligationId: string,
    input: { reference: string; signature?: string },
  ): Promise<void>;
  receipt(origin: string, input: { roundId: string; player: string }): Promise<unknown | null>;
}

export function createLiquidBridge(options: { apiUrl?: string; fetch?: typeof fetch } = {}): LiquidBridge {
  const baseUrl = (options.apiUrl ?? process.env.BANKROLL_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const fetcher = options.fetch ?? fetch;

  async function call<T>(origin: string, path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const key = loadAppSigningKey();
    if (!key) throw new Error('BANKROLL_APP_KEY is required for Liquid Matchmaking');
    const token = signAppJwt(origin, key);
    const response = await fetcher(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      let code = 'liquid_unavailable';
      try {
        const err = (await response.json()) as { error?: string };
        if (err?.error) code = err.error;
      } catch {
        /* ignore */
      }
      const error = new Error(code) as Error & { status?: number; code?: string };
      error.status = response.status;
      error.code = code;
      throw error;
    }
    return (await response.json()) as T;
  }

  let cachedStatus: { origin: string; at: number; value: LiquidStatus } | null = null;

  return {
    async status(origin) {
      if (mockEnabled() || !loadAppSigningKey()) {
        return { open: false, termsVersion: 'liquid-v1', offers: {} };
      }
      const now = Date.now();
      if (cachedStatus && cachedStatus.origin === origin && now - cachedStatus.at < 30_000) {
        return cachedStatus.value;
      }
      try {
        const value = await call<LiquidStatus>(origin, '/api/v1/liquid/status', 'GET');
        cachedStatus = { origin, at: now, value };
        return value;
      } catch {
        return { open: false, termsVersion: 'liquid-v1', offers: {} };
      }
    },
    prepare: (origin, input) => call<LiquidPrepareResult>(origin, '/api/v1/liquid/prepare', 'POST', input),
    admit: (origin, input) => call<{ admitted: boolean }>(origin, '/api/v1/liquid/admit', 'POST', input),
    complete: (origin, input) => call<{ completed: boolean }>(origin, '/api/v1/liquid/complete', 'POST', input),
    getObligation: (origin, id) =>
      call<LiquidObligationInstruction>(origin, `/api/v1/liquid/obligation/${encodeURIComponent(id)}`, 'GET'),
    async reportSubmitted(origin, id, input) {
      await call(origin, `/api/v1/liquid/obligation/${encodeURIComponent(id)}/submitted`, 'POST', input);
    },
    async receipt(origin, input) {
      try {
        return await call<unknown>(origin, '/api/v1/liquid/receipt', 'POST', input);
      } catch (error) {
        if ((error as { status?: number })?.status === 404) return null;
        throw error;
      }
    },
  };
}
