'use client';

import { bankroll } from '@joinbankroll/sdk';
import { useEffect, useRef, useState } from 'react';

import type { P2PClient } from './client';
import type { LiquidOfferStatus } from './liquid';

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

export function isLiquidRound(round: { liquid?: { enrolled?: boolean } | null } | null | undefined): boolean {
  return round?.liquid?.enrolled === true;
}

/**
 * Drop-in opt-in toggle and terms sheet for any Starter P2P offer.
 * Queries the game's server for active Liquid offers so nothing is hardcoded.
 */
export function useLiquidMatchmaking<V, R>(client: P2PClient<V, R>, offerId = 'default') {
  const [offer, setOffer] = useState<LiquidOfferStatus | null>(null);
  const [selected, setSelected] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let cancelled = false;
    void client
      .liquidStatus()
      .then((status) => {
        if (!cancelled && status.open && status.offers[offerId]) {
          setOffer(status.offers[offerId]!);
        }
      })
      .catch(() => {
        /* Same-game play stays available. */
      });
    return () => {
      cancelled = true;
    };
  }, [client, offerId]);

  const ready = offer !== null;
  const active = ready && selected;
  const maxPrize = offer ? (offer.entryCents - offer.feeCents) * 2 : 0;
  const hours = offer ? Math.max(1, Math.round(offer.queueWindowMs / 3_600_000)) : 24;

  const buttonStyle = {
    minHeight: 44,
    borderRadius: 24,
    fontWeight: 700,
    fontSize: 15,
    width: '100%',
  } as const;

  const control = ready ? (
    <>
      <button
        type="button"
        aria-label="Liquid Matchmaking"
        aria-pressed={active}
        aria-haspopup="dialog"
        onClick={() => dialogRef.current?.showModal()}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 10,
          minHeight: 44,
          padding: '6px 14px',
          borderRadius: 24,
          background: '#0b1115',
          color: active ? '#46ec99' : '#f5fff9',
          border: active ? '1px solid #46ec99' : '1px solid #354139',
          fontSize: 13,
          fontWeight: 700,
        }}
      >
        <span style={{ letterSpacing: '0.08em', fontWeight: 900 }}>LIQUID</span>
        <span>{active ? 'On for this entry' : 'Try Liquid'}</span>
      </button>
      <dialog
        ref={dialogRef}
        aria-label="Liquid Matchmaking terms"
        style={{
          width: 'min(92vw, 360px)',
          margin: 'auto',
          border: '1px solid #354139',
          padding: 22,
          color: '#f5fff9',
          background: '#09110f',
          fontSize: 15,
          lineHeight: 1.4,
          borderRadius: 24,
          textAlign: 'left',
        }}
      >
        <div style={{ fontSize: 18, fontWeight: 900, letterSpacing: '0.06em' }}>
          LIQUID <span style={{ color: '#46ec99' }}>MATCHMAKING</span>
        </div>
        <p style={{ color: '#46ec99', fontWeight: 700, marginTop: 10 }}>
          {money(offer.entryCents)} entry · Up to {money(maxPrize)}
        </p>
        <p style={{ marginTop: 12 }}>
          Same-game matches work as usual. Your score can also compete against players in other games.
        </p>
        <p style={{ marginTop: 12 }}>
          Your entry can split into separate matchups. The higher percentile on each player’s challenge wins.
        </p>
        <p style={{ marginTop: 12 }}>
          Includes a {money(offer.feeCents)} fee. Tied portions and amounts unmatched after {hours} hours refund automatically with their share of the fee.
        </p>
        <button
          type="button"
          style={{ ...buttonStyle, background: '#46ec99', color: '#071811', marginTop: 18 }}
          onClick={() => {
            setSelected(true);
            dialogRef.current?.close();
          }}
        >
          Use Liquid for this entry
        </button>
        <button
          type="button"
          style={{ ...buttonStyle, background: 'transparent', color: '#edf5f2', marginTop: 6 }}
          onClick={() => {
            setSelected(false);
            dialogRef.current?.close();
          }}
        >
          Same game only
        </button>
      </dialog>
    </>
  ) : null;

  return {
    ready,
    active,
    control,
    takeChoice(): { liquid?: boolean } {
      setSelected(false);
      return active ? { liquid: true } : {};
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
 * Opens the native Bankroll Liquid result sheet (`bankroll.showResult`), with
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
          background: '#46ec99',
          color: '#071811',
          borderRadius: 26,
          minHeight: 46,
          padding: '10px 22px',
          fontSize: 15,
          fontWeight: 800,
        }}
      >
        {opening ? 'Opening…' : 'View Liquid result'}
      </button>
      {error && (
        <p role="status" style={{ fontSize: 13, marginTop: 6 }}>
          Result not ready yet. Try again in a moment.
        </p>
      )}
      <dialog
        ref={modalRef}
        aria-label="Liquid Matchmaking result"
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
              <strong style={{ color: '#46ec99', letterSpacing: '0.06em' }}>LIQUID RESULT</strong>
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
