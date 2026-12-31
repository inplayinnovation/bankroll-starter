'use client';

import { bankroll } from '@joinbankroll/sdk';
import { useRef, useState } from 'react';

import type { P2PClient } from './client';

const money = (cents: number) =>
  (cents < 0 ? '−' : '') + '$' + (Math.abs(cents) / 100).toFixed(2);

function hostShowResult(roundId: string): Promise<boolean> {
  const sdk = bankroll as unknown as { showResult?: (id: string) => Promise<boolean> };
  if (typeof sdk.showResult === 'function') return sdk.showResult(roundId);
  const win = window as unknown as {
    bankroll?: { showResult?: (input: { roundId: string }) => Promise<boolean> };
  };
  if (typeof win.bankroll?.showResult === 'function') {
    return win.bankroll.showResult({ roundId });
  }
  return Promise.resolve(false);
}

export function isLiquidRound(
  round:
    | {
        status?: string;
        opponent?: string;
        liquid?: { enrolled?: boolean; retired?: boolean } | null;
      }
    | null
    | undefined,
): boolean {
  if (round?.liquid?.enrolled !== true) return false;
  if (
    !round.liquid.retired &&
    (round.opponent === 'matched' || round.status === 'settled' || round.status === 'cancelled')
  ) {
    return false;
  }
  return true;
}

/**
 * Liquid Matchmaking is on by default and invisible on the Play screen.
 * Kept for caller compatibility; renders no toggle or modal.
 */
export function useLiquidMatchmaking<V, R>(client?: P2PClient<V, R>, offerId = 'default') {
  void client;
  void offerId;
  return {
    ready: true,
    active: true,
    control: null as null,
    takeChoice(): { liquid?: boolean } {
      return {};
    },
  };
}

interface InlineReceipt {
  receipt?: {
    game: string;
    entryCents: number;
    openCents: number;
    paidCents: number;
    refundedCents: number;
    outstandingCents: number;
    netCents: number | null;
    matches: Array<{
      contributionCents: number;
      feeCents: number;
      outcome: string;
      receivedCents: number;
      percentile?: number;
      opponentPercentile?: number;
      points?: number;
      opponentPoints?: number;
    }>;
  };
}

/**
 * Opens the native Bankroll result sheet (`bankroll.showResult`), with
 * an automatic inline fallback for older app versions.
 */
export function LiquidResultButton<V, R>({
  client,
  roundId,
}: {
  client: P2PClient<V, R>;
  roundId: string;
}) {
  const [opening, setOpening] = useState(false);
  const [fallback, setFallback] = useState<InlineReceipt['receipt'] | null>(null);
  const [error, setError] = useState(false);
  const modalRef = useRef<HTMLDialogElement>(null);

  async function open() {
    setOpening(true);
    setError(false);
    try {
      const shown = await hostShowResult(roundId);
      if (shown === true) return;
      const envelope = (await client.liquidResult(roundId)) as InlineReceipt | null;
      if (envelope?.receipt) {
        setFallback(envelope.receipt);
        modalRef.current?.showModal();
      } else {
        setError(true);
      }
    } catch {
      setError(true);
    } finally {
      setOpening(false);
    }
  }

  return (
    <div style={{ textAlign: 'center' }}>
      <button
        type="button"
        disabled={opening}
        onClick={() => void open()}
        style={{
          background: 'rgba(255, 255, 255, 0.1)',
          color: '#f5fff9',
          border: '1px solid rgba(255, 255, 255, 0.18)',
          borderRadius: 24,
          minHeight: 44,
          padding: '10px 20px',
          fontSize: 15,
          fontWeight: 700,
        }}
      >
        {opening ? 'Opening…' : 'View match result'}
      </button>
      {error && (
        <p role="status" style={{ fontSize: 13, marginTop: 6 }}>
          Result not ready yet. Try again in a moment.
        </p>
      )}
      <dialog
        ref={modalRef}
        aria-label="Match result"
        style={{
          width: 'min(94vw, 380px)',
          margin: 'auto',
          border: '1px solid #354139',
          padding: 20,
          color: '#f5fff9',
          background: '#09110f',
          borderRadius: 24,
          textAlign: 'left',
        }}
      >
        {fallback && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ color: '#46ec99', letterSpacing: '0.06em' }}>MATCH RESULT</strong>
              <button
                type="button"
                onClick={() => modalRef.current?.close()}
                style={{ color: '#46ec99', fontWeight: 700, minHeight: 36, padding: '0 8px' }}
              >
                Done
              </button>
            </div>
            <p style={{ fontSize: 20, fontWeight: 800, marginTop: 8 }}>{fallback.game}</p>
            <p style={{ marginTop: 4, color: '#a8b7b1', fontSize: 14 }}>
              Entry {money(fallback.entryCents)} · Paid {money(fallback.paidCents)} · Refunded{' '}
              {money(fallback.refundedCents)}
              {fallback.openCents > 0 ? ` · ${money(fallback.openCents)} open` : ''}
            </p>
            {fallback.matches.map((m, idx) => (
              <div
                key={idx}
                style={{
                  marginTop: 10,
                  padding: 12,
                  borderRadius: 14,
                  background: '#121b18',
                  fontSize: 13,
                }}
              >
                <strong>
                  Match {idx + 1} · {money(m.contributionCents + m.feeCents)} · {m.outcome}
                </strong>
                {m.percentile !== undefined && m.opponentPercentile !== undefined && (
                  <p style={{ marginTop: 4, color: '#d0ddd8' }}>
                    You: {m.percentile.toFixed(1)}% vs Opponent: {m.opponentPercentile.toFixed(1)}%
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </dialog>
    </div>
  );
}
