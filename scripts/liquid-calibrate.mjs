#!/usr/bin/env node
// Post-build Seed Lab calibration for Bankroll Starter P2P games.
// Runs headlessly with zero network access: inspects the built game's
// GameDefinition (defineGame + humanSim) and offers, validates determinism,
// compare() parity, fee caps, and produces a 16-seed calibrated curve pool.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const APP_DIR = process.cwd();
const SEED_COUNT = 16;
const TRIALS_PER_SEED = 256;
const MAX_CREATOR_FEE_BPS = 2_000;
const MAX_TIE_SHARE = 0.9;
const DEFAULT_START_MS = 1_700_000_000_000;
const DEFAULT_POLICY = {
  entryCents: 100,
  creatorFeeBps: 1_000,
  startWindowMs: 5 * 60_000,
  queueWindowMs: 24 * 60 * 60_000,
};
const VIEWPORT = { widthPt: 393, heightPt: 852, touchSampleHz: 120 };

function fail(reason) {
  process.stdout.write(JSON.stringify({ eligible: false, reason }) + '\n');
  process.exit(0);
}

function mulberry32(seedInt) {
  let a = seedInt >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function computeEngineDigest() {
  const dir = path.join(APP_DIR, 'engine', 'p2p');
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((name) => (name.endsWith('.ts') || name.endsWith('.tsx')) && !name.endsWith('.test.ts'))
    .sort();
  const hash = createHash('sha256');
  for (const name of files) {
    hash.update(name);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(dir, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

function findGameFiles() {
  const srcDir = path.join(APP_DIR, 'src');
  const all = walkTsFiles(srcDir);
  const gameFiles = [];
  const duelFiles = [];
  for (const file of all) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('defineGame(') || text.includes('humanSim')) gameFiles.push(file);
    if (text.includes('createP2PEngine(')) duelFiles.push(file);
  }
  return { gameFiles, duelFiles };
}

function extractBalancedObject(text, startBraceIdx) {
  let depth = 0;
  for (let i = startBraceIdx; i < text.length; i++) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(startBraceIdx + 1, i);
    }
  }
  return null;
}

