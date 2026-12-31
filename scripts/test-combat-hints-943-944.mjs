// #943/#944 — what the battle board tells you before you commit: dice that
// can't do anything, who attacks first, what hits and heals will do, and a full
// sentence for every tactic card played. Also: which missions picture a leader.
// Run: node scripts/test-combat-hints-943-944.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const combat = await import('../src/engine/combat.ts');
const ai = await import('../src/play/randomAI.ts');
const H = await import('../src/play/combatHints.ts');
const { playedTacticsFor, tacticLines } = await import('../src/play/combatTacticsStrip.ts');
const { portraitLine, missionHoverText, missionsPicturing } = await import('../src/play/leaderMissions.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');

const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const eq = (n, got, want) => check(n, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);
const u = (id, typeId, side, damage = 0) => ({ instanceId: id, typeId, side, damage });
const game = (seed = 1) => createGame(data, { seed, autoSetupUnits: true,
  expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: true } });

console.log('[ dice that can\'t do anything ]');
{
  const G = game();
  // Rebel attacks: the only enemy ship has red health; one Rebel black-health
  // ship is damaged by 1, no red-health one is.
  G.map.systems.corellia.units = [
    u('sd', 'star-destroyer', 'Empire'), u('xw', 'x-wing', 'Rebel'), u('mc', 'mon-cala-cruiser', 'Rebel'),
    u('st', 'stormtrooper', 'Empire', 0),
  ];
  const hp = (t) => G.catalog.unitTypes[t].health;
  check('fixture: Star Destroyer red, Stormtrooper black', hp('star-destroyer').color === 'red' && hp('stormtrooper').color === 'black');
  const c = { systemId: 'corellia', attackerSide: 'Rebel', round: 1, cinematic: true };
  const dice = [
    { color: 'red', face: 'hit' }, { color: 'black', face: 'hit' }, { color: 'black', face: 'direct-hit' },
    { color: 'black', face: 'blank' }, { color: 'red', face: 'special' }, { color: 'black', face: 'special' },
  ];
  eq('hits with no unit, blanks and specials with nothing to heal',
    H.idleDice(G, c, 'Rebel', 'space', dice), [null, 'no-target', null, 'blank', 'nothing-to-heal', 'nothing-to-heal']);
  G.map.systems.corellia.units[2].damage = 1;
  const healColor = hp('mon-cala-cruiser').color;
  const withTwo = H.idleDice(G, c, 'Rebel', 'space', [{ color: healColor, face: 'special' }, { color: healColor, face: 'special' }]);
  eq('one damage to remove uses one special; the second is spare', withTwo, [null, 'nothing-to-heal']);
  eq('specials are locked this round: none can heal',
    H.idleDice(G, { ...c, cinematicSpecialLock: { 'Rebel:space:1': true } }, 'Rebel', 'space', [{ color: healColor, face: 'special' }]),
    ['nothing-to-heal']);
  eq('Target the Star Destroyers lets two black hits land on a red ship, not three',
    H.idleDice(G, { ...c, flags: { targetTheStarDestroyersActive: true } }, 'Rebel', 'space', Array(3).fill({ color: 'black', face: 'hit' })),
    [null, null, 'no-target']);
  eq('allowance goes to the colour that can still land a hit',
    H.rerollSuggestion(G, c, 'Rebel', 'space', [{ color: 'black', face: 'blank' }, { color: 'red', face: 'blank' }], 1), [1]);
  eq('a useful roll suggests nothing', H.rerollSuggestion(G, c, 'Rebel', 'space', [{ color: 'red', face: 'hit' }], 3), []);
}

console.log('[ who attacks first ]');
{
  const c = { attackerSide: 'Empire', cinematic: true, cinematicResolveFirst: { space: 'Rebel' } };
  eq('a card flips the order in its own theatre', H.firstToAttack(c, 'space'), { side: 'Rebel', changedByCard: true });
  eq('and not in the other', H.firstToAttack(c, 'ground'), { side: 'Empire', changedByCard: false });
}

