// Headless AI-vs-AI tournament runner.
//
// Plays N games, both sides driven by the heuristic AI from src/play/randomAI.ts,
// and reports aggregate stats. Per-game JSON logs are written to
// tournament-logs/<run-id>/game-NNN.json so they can be uploaded via the same
// /api/upload-logs pipeline the in-browser app uses.
//
// Usage:
//   node scripts/tournament.mjs --games 50 --seed 1 --out tournament-logs/run-2026-05-23
//
// Defaults: 10 games, seed 1, output dir tournament-logs/run-<timestamp>.

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

// Parse CLI args.
const args = (() => {
  const a = process.argv.slice(2);
  // maxRounds defaults to 16 — the real length of the time track. (It was 8,
  // which force-ended healthy games early and inflated "max-rounds-reached".)
  const out = { games: 10, seed: 1, out: null, verbose: false, maxRounds: 16, expansion: false, cinematic: false, rebelPolicy: null, empirePolicy: null, fastSearch: false, realistic: false, verdict: false, deterministic: false };
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === '--games') out.games = parseInt(a[++i], 10);
    else if (k === '--seed') out.seed = parseInt(a[++i], 10);
    else if (k === '--out') out.out = a[++i];
    else if (k === '--verbose' || k === '-v') out.verbose = true;
    else if (k === '--max-rounds') out.maxRounds = parseInt(a[++i], 10);
    else if (k === '--deterministic') out.deterministic = true;
    // Play only these game numbers of the run (comma list, 1-based, as in the
    // game-NNNN.json names). With --deterministic each game depends only on its
    // own seed, so an arm that can only differ where something happened (a Rebel
    // Cell marker, say) needs just those games replayed.
    else if (k === '--only') out.only = new Set(a[++i].split(',').map(Number));
    // Keep only these log kinds in the per-game JSON (comma list). A full game
    // log is ~1 MB, mostly state snapshots; a 1200-game screen that only needs
    // a few event kinds otherwise writes over a gigabyte.
    else if (k === '--log-kinds') out.logKinds = new Set(a[++i].split(','));
    // Rise of the Empire. WITHOUT this the harness runs the BASE game, so no
    // expansion content exists to measure — no DSUC, no Shield Bunkers, no RoE
    // units or missions. Every A/B run here before this flag existed was a
    // base-game result, which is fine for base-game behaviour but silently
    // measures nothing when the change under test is expansion-only.
    else if (k === '--expansion' || k === '--roe') out.expansion = true;
    // Rise of the Empire with Cinematic Combat (implies --expansion). Leader
    // elimination by Confrontation only exists here (#848).
    else if (k === '--cinematic') { out.expansion = true; out.cinematic = true; }
    // Swap in a STRONGER Command-phase brain for one side. Both sides run the
    // plain heuristic by default, which means every A/B here measures a change
    // against that specific opponent. That matters for anything defensive or
    // denial-based: if the opponent never mounts the attack a change defends
    // against, the A/B can only ever see the change's COST. Measured case:
    // the heuristic Rebel enters the Death Star's system in 3.3% of games and
    // has never destroyed a DSUC, so a Shield Bunker's protection had no
    // opportunity to pay for itself. Values: 'mcts' | 'eval'.
    else if (k === '--rebel-policy') out.rebelPolicy = a[++i];
    else if (k === '--empire-policy') out.empirePolicy = a[++i];
    // Cheaper search for A/B arms. The full MCTS budget (64 rollouts, horizon
    // 4) is what players face and costs ~115s/game as the Rebel — a 300-game
    // arm is ~10 hours. --fast-search sets budget 24 / horizon 2, measured
    // (see docs/ab-levers.md, "MCTS-Rebel arm") to keep most of the strength
    // at a fraction of the cost. It is a DIFFERENT opponent from the shipped
    // one, so the run summary names it; never compare a fast-search arm
    // against a full-search arm as if they were the same baseline.
    else if (k === '--fast-search') out.fastSearch = true;
    // The pairing that resembles what a player actually faces: MCTS on BOTH
    // sides (the shipped Empire IS the MCTS Empire; the MCTS Rebel is the
    // strongest opponent the harness has), Rise of the Empire on, fast-search
    // for affordability (~40 s/game). Measured 2026-08-17: the heuristic-vs-
    // heuristic default plays an Empire about HALF as strong as the shipped
    // one (35% vs 73% win rate against the same Rebel), so any verdict that
    // goes in docs/ab-levers.md as "validated" should be run under this preset.
    // Explicit flags still win — `--realistic --empire-policy heuristic` gives
    // a one-sided arm — and the summary line says which preset was in force.
    else if (k === '--realistic') out.realistic = true;
    else if (k === '--verdict') { out.realistic = true; out.verdict = true; }
  }
  if (out.realistic) {
    out.expansion = true;
    // MEASUREMENT TIERS (John, 2026-09-03). --realistic = SCREENING: the shipped
    // pairing at fast-search (24 pulls, ~50s/game). --verdict = the same pairing
    // at the FULL search budget the browser runs (64 pulls, 8s cap, ~4-6 min/game).
    // Fast-search reported nine ranker wirings as flat that the full budget then
    // measured at +20pp pooled (docs/ab-levers.md, SWR_RANKER) — so a screening
    // result within about ±10pp is NOT a verdict; confirm it here before it goes
    // in the ledger as one. The ledger tags each row [screen] or [verdict].
    out.fastSearch = !out.verdict;
    // The SHIPPED pairing, per side — whatever PlayTab wires by default. Since
    // 2026-08-31 that is mcts on BOTH sides (MCTS_REBEL_ENABLED flipped on;
    // before that the Rebel was evalCommandStepDeep depth-2, exposed here as
    // `eval`). History worth keeping: the first cut of this preset was both-
    // mcts while the shipped Rebel was still eval, so Rebel-side verdicts taken
    // under it measured a policy no player faced. The rule this preset must
    // obey: it tracks PlayTab's defaults, never "the strongest arm per side".
    // Use --rebel-policy eval explicitly to bench the old Rebel.
    out.rebelPolicy ??= 'mcts';
    out.empirePolicy ??= 'mcts';
  }
  if (!out.out) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    out.out = join(ROOT, 'tournament-logs', `run-${ts}`);
  }
  return out;
})();

