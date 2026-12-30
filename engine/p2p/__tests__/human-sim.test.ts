import { expect, it } from 'vitest';

import { shootingGame } from '../examples/shooting';
import { defineGame } from '../game';

it('keeps the optional Seed Lab adapter separate from native rules and replay validation', () => {
  const game = defineGame({
    ...shootingGame,
    humanSim: {
      inputRegime: { spatial: 'ballistic_flick', timing: 'self_paced' },
      pointerToAction: ({ releasedAtMs }) => ({
        type: 'replay',
        shots: [{ atMs: releasedAtMs, speedMps: 8, angleDeg: 45 }],
      }),
      scoreResult: (result) => result.score,
    },
  });
  const ctx = {
    challenge: game.challenge('example'),
    startedAt: 0,
    now: 2000,
    endsAt: 15000,
    closesAt: 18000,
  };
  const start = game.start(ctx);
  const action = game.humanSim!.pointerToAction(
    {
      startXPt: 10,
      startYPt: 20,
      endXPt: 20,
      endYPt: 10,
      pressedAtMs: 10,
      releasedAtMs: 100,
      viewport: { widthPt: 390, heightPt: 844, touchSampleHz: 120 },
    },
    start.state,
    ctx,
  );
  const end = game.step(start.state, { type: 'action', action: game.parseAction(action) }, ctx);
  expect(end.status).toBe('finished');
  if (end.status === 'finished')
    expect(game.humanSim!.scoreResult(end.result)).toBe(end.result.score);
  expect(shootingGame.humanSim).toBeUndefined();
});