console.log('[ what hits and heals will do ]');
{
  const G = game();
  G.map.systems.corellia.units = [u('a', 'x-wing', 'Rebel'), u('b', 'x-wing', 'Rebel'), u('mc', 'mon-cala-cruiser', 'Rebel', 1)];
  const max = G.catalog.unitTypes['mon-cala-cruiser'].health.value;
  const out = H.assignmentOutcomes(G, 'corellia', ['a', 'a', 'mc', null, 'b', 'b']);
  eq('two X-Wings overkilled the same way share a line',
    out.map((o) => [o.name, o.units, o.before, o.after, o.destroyed, o.extra]),
    [['X-Wing', 2, 1, 0, true, 1], [G.catalog.unitTypes['mon-cala-cruiser'].name, 1, max - 1, max - 2, max - 2 <= 0, 0]]);
  const dying = u('z', 'x-wing', 'Rebel', 2);
  check('healing 1 off a 2-damage X-Wing does not save it', H.unitOutcome(G, dying, -1).destroyed);
  check('healing 2 does', !H.unitOutcome(G, dying, -2).destroyed && H.unitOutcome(G, dying, -2).after === 1);
}

console.log('[ a sentence for every card played ]');
{
  const G = game();
  const strip = (entries) => tacticLines(G, playedTacticsFor(
    [{ kind: 'combat-begin', payload: { systemId: 'naboo' } }, ...entries], 'naboo')).map((l) => l.text);
  const bomb = 'cin-rebel-ground-bombing-run';
  eq('damage placed one point at a time is gathered into one line', strip([
    { kind: 'cinematic-tactic-play', side: 'Rebel', payload: { cardId: bomb, round: 1, theater: 'ground', targetDealt: 1, hitUnits: [{ typeId: 'at-st', damage: 1 }] } },
    { kind: 'cinematic-tactic-play', side: 'Rebel', payload: { cardId: bomb, round: 1, theater: 'ground', targetDealt: 1, hitUnits: [{ typeId: 'stormtrooper', damage: 1 }] } },
  ]), ['1 damage to AT-ST, 1 damage to Stormtrooper']);
  eq('a cancelled card says who cancelled it', strip([
    { kind: 'cinematic-tactic-cancelled', side: 'Empire', payload: { card: bomb, round: 1, theater: 'ground' } }]),
    ['cancelled by the Rebels, so it did nothing']);
  eq('a discarded card says so', strip([
    { kind: 'cinematic-tactic-no-ability', side: 'Rebel', payload: { card: bomb, round: 1, theater: 'ground' } }]),
    ['discarded without using either ability']);
  eq('an old log without unit names still reads', strip([
    { kind: 'cinematic-tactic-play', side: 'Rebel', payload: { cardId: bomb, theater: 'ground', dealt: 2 } }]), ['2 damage']);

  // Real battles: every line must say something, and damage must name a unit.
  const vague = [], unnamed = [], noRound = [], cards = new Set();
  let base = 0;
  for (let seed = 1; seed <= 24; seed++) {
    const cinematicCombat = seed % 4 !== 0;
    const g = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: true, roeUnits: true, cinematicCombat } });
    ai.seedAI(seed);
    g.map.systems.corellia.units = [
      u('sd', 'star-destroyer', 'Empire'), u('ac', 'assault-carrier', 'Empire'), u('t1', 'tie-fighter', 'Empire'), u('t2', 'tie-fighter', 'Empire'),
      u('s1', 'stormtrooper', 'Empire'), u('s2', 'stormtrooper', 'Empire'), u('aa', 'at-at', 'Empire'), u('as', 'at-st', 'Empire'),
      u('mc', 'mon-cala-cruiser', 'Rebel'), u('cc', 'corellian-corvette', 'Rebel'), u('x1', 'x-wing', 'Rebel'), u('y1', 'y-wing', 'Rebel'),
      u('r1', 'rebel-trooper', 'Rebel'), u('r2', 'rebel-trooper', 'Rebel'), u('as2', 'airspeeder', 'Rebel'),
    ];
    combat.beginCombat(g, seed % 2 ? 'Rebel' : 'Empire', ['corellia'], 'corellia');
    for (let i = 0; i < 400 && g.pendingCombat; i++) {
      if (g.pendingChoice?.kind === 'CinematicTargetPick') {
        if (!combat.resolveCinematicTargetPick(g, g.pendingChoice.candidates[0]).ok) break;
      } else if (!g.pendingChoice) { combat.runCombat(g); if (!g.pendingChoice && g.pendingCombat) break; }
      else if (!ai.stepOnce(g, g.pendingChoice.side)) break;
    }
    const played = playedTacticsFor(g.turnLog, 'corellia');
    if (!cinematicCombat) base += played.length;
    for (const l of tacticLines(g, played)) {
      cards.add(l.card);
      if (!l.text || l.text === 'played') vague.push(`${l.card}: ${l.text}`);
      if (cinematicCombat && /\d damage(?! to| after)/.test(l.text) && !/remove|structure/.test(l.text)) unnamed.push(`${l.card}: ${l.text}`);
      if (l.round === undefined) noRound.push(l.card);
    }
  }
  check(`real battles used enough cards to mean something (${cards.size} different, ${base} base-game plays)`, cards.size >= 20 && base > 0);
  eq('no card is left without an explanation', vague, []);
  eq('damage always names the unit it hit', unnamed, []);
  eq('every play knows its round', noRound, []);
}