// Register tsx so we can import .ts files.
{
  const mod = await import('tsx/esm/api');
  mod.register();
}

const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { stepOnce: aiStep, seedAI, setCommandPolicyOverride } = await import('../src/play/randomAI.ts');
// Optional stronger Command policies. Imported lazily so a default run pays
// nothing for them.
/** Set when the MCTS policy is installed, so playOne() can seed its RNG. */
let mctsMod = null;
async function installPolicy(side, name) {
  if (!name) return null;
  if (name === 'mcts') {
    // Keep the module around: playOne() must call seedMCTS() per game, or the
    // search runs on unseeded Math.random() and --seed does not reproduce a
    // game. Every other MCTS bench (mcts-bench, selfplay/playGame,
    // mcts-rebel-bench) already pairs seedAI with seedMCTS; this harness did
    // not, which made same-seed arms independent rather than paired and cost
    // every MCTS A/B its variance reduction.
    mctsMod = await import('../src/play/mctsAI.ts');
    setCommandPolicyOverride(side, (G, s) => mctsMod.mctsCommandStep(G, s));
    return 'mcts';
  }
  if (name === 'eval') {
    const { evalCommandStepDeep } = await import('../src/play/boardEval.ts');
    setCommandPolicyOverride(side, (G, s) => evalCommandStepDeep(G, s, 2));
    return 'eval(depth2)';
  }
  throw new Error(`unknown policy '${name}' (want: mcts | eval)`);
}