function extractOffersFromDuelSource(duelFiles) {
  for (const file of duelFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const header = /offers\s*:\s*\{/.exec(text);
    if (!header) continue;
    const block = extractBalancedObject(text, header.index + header[0].length - 1);
    if (!block) continue;
    const parsed = {};
    const entryRe = /(['"]?[\w-]+['"]?)\s*:\s*\{([^}]*)\}/g;
    let match;
    while ((match = entryRe.exec(block)) !== null) {
      const id = match[1].replace(/^['"]|['"]$/g, '');
      const body = match[2];
      const num = (key, fallback) => {
        const m = body.match(new RegExp(`${key}\\s*:\\s*([\\d_]+)`));
        return m ? Number(m[1].replaceAll('_', '')) : fallback;
      };
      const entryCents = num('entryCents', DEFAULT_POLICY.entryCents);
      const creatorFeeBps = num('creatorFeeBps', DEFAULT_POLICY.creatorFeeBps);
      const queueWindowMs = num('queueWindowMs', DEFAULT_POLICY.queueWindowMs);
      const feeCents = Math.round((entryCents * creatorFeeBps) / 10_000);
      if (
        Number.isSafeInteger(entryCents) &&
        entryCents > 0 &&
        Number.isSafeInteger(creatorFeeBps) &&
        creatorFeeBps >= 0 &&
        creatorFeeBps <= MAX_CREATOR_FEE_BPS &&
        feeCents < entryCents
      ) {
        parsed[id] = { entryCents, feeCents, creatorFeeBps, queueWindowMs };
      }
    }
    if (Object.keys(parsed).length > 0) return parsed;
  }
  const feeCents = Math.round((DEFAULT_POLICY.entryCents * DEFAULT_POLICY.creatorFeeBps) / 10_000);
  return {
    default: {
      entryCents: DEFAULT_POLICY.entryCents,
      feeCents,
      creatorFeeBps: DEFAULT_POLICY.creatorFeeBps,
      queueWindowMs: DEFAULT_POLICY.queueWindowMs,
    },
  };
}

async function loadEsbuild() {
  for (const candidate of [
    'esbuild',
    path.join(APP_DIR, 'node_modules/esbuild/lib/main.js'),
    path.join(APP_DIR, 'node_modules/vite/node_modules/esbuild/lib/main.js'),
  ]) {
    try {
      const mod = await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate);
      return mod.default ?? mod;
    } catch {
      /* try next */
    }
  }
  return null;
}

async function loadTypescript() {
  for (const candidate of ['typescript', path.join(APP_DIR, 'node_modules/typescript/lib/typescript.js')]) {
    try {
      const mod = await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate);
      return mod.default ?? mod;
    } catch {
      /* try next */
    }
  }
  return null;
}

function resolveTsFile(baseDir, spec) {
  let target;
  if (spec.startsWith('@/')) target = path.join(APP_DIR, 'src', spec.slice(2));
  else if (spec.startsWith('./') || spec.startsWith('../')) target = path.resolve(baseDir, spec);
  else return null;
  for (const candidate of [target, `${target}.ts`, `${target}.tsx`, `${target}.mjs`, `${target}.js`, path.join(target, 'index.ts'), path.join(target, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

async function compileWithTypescript(entryFile, tmpDir, ts) {
  const compiled = new Map();
  function compileOne(srcFile) {
    const abs = path.resolve(srcFile);
    if (compiled.has(abs)) return compiled.get(abs);
    const rel = path.relative(APP_DIR, abs).replace(/\.(ts|tsx)$/, '.mjs');
    const outPath = path.join(tmpDir, rel);
    compiled.set(abs, outPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    let source = fs.readFileSync(abs, 'utf8');
    // Rewrite local relative and @/ imports to compiled .mjs files recursively.
    source = source.replace(
      /(from\s+['"]|import\s+['"])(\.\.?\/[^'"]+|@\/[^'"]+)(['"])/g,
      (full, prefix, spec, suffix) => {
        const resolved = resolveTsFile(path.dirname(abs), spec);
        if (!resolved) return full;
        const depOut = compileOne(resolved);
        let relDep = path.relative(path.dirname(outPath), depOut).replaceAll('\\', '/');
        if (!relDep.startsWith('.')) relDep = './' + relDep;
        return `${prefix}${relDep}${suffix}`;
      },
    );
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: abs,
    });
    fs.writeFileSync(outPath, transpiled.outputText, 'utf8');
    return outPath;
  }
  return compileOne(entryFile);
}

async function loadGameDefinition(file, esbuild, ts) {
  const cacheBase = fs.existsSync(path.join(APP_DIR, 'node_modules'))
    ? path.join(APP_DIR, 'node_modules', '.cache')
    : os.tmpdir();
  fs.mkdirSync(cacheBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheBase, 'bankroll-liquid-cal-'));
  try {
    let outFile;
    if (esbuild) {
      outFile = path.join(tmpDir, 'game.mjs');
      await esbuild.build({
        entryPoints: [file],
        bundle: true,
        platform: 'node',
        format: 'esm',
        outfile: outFile,
        logLevel: 'silent',
        alias: { '@': path.join(APP_DIR, 'src') },
        external: ['next/*', '@vercel/blob', '@solana/web3.js', '@joinbankroll/sdk', '@joinbankroll/sdk/*'],
      });
    } else if (ts) {
      outFile = await compileWithTypescript(file, tmpDir, ts);
    } else {
      return null;
    }
    const mod = await import(pathToFileURL(outFile).href);
    for (const value of Object.values(mod)) {
      if (
        value &&
        typeof value === 'object' &&
        typeof value.id === 'string' &&
        typeof value.version === 'number' &&
        typeof value.challenge === 'function' &&
        typeof value.start === 'function' &&
        typeof value.step === 'function' &&
        typeof value.compare === 'function' &&
        value.humanSim &&
        typeof value.humanSim.scoreResult === 'function'
      ) {
        return value;
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateGesture(regime, skill, rng, elapsedMs, durationMs) {
  // Higher skill => tighter spatial and timing variance around nominal gesture.
  const noiseScale = 1.15 - 0.85 * skill;
  const cx = VIEWPORT.widthPt * 0.5;
  const cy = VIEWPORT.heightPt * 0.65;
  const stepMs = Math.max(120, Math.min(900, Math.floor(durationMs / 12)));
  const pressedAtMs = Math.min(
    Math.max(elapsedMs + 50, elapsedMs + Math.round((0.35 + rng() * 0.55) * stepMs)),
    durationMs - 40,
  );

  let holdMs = 80;
  let startXPt = cx;
  let startYPt = cy;
  let endXPt = cx;
  let endYPt = cy;

  if (regime.spatial === 'ballistic_flick') {
    holdMs = Math.round(90 + (120 + gaussian(rng) * 35 * noiseScale));
    startXPt = cx + gaussian(rng) * 18 * noiseScale;
    startYPt = VIEWPORT.heightPt * 0.78 + gaussian(rng) * 16 * noiseScale;
    endXPt = cx + gaussian(rng) * 48 * noiseScale;
    endYPt = VIEWPORT.heightPt * (0.34 + gaussian(rng) * 0.1 * noiseScale);
  } else if (regime.spatial === 'moving_reticle_lead') {
    holdMs = Math.round(60 + rng() * 60);
    startXPt = cx + gaussian(rng) * 70 * noiseScale;
    startYPt = VIEWPORT.heightPt * 0.48 + gaussian(rng) * 70 * noiseScale;
    endXPt = startXPt + gaussian(rng) * 24 * noiseScale;
    endYPt = startYPt - (40 + rng() * 80);
  } else if (regime.spatial === 'stationary_reticle_release') {
    const limit = regime.holdLimitMs ?? 1_500;
    holdMs = Math.max(40, Math.min(limit, Math.round(limit * (0.35 + 0.3 * skill + gaussian(rng) * 0.18 * noiseScale))));
    startXPt = cx + gaussian(rng) * 35 * noiseScale;
    startYPt = VIEWPORT.heightPt * 0.55 + gaussian(rng) * 35 * noiseScale;
    endXPt = startXPt + gaussian(rng) * 10 * noiseScale;
    endYPt = startYPt + gaussian(rng) * 10 * noiseScale;
  } else {
    holdMs = Math.round(45 + rng() * 45);
    const jitter = gaussian(rng) * 90 * noiseScale;
    const adjusted = Math.max(elapsedMs + 20, Math.min(durationMs - 20, Math.round(pressedAtMs + jitter)));
    return {
      startXPt,
      startYPt,
      endXPt,
      endYPt,
      pressedAtMs: adjusted,
      releasedAtMs: Math.min(durationMs - 1, adjusted + holdMs),
      viewport: VIEWPORT,
    };
  }

  return {
    startXPt: Math.max(0, Math.min(VIEWPORT.widthPt, startXPt)),
    startYPt: Math.max(0, Math.min(VIEWPORT.heightPt, startYPt)),
    endXPt: Math.max(0, Math.min(VIEWPORT.widthPt, endXPt)),
    endYPt: Math.max(0, Math.min(VIEWPORT.heightPt, endYPt)),
    pressedAtMs,
    releasedAtMs: Math.min(durationMs - 1, pressedAtMs + Math.max(10, holdMs)),
    viewport: VIEWPORT,
  };
}

function runEpisode(game, challenge, skill, rngSeed) {
  const rng = mulberry32(rngSeed);
  const startedAt = DEFAULT_START_MS;
  const endsAt = startedAt + game.durationMs;
  const closesAt = endsAt + (game.submissionGraceMs ?? 0);
  const ctx = { challenge: structuredClone(challenge), startedAt, endsAt, closesAt, now: startedAt };
  let progress = game.start(ctx);
  let steps = 0;
  let deadlines = 0;
  const maxSteps = 256;

  while (progress.status === 'running' && steps < maxSteps) {
    const due = progress.nextDeadlineAt ?? closesAt;
    if (!Number.isSafeInteger(due) || due <= ctx.now || due > closesAt) {
      throw new Error('Invalid game deadline');
    }
    const elapsed = ctx.now - startedAt;
    let candidate = null;
    if (typeof game.humanSim.simulateAction === 'function') {
      const sim = game.humanSim.simulateAction({ skill, rng, stepIndex: steps }, progress.state, ctx);
      if (sim && Number.isSafeInteger(sim.elapsedMs) && startedAt + sim.elapsedMs >= ctx.now && startedAt + sim.elapsedMs < closesAt) {
        candidate = { action: sim.action, at: startedAt + sim.elapsedMs };
      }
    } else {
      const gesture = generateGesture(game.humanSim.inputRegime, skill, rng, elapsed, game.durationMs);
      const at = startedAt + gesture.releasedAtMs;
      if (at >= ctx.now && at < closesAt) {
        const raw = game.humanSim.pointerToAction(gesture, progress.state, ctx);
        candidate = { action: raw, at };
      }
    }

    if (!candidate || due <= candidate.at) {
      if (++deadlines > 64) throw new Error('Too many consecutive deadlines');
      ctx.now = due;
      progress = game.step(progress.state, { type: 'deadline' }, ctx);
      continue;
    }

    deadlines = 0;
    ctx.now = candidate.at;
    const parsed = game.parseAction(candidate.action);
    progress = game.step(progress.state, { type: 'action', action: parsed }, ctx);
    steps += 1;
  }

  if (progress.status === 'running') {
    ctx.now = closesAt;
    progress = game.step(progress.state, { type: 'deadline' }, ctx);
  }
  if (progress.status !== 'finished') throw new Error('Episode did not finish');
  const score = game.humanSim.scoreResult(progress.result);
  if (!Number.isFinite(score)) throw new Error('Non-finite scoreResult');
  return { score, result: progress.result };
}

async function main() {
  const engineDigest = computeEngineDigest();
  if (!engineDigest) fail('Missing engine/p2p directory');

  const { gameFiles, duelFiles } = findGameFiles();
  if (gameFiles.length === 0) fail('No P2P defineGame with humanSim found');

  const [esbuild, ts] = await Promise.all([loadEsbuild(), loadTypescript()]);
  if (!esbuild && !ts) fail('Neither esbuild nor typescript available for calibration');

  let game = null;
  for (const file of gameFiles) {
    try {
      const found = await loadGameDefinition(file, esbuild, ts);
      if (found) {
        game = found;
        break;
      }
    } catch {
      /* keep searching */
    }
  }
  if (!game) fail('No GameDefinition exporting humanSim could be loaded');

  const offers = extractOffersFromDuelSource(duelFiles);
  let commit = process.env.LIQUID_CALIBRATE_COMMIT || '';
  if (!commit) {
    try {
      commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: APP_DIR, encoding: 'utf8' }).trim();
    } catch {
      commit = '0'.repeat(40);
    }
  }

  const calibrations = [];
  const scale = {
    uniquePlayers: 0,
    priorCenterSdZ: 1.0,
    priorSpreadDof: 2,
    center: 0,
    spread: 1,
  };

  for (let s = 0; s < SEED_COUNT; s++) {
    const seedHash = createHash('sha256')
      .update(`${commit}:${game.id}:${game.version}:seed:${s}`)
      .digest('hex')
      .slice(0, 16);
    const seed = `liq-${game.id}-v${game.version}-${seedHash}`;
    const challenge = game.parseChallenge(game.challenge(seed));

    const samples = [];
    for (let i = 0; i < TRIALS_PER_SEED; i++) {
      const skill = (i + 0.5) / TRIALS_PER_SEED;
      const episodeSeed = parseInt(
        createHash('sha256').update(`${seed}:trial:${i}`).digest('hex').slice(0, 8),
        16,
      );
      const ep = runEpisode(game, challenge, skill, episodeSeed);
      // Determinism verification on first 5 episodes of first seed.
      if (s === 0 && i < 5) {
        const repeat = runEpisode(game, challenge, skill, episodeSeed);
        if (repeat.score !== ep.score || game.compare(ep.result, repeat.result) !== 'tie') {
          fail('Game replay is not deterministic');
        }
      }
      samples.push(ep);
    }

    // Verify compare() ordering agrees with humanSim.scoreResult (including ties).
    const ordered = [...samples].sort((a, b) => a.score - b.score);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1];
      const curr = ordered[i];
      const tied = prev.score === curr.score;
      const fwd = game.compare(prev.result, curr.result);
      const rev = game.compare(curr.result, prev.result);
      if (fwd !== (tied ? 'tie' : 'b') || rev !== (tied ? 'tie' : 'a')) {
        fail('humanSim.scoreResult disagrees with game.compare');
      }
    }

    const scores = ordered.map((item) => item.score);
    const freq = new Map();
    let maxFreq = 0;
    for (const val of scores) {
      const next = (freq.get(val) ?? 0) + 1;
      freq.set(val, next);
      if (next > maxFreq) maxFreq = next;
    }
    const maxTieShare = maxFreq / scores.length;
    if (freq.size < 2) fail(`Degenerate score distribution on seed ${seed}`);
    if (maxTieShare > MAX_TIE_SHARE) fail(`Excessive tie share (${maxTieShare.toFixed(2)}) on seed ${seed}`);

    const integerScores = scores.every((n) => Number.isInteger(n));
    const calibrationId = createHash('sha256')
      .update(
        JSON.stringify([
          'liquid-cal-v1',
          game.id,
          game.version,
          seed,
          scale.center,
          scale.spread,
          scale.uniquePlayers,
          scores,
        ]),
      )
      .digest('hex');

    calibrations.push({
      calibrationId,
      seed,
      scores,
      integerScores,
      maxTieShare,
      scale,
    });
  }

  process.stdout.write(
    JSON.stringify({
      eligible: true,
      payload: {
        commit,
        gameId: game.id,
        gameVersion: game.version,
        engineDigest,
        offers,
        calibrations,
      },
    }) + '\n',
  );
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