console.log('[ Escape Plan is seen by both players ]');
{
  const G = game();
  G.turnLog.push({ kind: 'combat-begin', payload: { systemId: 'naboo' } },
    { kind: 'cinematic-escape-plan', side: 'Rebel', payload: { theater: 'ground', round: 1, card: 'cin-rebel-ground-escape-plan' } });
  const v = redactStateForViewer(G, 'Empire');
  eq('the Empire reads that the Rebels may retreat',
    tacticLines(G, playedTacticsFor(v.turnLog, 'naboo')).map((l) => l.text), ['the Rebels may retreat at once']);
}

console.log('[ the opponent sees how many tactic cards you drew, not which ]');
{
  const G = game();
  G.turnLog.push(
    { kind: 'combat-tactic', side: 'Rebel', payload: { card: 'space-brilliant-strategy', drew: ['secret-one', 'secret-two'] } },
    { kind: 'combat-action-card-effect', side: 'Rebel', payload: { card: 'x', drew: ['secret-three'], theater: 'space' } });
  const drew = (viewer) => redactStateForViewer(G, viewer).turnLog.filter((e) => e.payload?.drew).map((e) => e.payload.drew);
  check('the names are hidden from the opponent', !JSON.stringify(redactStateForViewer(G, 'Empire').turnLog).includes('secret-'));
  eq('the counts are not', drew('Empire').map((d) => d.length), [2, 1]);
  eq('the player who drew them still sees them', drew('Rebel'), [['secret-one', 'secret-two'], ['secret-three']]);
  check('the real log is untouched', JSON.stringify(G.turnLog).includes('secret-one'));
}

console.log('[ missions that picture a leader ]');
{
  const G = game();
  const greejatus = Object.values(G.catalog.missions).find((m) => m.name === 'Imperial Propaganda');
  const lid = greejatus.leaderPortrait;
  const name = G.catalog.leaders[lid].name;
  eq('the tooltip names the leader', portraitLine(G, greejatus.id), `${name}: +2 successes`);
  check('and keeps the rules text', missionHoverText(G, greejatus.id).startsWith(greejatus.rulesText));
  G.empire.missionHand = []; G.empire.missionDeck = []; G.empire.missionDiscard = [greejatus.id];
  eq('recruiting: found in the discard pile', missionsPicturing(G, 'Empire', lid).map((m) => m.where), ['in your discard pile']);
  G.empire.missionDiscard = []; G.empire.missionDeck = [greejatus.id];
  const v = redactStateForViewer(G, 'Empire');
  eq('online, with the deck hidden, still found', missionsPicturing(v, 'Empire', lid).map((m) => m.where), ['still in your deck']);
  eq('the Rebel is told nothing about it', missionsPicturing(redactStateForViewer(G, 'Rebel'), 'Empire', lid), []);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