function loadJson(path) {
  return JSON.parse(readFileSync(join(ROOT, 'assets', path), 'utf-8'));
}
const data = {
  systems:    loadJson('systems.json'),
  adjacency:  loadJson('adjacency.json'),
  leaders:    loadJson('leaders.json'),
  actions:    loadJson('actions.json'),
  missions:   loadJson('missions.json'),
  objectives: loadJson('objectives.json'),
  tactics:    loadJson('tactics.json'),
  probes:     loadJson('probes.json'),
};

mkdirSync(args.out, { recursive: true });

// Install any stronger Command policies BEFORE the first game.
if (args.fastSearch) {
  process.env.SWR_MCTS_BUDGET ??= '24';
  process.env.SWR_MCTS_HORIZON ??= '2';
}
// --deterministic: make a seed fully reproduce a game, so OFF/ON arms are
// genuinely PAIRED and a per-seed transition table means what it says.
// Two things break reproducibility and BOTH must go (measured 2026-08-21):
//   1. the search RNG — fixed unconditionally in playOne() via seedMCTS();
//   2. mctsAI's msCap, a WALL-CLOCK break in the pull loop, so under load a
//      decision gets fewer pulls and the machine's business changes the move.
// Must be set BEFORE installPolicy() imports mctsAI: defaultConfig() reads the
// env at import time. Costs ~3.5x wall-clock per game (the 8000ms default was
// binding constantly) — that is the price of a paired comparison.
if (args.deterministic) process.env.SWR_MCTS_MS ??= '600000';
const rebelPolicyName = await installPolicy('Rebel', args.rebelPolicy);
const empirePolicyName = await installPolicy('Empire', args.empirePolicy);
if (rebelPolicyName || empirePolicyName) {
  const prof = args.fastSearch ? ' [fast-search: budget 24 / horizon 2 — NOT the shipped strength]' : ' [full search]';
  const preset = args.verdict ? ' [--verdict preset: full budget]' : args.realistic ? ' [--realistic preset]' : '';
  const det = args.deterministic ? ' [deterministic: seed reproduces the game]' : '';
  console.log(`policies: Rebel=${rebelPolicyName ?? 'heuristic'} Empire=${empirePolicyName ?? 'heuristic'}${prof}${preset}${det}`);
  if (mctsMod && !args.deterministic) {
    console.warn('[warn] MCTS arm without --deterministic: msCap (SWR_MCTS_MS) breaks the');
    console.warn('       pull loop on WALL CLOCK, so a seed does NOT reproduce a game and the');
    console.warn('       arms are only PARTIALLY paired. Do not report a per-seed transition');
    console.warn('       table from this run. See docs/ab-levers.md (harness note 2026-08-21).');
  }
}
console.log(`mode: ${args.expansion ? 'Rise of the Empire' + (args.cinematic ? ' + Cinematic Combat' : '') : 'base game'}`);

/** Run one game. Returns { result, rounds, steps, elapsed_ms, log }. */
function playOne(seed) {
  // Use interactive setup (the same mode the live game uses) so the AI's
  // setup logic — including Rebel base-thinning — actually runs and can be
  // measured. With the default autoSetupUnits:true the engine pre-places
  // all units and the Setup phase is skipped entirely.
  // Seed the AI's own RNG too (not just the engine) so each game is fully
  // reproducible from its seed.
  seedAI(seed);
  // Separate stream from seedAI's so the search's coin-flips do not shift when
  // the heuristic happens to draw a different number of randoms.
  if (mctsMod) mctsMod.seedMCTS(seed * 29 + 3);
  const G = createGame(data, { seed, autoSetupUnits: false,
    expansion: args.expansion
      ? { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: args.cinematic }
      : undefined });
  const t0 = performance.now();

  // Setup phase: both sides auto-fill until phase transitions away.
  let setupSafety = 0;
  while (G.phase === 'Setup' && setupSafety < 100) {
    setupSafety++;
    // Either side may owe a setup choice (PickRebelBase, DeployUnitPick, etc.)
    // — let the AI handle them.
    const did = aiStep(G, G.currentPlayer);
    if (!did) {
      // Try the opposing side (it may owe a pending choice).
      const other = G.currentPlayer === 'Rebel' ? 'Empire' : 'Rebel';
      const did2 = aiStep(G, other);
      if (!did2) {
        // Fall back to setupAutoFill if available.
        const r1 = phases.setupAutoFill(G, 'Rebel');
        const r2 = phases.setupAutoFill(G, 'Empire');
        if (!r1.ok && !r2.ok) break;
      }
    }
  }

  // Main loop: drive both AIs until game over or we hit the step cap.
  let steps = 0;
  const STEP_CAP = 200000;
  // Rebel objective-ladder instrument (2026-09-10): the Refresh-timing
  // objectives are won by board counts, so record them at the turn-8 start
  // (the archive's comparison point: human Rebel 8.9 loyal / 5.1 systems with
  // a unit / 1.5 Imperial systems with a unit or marker / 3.6 markers; AI
  // Rebel 6.9 / 3.3 / 0.4 / 1.7) and again at the end.
  const ladder = (g) => {
    let loyal = 0, withUnit = 0, impWithUnitOrSab = 0, markers = 0;
    for (const [sid, ss] of Object.entries(g.map.systems)) {
      const d = g.catalog.systems[sid]; const hasR = (ss.units ?? []).some((u) => u.side === 'Rebel');
      if (ss.loyalty === 'rebel') loyal++;
      if (hasR && d && !d.isRemote) withUnit++;
      if (ss.loyalty === 'imperial' && d && !d.isRemote && (hasR || ss.sabotage)) impWithUnitOrSab++;
      if (ss.sabotage) markers++;
    }
    return { loyal, withUnit, impWithUnitOrSab, markers };
  };
  let ladder8 = null;
  // Per-round Empire spread while the base is hidden (#870 instrument):
  // systems holding Empire mobile units, the largest stack's share, and
  // systems held (Imperial-loyal or subjugated). Read-only.
  const spread = [];
  let spreadTM = -1;
  const spreadSnap = (g) => {
    let total = 0, top = 0, occ = 0, held = 0, outerHeld = 0, middle = 0;
    const OUTER = ['utapau', 'mon-calamari', 'geonosis', 'mygeeto'];
    const MIDDLE = ['malastare', 'kashyyyk', 'cato-neimoidia', 'toydaria', 'sullust', 'alderaan', 'mandalore'];
    for (const [sid, ss] of Object.entries(g.map.systems)) {
      const n = (ss.units ?? []).filter((u) => u.side === 'Empire' && g.catalog.unitTypes[u.typeId]?.class !== 'structure'
        && u.typeId !== 'death-star-under-construction').length;
      if (n > 0) occ++;
      total += n; top = Math.max(top, n);
      if (ss.loyalty === 'imperial' || ss.subjugated) { held++; if (OUTER.includes(sid)) outerHeld++; }
      if (MIDDLE.includes(sid)) middle += n;
    }
    return { round: g.timeMarker, occ, topShare: total ? top / total : 0, held, total, outerHeld, middleShare: total ? middle / total : 0 };
  };
  while (!G.isGameOver && steps < STEP_CAP) {
    if (!ladder8 && G.timeMarker >= 8) ladder8 = ladder(G);
    if (G.timeMarker !== spreadTM && G.phase === 'Assignment') {
      spreadTM = G.timeMarker;
      if (!G.rebelBaseRevealed) spread.push(spreadSnap(G));
    }
    // Whichever side has an action (current player or owes a pending choice).
    const side = G.currentPlayer;
    const did = aiStep(G, side);
    if (did) { steps++; continue; }
    // Try the other side in case they owe a choice.
    const other = side === 'Rebel' ? 'Empire' : 'Rebel';
    const did2 = aiStep(G, other);
    if (did2) { steps++; continue; }
    // Stuck — both AIs returned false but game isn't over.
    break;
  }

  // Force-end if we hit max rounds (some games stall on uncovered edge cases).
  if (!G.isGameOver && G.timeMarker > args.maxRounds) {
    G.isGameOver = true;
    G.winReason = 'max-rounds-reached';
  }

  const elapsed = performance.now() - t0;
  const metrics = computeEmpireMetrics(G);
  return {
    seed,
    result: G.isGameOver ? (G.winner ?? 'unknown') : 'stuck',
    winReason: G.winReason ?? null,
    rounds: G.timeMarker,
    reputationMarker: G.reputationMarker,
    scoredObjectives: (G.rebel.scoredObjectives ?? []).length,
    scoredByStage: (G.rebel.scoredObjectives ?? []).reduce((acc, o) => { const id = typeof o === 'string' ? o : o?.id ?? o?.objectiveId; const st = G.catalog.objectives[id]?.stage ?? 0; acc[st] = (acc[st] ?? 0) + 1; return acc; }, {}),
    ladder8: ladder8 ?? ladder(G), ladderEnd: ladder(G),
    rebelBaseRevealed: G.rebelBaseRevealed,
    capturedLeaders: (G.empire.capturedLeaders ?? []).length,
    steps,
    elapsed_ms: Math.round(elapsed),
    finalPhase: G.phase,
    pendingChoice: G.pendingChoice?.kind ?? null,
    logEntries: G.turnLog.length,
    metrics,
    spread,
    log: G.turnLog,
  };
}

/** Empire-side diagnostics mined from the turn log — the signal that tells us
 *  WHY the Empire wins/loses, not just whether it did. */
function computeEmpireMetrics(G) {
  const baseSys = G.rebelBaseSystemId;
  let baseFoundTurn = null;
  let empireActivations = 0, empireLeaderOnly = 0, empirePasses = 0, empireReveals = 0;
  let subjugations = 0, baseInvasions = 0;
  for (const e of G.turnLog) {
    if (e.kind === 'reveal-base' && baseFoundTurn === null) baseFoundTurn = e.turn;
    else if (e.kind === 'activate-system' && e.side === 'Empire') {
      empireActivations++;
      if ((e.payload?.orders ?? 0) === 0) empireLeaderOnly++;
    } else if (e.kind === 'pass' && e.side === 'Empire') empirePasses++;
    else if (e.kind === 'reveal-mission' && e.side === 'Empire') empireReveals++;
    else if (e.kind === 'subjugated') subjugations++;
    else if (e.kind === 'combat-begin' && e.payload?.attackerSide === 'Empire'
             && e.payload?.systemId === baseSys) baseInvasions++;
  }
  return {
    baseFound: baseFoundTurn !== null,
    baseFoundTurn,
    empireActivations,
    empireLeaderOnly,
    empirePasses,
    empireReveals,
    subjugations,
    baseInvasions,
  };
}

// Run the tournament.
const stats = {
  scoredByStage: {}, ladder8: { loyal: 0, withUnit: 0, impWithUnitOrSab: 0, markers: 0 },
  games: 0,
  rebelWins: 0,
  empireWins: 0,
  stuck: 0,
  maxRoundsReached: 0,
  totalRounds: 0,
  totalObjectives: 0,
  totalSteps: 0,
  totalElapsedMs: 0,
  winReasons: {},
  finalPhases: {},
  pendingChoiceAtEnd: {},
  // Empire diagnostics
  baseFoundGames: 0,
  baseFoundTurnSum: 0,
  empireActivations: 0,
  empireLeaderOnly: 0,
  empirePasses: 0,
  empireReveals: 0,
  subjugations: 0,
  baseInvasions: 0,
  baseInvasionGames: 0,
};

console.log(`Tournament: ${args.games} games, seed=${args.seed}, out=${args.out}`);
console.log('');

for (let i = 0; i < args.games; i++) {
  if (args.only && !args.only.has(i + 1)) continue;
  const seed = args.seed * 1000 + i;
  const r = playOne(seed);
  stats.games++;
  for (const [k, v] of Object.entries(r.scoredByStage ?? {})) stats.scoredByStage[k] = (stats.scoredByStage[k] ?? 0) + v;
  for (const k of Object.keys(stats.ladder8)) stats.ladder8[k] += r.ladder8?.[k] ?? 0;
  if (r.result === 'Rebel') stats.rebelWins++;
  else if (r.result === 'Empire') stats.empireWins++;
  else stats.stuck++;
  if (r.winReason === 'max-rounds-reached') stats.maxRoundsReached++;
  stats.totalRounds += r.rounds;
  stats.totalObjectives += r.scoredObjectives;
  stats.totalSteps += r.steps;
  stats.totalElapsedMs += r.elapsed_ms;
  stats.winReasons[r.winReason ?? 'none'] = (stats.winReasons[r.winReason ?? 'none'] ?? 0) + 1;
  stats.finalPhases[r.finalPhase] = (stats.finalPhases[r.finalPhase] ?? 0) + 1;
  if (r.pendingChoice) {
    stats.pendingChoiceAtEnd[r.pendingChoice] = (stats.pendingChoiceAtEnd[r.pendingChoice] ?? 0) + 1;
  }
  const m = r.metrics;
  if (m.baseFound) { stats.baseFoundGames++; stats.baseFoundTurnSum += m.baseFoundTurn; }
  stats.empireActivations += m.empireActivations;
  stats.empireLeaderOnly += m.empireLeaderOnly;
  stats.empirePasses += m.empirePasses;
  stats.empireReveals += m.empireReveals;
  stats.subjugations += m.subjugations;
  stats.baseInvasions += m.baseInvasions;
  if (m.baseInvasions > 0) stats.baseInvasionGames++;

  // Write per-game JSON.
  const filename = `game-${String(i + 1).padStart(4, '0')}.json`;
  writeFileSync(join(args.out, filename), JSON.stringify({
    schemaVersion: 1,
    seed,
    // WHICH AI was deciding, per side. Without this a stronger-opponent arm
    // is indistinguishable from heuristic self-play once the run finishes —
    // the exact "which AI is deciding" trap docs/ab-levers.md warns about.
    // Any analysis script that pools directories should key on this.
    policies: {
      Rebel: rebelPolicyName ?? 'heuristic',
      Empire: empirePolicyName ?? 'heuristic',
      search: (rebelPolicyName || empirePolicyName)
        ? { budget: Number(process.env.SWR_MCTS_BUDGET ?? 64), horizon: Number(process.env.SWR_MCTS_HORIZON ?? 4), fast: !!args.fastSearch }
        : null,
      realistic: !!args.realistic,
      tier: args.verdict ? 'verdict' : (args.fastSearch ? 'screen' : 'full'),
      // Whether a seed reproduces this game. Analysis that pairs two arms by
      // seed is only valid when BOTH were run with this true.
      deterministic: !!args.deterministic,
      msCap: Number(process.env.SWR_MCTS_MS ?? 8000),
    },
    result: r.result,
    winReason: r.winReason,
    rounds: r.rounds,
    reputationMarker: r.reputationMarker,
    rebelBaseRevealed: r.rebelBaseRevealed,
    capturedLeaders: r.capturedLeaders,
    steps: r.steps,
    elapsed_ms: r.elapsed_ms,
    finalPhase: r.finalPhase,
    pendingChoiceAtEnd: r.pendingChoice,
    logEntries: r.logEntries,
    metrics: r.metrics,
    spread: r.spread,
    log: args.logKinds ? r.log.filter((e) => args.logKinds.has(e.kind)) : r.log,
  }, null, 2));

  // Progress line.
  const tag = r.result === 'stuck' ? `STUCK (${r.pendingChoice ?? r.finalPhase})` : `${r.result} (${r.winReason})`;
  console.log(`  game ${String(i + 1).padStart(4)}: ${tag.padEnd(40)}  rnd ${String(r.rounds).padStart(2)}  steps ${String(r.steps).padStart(6)}  ${r.elapsed_ms}ms`);
  if (args.verbose && r.result === 'stuck') {
    console.log(`    last 5 log: ${r.log.slice(-5).map(e => e.kind).join(' | ')}`);
  }
}

console.log('');
console.log('=== Aggregate ===');
console.log(`Games:                  ${stats.games}`);
console.log(`Rebel wins:             ${stats.rebelWins} (${(100 * stats.rebelWins / stats.games).toFixed(1)}%)`);
console.log(`Empire wins:            ${stats.empireWins} (${(100 * stats.empireWins / stats.games).toFixed(1)}%)`);
console.log(`Stuck:                  ${stats.stuck} (${(100 * stats.stuck / stats.games).toFixed(1)}%)`);
console.log(`Max-rounds reached:     ${stats.maxRoundsReached}`);
console.log(`Avg rounds per game:    ${(stats.totalRounds / stats.games).toFixed(1)}`);
console.log(`Avg Rebel objectives:   ${(stats.totalObjectives / stats.games).toFixed(2)}  (by stage 1/2/3: ${[1, 2, 3].map((k) => ((stats.scoredByStage[k] ?? 0) / stats.games).toFixed(2)).join(' / ')})`);
console.log(`Rebel ladder @turn 8:   loyal ${(stats.ladder8.loyal / stats.games).toFixed(1)}  systems with a unit ${(stats.ladder8.withUnit / stats.games).toFixed(1)}  Imperial w/ unit or marker ${(stats.ladder8.impWithUnitOrSab / stats.games).toFixed(1)}  markers ${(stats.ladder8.markers / stats.games).toFixed(1)}   (archive: human Rebel 8.9 / 5.1 / 1.5 / 3.6, AI Rebel 6.9 / 3.3 / 0.4 / 1.7)`);
console.log(`Avg steps per game:     ${(stats.totalSteps / stats.games).toFixed(0)}`);
console.log(`Avg ms per game:        ${(stats.totalElapsedMs / stats.games).toFixed(0)}`);
console.log('');
console.log('=== Empire diagnostics ===');
const g = stats.games;
console.log(`Base found:             ${stats.baseFoundGames}/${g} (${(100 * stats.baseFoundGames / g).toFixed(1)}%)`
  + (stats.baseFoundGames ? `, avg on round ${(stats.baseFoundTurnSum / stats.baseFoundGames).toFixed(1)}` : ''));
console.log(`Games w/ base invasion: ${stats.baseInvasionGames}/${g} (${(100 * stats.baseInvasionGames / g).toFixed(1)}%)`);
console.log(`Avg base invasions:     ${(stats.baseInvasions / g).toFixed(2)} per game`);
console.log(`Avg subjugations:       ${(stats.subjugations / g).toFixed(1)} per game`);
console.log(`Avg Empire activations: ${(stats.empireActivations / g).toFixed(1)} per game (${(stats.empireLeaderOnly / g).toFixed(1)} leader-only / no-troop)`);
console.log(`Avg Empire missions:    ${(stats.empireReveals / g).toFixed(1)} revealed per game`);
console.log(`Avg Empire passes:      ${(stats.empirePasses / g).toFixed(1)} per game`);
console.log('');
console.log('Win reasons:');
for (const [k, v] of Object.entries(stats.winReasons).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(28)} ${v}`);
}
console.log('');
console.log('Final phase distribution:');
for (const [k, v] of Object.entries(stats.finalPhases).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(28)} ${v}`);
}
if (Object.keys(stats.pendingChoiceAtEnd).length > 0) {
  console.log('');
  console.log('Pending choice at stuck/end (diagnostics):');
  for (const [k, v] of Object.entries(stats.pendingChoiceAtEnd).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(28)} ${v}`);
  }
}
console.log('');
console.log(`Per-game logs in: ${args.out}`);
