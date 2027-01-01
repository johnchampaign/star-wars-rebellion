// Full-screen live combat board. Renders whenever G.pendingCombat is set;
// absorbs every in-combat decision (attacker tactics, defender tactics,
// damage assignment) so the player always has the unit / leader / dice
// context visible while making choices.
//
// Decisions still flow through G.pendingChoice — this component reads the
// kind and side, and only enables the decision panel when humanSide owns
// the choice. AI moves continue to auto-resolve via randomAI.ts.

import { useEffect, useRef, useState } from 'react';
import type { GameState, Side, UnitInstance, Theater, DieResult, DieFace } from '../engine/types';
import * as _combat from '../engine/combat';
import { combatHealth, realDamage } from '../engine/mechanics';
import { makeOnlineCombat } from '../online/onlineEngine';
import type { RebellionAction } from '../adapter/rebellionAction';
import { stepOnce as aiStepOnce } from './randomAI';
import { playedTacticsForCombat, playedCombatActionsForCombat, shieldGeneratorDrawForCombat, tacticLines, type TacticLine } from './combatTacticsStrip';
import { assignmentOutcomes, combatUnits, firstToAttack, idleDice, rerollSuggestion, unitOutcome, type IdleReason, type UnitOutcome } from './combatHints';
import { planBlocks } from './blockPlan';
import { vmodAssetUrl, CARD_IMAGE_BASE, UNIT_IMAGE_BASE } from '../data/loadAssets';
import { unitImageUrl, getUnitStyle } from './unitImages';
import { cinematicTopConditionNote, targetDealAbilityFor } from '../engine/cinematicTactics';
import { useMedia, useNarrow, SMALL_QUERY } from './useNarrow';

// Active combat engine handle. Module-level so the component + any helpers
// resolve to the same one; reassigned per render to the online shim (submits to
// the server) or the real module (single-player). See onlineEngine.ts / PlayTab.
let combat = _combat;

const SIDE_COLOR = { Rebel: '#4fc3f7', Empire: '#ff8a80' } as const;

/** Hover-preview for a single card by id. Looks up the card in either the
 *  tactics or actions catalog (whichever has it) and floats a 220px image
 *  popup with the name + rules text. Used to wrap every card-name reference
 *  on the combat board so the player can read what's actually in their hand. */
function CardHover({ G, cardId, children }: {
  G: GameState;
  cardId: string;
  children: React.ReactNode;
}) {
  // Popover position is computed as fixed coordinates from the trigger's
  // on-screen rect, then clamped to the viewport. Player report: the tactic
  // card tooltip rendered off-screen to the right — the old absolute
  // left:'100%' / flip-left approach could still overflow because the combat
  // tactic cards sit near the right edge. Fixed + clamp can't run off any edge.
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const card =
    G.catalog.tactics[cardId] ??
    G.catalog.actions[cardId] ??
    G.catalog.objectives[cardId] ??
    null;
  if (!card) return <>{children}</>;
  const TILE_W = 220;
  const POPOVER_W = TILE_W + 16;
  const onEnter = () => {
    const el = anchorRef.current;
    if (!el || typeof window === 'undefined') { setPos({ left: 100, top: 100 }); return; }
    const r = el.getBoundingClientRect();
    // Prefer the right of the trigger; fall back to the left if it wouldn't
    // fit; then hard-clamp so the popover is always fully on-screen.
    const spaceRight = window.innerWidth - r.right;
    let left = spaceRight >= POPOVER_W + 16 ? r.right + 8 : r.left - POPOVER_W - 8;
    left = Math.max(8, Math.min(left, window.innerWidth - POPOVER_W - 8));
    // Vertically center on the trigger, clamped so a tall card stays on-screen.
    const top = Math.min(Math.max(8, r.top + r.height / 2), window.innerHeight - 360);
    setPos({ left, top });
  };
  return (
    <span
      ref={anchorRef}
      style={{ borderBottom: '1px dotted #888', cursor: 'help', position: 'relative' }}
      onMouseEnter={onEnter}
      onMouseLeave={() => setPos(null)}
    >
      {children}
      {pos && (
        <div style={{
          position: 'fixed', left: pos.left, top: pos.top, transform: 'translateY(-50%)',
          zIndex: 3000,
          background: 'rgba(0,0,0,0.95)', border: '1px solid #555',
          padding: 8, borderRadius: 4, width: POPOVER_W,
          maxHeight: '92dvh', overflowY: 'auto',
          pointerEvents: 'none',
          boxShadow: '0 8px 32px rgba(0,0,0,0.8)',
          display: 'flex', flexDirection: 'column', alignItems: 'center',
        }}>
          {card.image ? (
            <img
              src={vmodAssetUrl(card.image, CARD_IMAGE_BASE)}
              alt={card.name}
              style={{ width: TILE_W, height: 'auto', borderRadius: 4, border: '1px solid #333' }}
            />
          ) : (
            <div style={{
              width: TILE_W, height: TILE_W * 1.4, background: '#222',
              color: '#888', fontSize: 12,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: 8, textAlign: 'center',
            }}>
              {card.name}
            </div>
          )}
          <div style={{
            color: '#fff', fontSize: 13, fontWeight: 600, marginTop: 4, textAlign: 'center',
          }}>
            {card.name}
          </div>
          {card.rulesText && (
            <div style={{
              color: '#cbc4b0', fontSize: 11, marginTop: 4,
              lineHeight: 1.35, textAlign: 'left', whiteSpace: 'normal',
            }}>
              {card.rulesText}
            </div>
          )}
        </div>
      )}
    </span>
  );
}

export function CombatBoardLive({ G, humanSide, onPersist, onReportProblem, onShowDiceKey, onShowTacticKey, online }: {
  G: GameState;
  humanSide: Side;
  /** One In A Million is opt-in (#340): only show its panel when the player has
   *  armed it; otherwise PlayTab auto-skips the offer. */
  onPersist: () => void;
  /** Online mode: when set, combat resolvers submit a RebellionAction to the
   *  server instead of mutating local state, and the local AI combat-stepper is
   *  disabled (the opponent is a remote human). */
  online?: { submit: (a: RebellionAction) => Promise<void>; yourTurn: boolean } | null;
  /** Open the dice / tactic reference modals from inside combat — that's
   *  exactly when you need them (player request: MightyFaben). */
  onShowDiceKey?: () => void;
  onShowTacticKey?: () => void;
  /** Opens the "Report a problem" dialog from inside the combat overlay.
   *  Needed because the play-tab header (where the normal report button
   *  lives) is hidden behind the full-screen combat board, so players
   *  couldn't file a report while a combat was stuck (#26-ish — surfaced
   *  in conversation, not as a GH issue). */
  onReportProblem?: () => void;
}) {
  // Point the combat handle at the online shim (submits) or the real module.
  combat = online ? makeOnlineCombat(online.submit, () => online.yourTurn) : _combat;
  const c = G.pendingCombat;
  if (!c) return null;

  const systemName = G.catalog.systems[c.systemId]?.name ?? c.systemId;
  const attacker = c.attackerSide;
  const defender = attacker === 'Rebel' ? 'Empire' : 'Rebel';

  // "What just happened" — reconstruct from the log how this fight started
  // (which leader the attacker activated, and where the units came from), so
  // the combat window isn't a cold open (feature: MightyFaben).
  const triggerSummary = (() => {
    const tl = G.turnLog;
    let beginIdx = -1;
    for (let i = tl.length - 1; i >= 0; i--) {
      const e = tl[i];
      if (e.kind === 'combat-begin' && (e.payload as { systemId?: string })?.systemId === c.systemId) { beginIdx = i; break; }
    }
    if (beginIdx < 0) return null;
    let leaderName: string | null = null;
    const fromCounts = new Map<string, number>();
    let missionName: string | null = null;
    // Which cause we hit FIRST scanning backwards, i.e. the most recent one.
    // Player report #604: the Rebel ran a mission in the system, the Empire
    // then activated it and moved in, and the note still blamed the (earlier,
    // opposing-side) mission. Two guards: only the ATTACKER's own events can
    // be the cause, and the nearest cause to combat-begin wins.
    let firstCause: 'mission' | 'activation' | null = null;
    // Scan the entries leading up to combat-begin (same turn) for the cause.
    for (let i = beginIdx - 1; i >= 0 && i >= beginIdx - 40; i--) {
      const e = tl[i];
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.kind === 'combat-begin' || e.kind === 'combat-end') break; // previous combat
      if (e.kind === 'activate-system' && e.side === attacker
          && p.targetSystemId === c.systemId && !leaderName) {
        leaderName = G.catalog.leaders[p.leaderId as string]?.name ?? (p.leaderId as string);
        firstCause ??= 'activation';
      }
      if (e.kind === 'reveal-mission' && e.side === attacker
          && p.targetSystemId === c.systemId && !missionName) {
        missionName = G.catalog.missions[p.missionId as string]?.name ?? (p.missionId as string);
        firstCause ??= 'mission';
      }
      if (e.kind === 'move-unit' && p.to === c.systemId && p.from) {
        const from = p.from as string;
        fromCounts.set(from, (fromCounts.get(from) ?? 0) + 1);
      }
    }
    const sysName = (sid: string) => sid === 'rebel-base-space' ? 'the Rebel Base' : (G.catalog.systems[sid]?.name ?? sid);
    const froms = [...fromCounts.entries()].map(([s, n]) => `${n} from ${sysName(s)}`).join(', ');
    if (missionName && firstCause === 'mission') return `Triggered by the ${attacker} mission “${missionName}”.`;
    if (leaderName && froms) return `${attacker} activated ${leaderName} into ${systemName}, moving ${froms}.`;
    if (leaderName) return `${attacker} activated ${leaderName} into ${systemName}.`;
    if (froms) return `${attacker} moved in: ${froms}.`;
    return null;
  })();

  // Tactic cards played so far THIS combat, both sides (RAW: revealed once
  // played). Lets you see the enemy actually played one and click to read it
  // (feature: MightyFaben — "you can't tell if the enemy played a tactic").
  const playedTactics = playedTacticsForCombat(G);
  // Start-of-Combat action cards (Baze's Loyalty, Fully Operational, …) and
  // what they destroyed before the dice came out (#801).
  const playedActions = playedCombatActionsForCombat(G);
  // Often there is nothing to choose, so say what the Shield Generator did (#940).
  const shieldDraw = shieldGeneratorDrawForCombat(G);

  // Current decision (if any) and which side owns it.
  const pc = G.pendingChoice;
  const decisionSide: Side | null =
    pc?.kind === 'CombatAttackerTactics' ? pc.side :
    pc?.kind === 'CombatDefenderTactics' ? pc.side :
    pc?.kind === 'CombatAssignDamage'    ? pc.side :
    pc?.kind === 'CinematicTargetPick'   ? pc.side :
    pc?.kind === 'CinematicDestroyPick'  ? pc.side :
    pc?.kind === 'YodaReroll'            ? pc.side :
    pc?.kind === 'R2D2Flip'              ? pc.side :
    pc?.kind === 'OneInAMillionOffer'    ? pc.side :
    pc?.kind === 'SpecialDieSpend'       ? pc.side :
    pc?.kind === 'CombatStartActionCards' ? pc.side :
    pc?.kind === 'MoreDangerousTheaterPick' ? pc.side :
    pc?.kind === 'MoreDangerousRetrievePick' ? pc.side :
    pc?.kind === 'FullyOperationalTargetPick' ? pc.side :
    pc?.kind === 'BazesLoyaltyTarget'    ? pc.side :
    pc?.kind === 'TargetTheGeneratorPick' ? pc.side :
    pc?.kind === 'ReadyForActionLeaderPick' ? pc.side :
    pc?.kind === 'CombatAddLeaderPick'   ? pc.side :
    pc?.kind === 'CinematicTacticSelect' ? pc.side :
    pc?.kind === 'RogueOneChoice'        ? pc.side :
    pc?.kind === 'ConfrontationLeaderPick' ? pc.side :
    pc?.kind === 'TractorBeamCapturePick' ? pc.side :
    pc?.kind === 'CinematicReroll'       ? pc.side :
    pc?.kind === 'CinematicHeal'         ? pc.side :
    pc?.kind === 'CinematicDeferredHeal' ? pc.side :
    pc?.kind === 'RetreatDecision'       ? pc.side :
    // Online, the opponent's decision arrives without its contents (redact.ts).
    pc?.kind === 'OpponentChoice'        ? pc.side : null;
  const isHumanDecision = decisionSide === humanSide;
  // Phone-only fold for the decision panel. Remembered per decision, so the
  // next question always opens unfolded and can't be missed.
  const small = useMedia(SMALL_QUERY);
  const [foldedFor, setFoldedFor] = useState<string | null>(null);
  const decisionKey = `${pc?.kind}:${decisionSide}:${c?.round}:${G.turnLog.length}`;
  const folded = small && foldedFor === decisionKey;
  // Online, the opponent is a remote human (or a SERVER-driven AI seat) — either
  // way the client doesn't run the AI, so the "resume AI" affordance is
  // single-player-only. Online we just show a neutral "waiting for opponent".
  const waitingForOpponent = decisionSide !== null && !isHumanDecision;
  // Belt-and-suspenders to the render guard in PlayTab: once the game is over the
  // AI owes nothing, so never show/drive a "Waiting for AI…" state (#533 — a card
  // that removes the base's last defender ends the game mid-combat with the
  // pending choice still set).
  const waitingForAI = !online && !G.isGameOver && waitingForOpponent;

  // Self-healing AI driver: any time this component renders and the AI owes
  // a combat decision, step the AI synchronously and notify the parent to
  // re-render. The parent's runAILoop already does this on every refresh()
  // call, but in some edge cases (specifically: when a human's submit
  // posts a follow-up AI-owed choice, then setTick batches the re-render
  // before runAILoop's read of gameRef.current sees the latest state)
  // it can be missed. Adding a render-driven retry guarantees we never
  // freeze on an AI-owed choice as long as CombatBoardLive is mounted.
  const aiSide: Side = humanSide === 'Rebel' ? 'Empire' : 'Rebel';
  // Fingerprint includes pc.side so transitions Empire→Rebel within the
  // same kind (e.g. start-of-combat handoff) retrigger. Resets on any
  // pendingCombat change too.
  const fp = `${pc?.kind ?? '-'}:${(pc as { side?: string } | undefined)?.side ?? '-'}:${c.round}:${(pc as { theater?: string } | undefined)?.theater ?? ''}`;
  const lastStepRef = useRef<string>('');
  const [aiFailure, setAiFailure] = useState<string | null>(null);
  useEffect(() => {
    if (online) return; // online: the opponent is a remote human, not local AI.
    if (!waitingForAI || decisionSide !== aiSide) return;
    if (G.missionReports && G.missionReports.length > 0) return;
    if (lastStepRef.current === fp) return;
    lastStepRef.current = fp;
    try {
      const did = aiStepOnce(G, aiSide);
      if (did) {
        setAiFailure(null);
        onPersist();
      } else {
        const msg = `aiStepOnce returned false for ${pc?.kind} side=${(pc as { side?: string } | undefined)?.side} round=${c.round}`;
        console.warn('[CombatBoardLive]', msg, { pc });
        setAiFailure(msg);
      }
    } catch (e) {
      console.error('[CombatBoardLive] aiStepOnce threw', e);
      setAiFailure(`aiStepOnce threw: ${(e as Error)?.message ?? String(e)}`);
    }
  }, [fp]);

  /** Step AI manual kick — resets the dedup fingerprint so it actually retries,
   *  then calls onPersist to trigger the parent's runAILoop. */
  const kickAI = () => {
    lastStepRef.current = '';
    setAiFailure(null);
    onPersist();
  };

  // Belt-and-suspenders auto-recovery (issue #75): if the AI still owes a
  // combat decision a beat after render — e.g. the fp-keyed effect above
  // missed a transient, or the AI choice arrived before the parent's runAILoop
  // read the latest state — auto-kick once so the player never lands on a
  // silent "Waiting for AI…" with no progress. Cleared the moment the choice
  // resolves (fp changes → component re-renders → timeout cancelled).
  useEffect(() => {
    if (!waitingForAI || decisionSide !== aiSide) return;
    const t = setTimeout(() => { lastStepRef.current = ''; onPersist(); }, 700);
    return () => clearTimeout(t);
  }, [fp]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Emergency: assign damage on the AI's behalf by picking weakest-first. Used
   *  when the AI returns false and we'd otherwise be soft-locked. */
  const forceAssignDamage = () => {
    if (!pc || pc.kind !== 'CombatAssignDamage') return;
    const ss = G.map.systems[pc.systemId] ?? G.map.rebelBaseSpace;
    const tierRank: Record<string, number> = { triangle: 0, circle: 1, square: 2 };
    const assigned = new Map<string, number>();
    const sourceFirstTarget = new Map<string, string>();
    const sourceTargets = new Map<string, Set<string>>();
    const out: (string | null)[] = [];
    for (let i = 0; i < pc.hits.length; i++) {
      const src = pc.hits[i].source;
      const isTakeItDown = src && src.includes('take-it-down');
      const isOnslaught = src && src.includes('onslaught');
      let best: { id: string; remaining: number; tier: number } | null = null;
      for (const tid of pc.targetsByHit[i]) {
        if (isTakeItDown && sourceFirstTarget.has(src) && tid !== sourceFirstTarget.get(src)) continue;
        if (isOnslaught && sourceTargets.get(src)?.has(tid)) continue;
        const u = ss?.units.find((x: UnitInstance) => x.instanceId === tid);
        if (!u) continue;
        const t = G.catalog.unitTypes[u.typeId];
        if (!t) continue;
        const queued = assigned.get(tid) ?? 0;
        const remaining = (t.health.value ?? 1) - (u.damage ?? 0) - queued;
        if (remaining <= 0) continue;
        const tier = tierRank[t.tier ?? 'square'] ?? 9;
        if (!best || remaining < best.remaining || (remaining === best.remaining && tier < best.tier)) {
          best = { id: tid, remaining, tier };
        }
      }
      if (best) {
        out.push(best.id);
        assigned.set(best.id, (assigned.get(best.id) ?? 0) + 1);
        if (src) {
          if (!sourceFirstTarget.has(src)) sourceFirstTarget.set(src, best.id);
          if (!sourceTargets.has(src)) sourceTargets.set(src, new Set());
          sourceTargets.get(src)!.add(best.id);
        }
      } else out.push(null);
    }
    const r = combat.resolveCombatAssignDamage(G, out);
    if (!r.ok) alert(`Force-assign failed: ${r.reason}\nassignments=${JSON.stringify(out)}`);
    setAiFailure(null);
    lastStepRef.current = '';
    onPersist();
  };

  // Dice rolled by the in-flight attack (if any) — shown in the active theater.
  const dice: DieResult[] | null = c.pendingAttack?.dice ?? null;
  // Results a "Prevent N red/black hits" tactic card struck off this roll —
  // rendered as crossed-out ghosts so they don't just vanish (#698).
  const preventedDice: DieResult[] | null = c.pendingAttack?.cinematicPreventedDice ?? null;
  const activeTheater: Theater | null = c.pendingAttack?.theater ?? c.activeTheater ?? null;

  // ============================================================
  // Damage-assignment state (lifted out of AssignDamagePanel so it
  // can be shared with the per-unit click targets on the board).
  // ============================================================
  const damageChoice = (pc?.kind === 'CombatAssignDamage' && isHumanDecision) ? pc : null;
  const damageChoiceKey = damageChoice
    ? `${damageChoice.systemId}:${damageChoice.theater}:${damageChoice.hits.length}:${damageChoice.hits.map((h) => `${h.face}-${h.color ?? 'x'}-${h.source ?? ''}`).join(',')}`
    : null;
  const [assignments, setAssignments] = useState<(string | null)[]>([]);
  const [selectedHitIdx, setSelectedHitIdx] = useState<number | null>(null);
  const lastChoiceKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (damageChoice && damageChoiceKey !== lastChoiceKeyRef.current) {
      lastChoiceKeyRef.current = damageChoiceKey;
      // Pre-fill with the weakest-target-first heuristic so the human can
      // either accept defaults via Submit or click to override.
      const ss = G.map.systems[damageChoice.systemId] ?? G.map.rebelBaseSpace;
      const tierRank: Record<string, number> = { triangle: 0, circle: 1, square: 2 };
      const queued = new Map<string, number>();
      const sourceFirstTarget = new Map<string, string>();
      const sourceTargets = new Map<string, Set<string>>();
      const init: (string | null)[] = damageChoice.hits.map((h, i) => {
        const src = h.source;
        const isTakeItDown = src && src.includes('take-it-down');
        const isOnslaught = src && src.includes('onslaught');
        const targets = damageChoice.targetsByHit[i];
        let best: { id: string; remaining: number; tier: number } | null = null;
        for (const tid of targets) {
          if (isTakeItDown && sourceFirstTarget.has(src!) && tid !== sourceFirstTarget.get(src!)) continue;
          if (isOnslaught && sourceTargets.get(src!)?.has(tid)) continue;
          const u = ss?.units.find((x: UnitInstance) => x.instanceId === tid);
          if (!u) continue;
          const t = G.catalog.unitTypes[u.typeId];
          if (!t) continue;
          const qd = queued.get(tid) ?? 0;
          const remaining = (t.health.value ?? 1) - (u.damage ?? 0) - qd;
          if (remaining <= 0) continue;
          const tier = tierRank[t.tier ?? 'square'] ?? 9;
          if (!best || remaining < best.remaining || (remaining === best.remaining && tier < best.tier)) {
            best = { id: tid, remaining, tier };
          }
        }
        if (best) {
          queued.set(best.id, (queued.get(best.id) ?? 0) + 1);
          if (src) {
            if (!sourceFirstTarget.has(src)) sourceFirstTarget.set(src, best.id);
            if (!sourceTargets.has(src)) sourceTargets.set(src, new Set());
            sourceTargets.get(src)!.add(best.id);
          }
          return best.id;
        }
        return null;
      });
      // Spare hits go on units already due to die: blocks come off afterwards.
      const filled = _combat.completeAssignments(G, damageChoice, init);
      setAssignments(filled);
      // Select the first die with no auto-assignment so the user can fix
      // the gaps; if everything auto-filled, leave nothing selected.
      const firstNull = filled.findIndex((a, i) => a === null && damageChoice.targetsByHit[i].length > 0);
      setSelectedHitIdx(firstNull >= 0 ? firstNull : null);
    }
    if (!damageChoice && lastChoiceKeyRef.current !== null) {
      lastChoiceKeyRef.current = null;
      setAssignments([]);
      setSelectedHitIdx(null);
    }
  }, [damageChoiceKey]);

  /** Click handler for a unit on the board during damage assignment. Assigns
   *  the currently selected die's hit to that unit, then auto-advances the
   *  selection to the next unassigned die (if any). */
  const onAssignUnitClick = (unitInstanceId: string) => {
    if (!damageChoice || selectedHitIdx === null) return;
    if (!damageChoice.targetsByHit[selectedHitIdx]?.includes(unitInstanceId)) return;
    setAssignments((prev) => {
      const next = [...prev];
      next[selectedHitIdx] = unitInstanceId;
      return next;
    });
    // Auto-advance: find next die with no assignment, wrapping around.
    const n = damageChoice.hits.length;
    let nextIdx: number | null = null;
    for (let off = 1; off <= n; off++) {
      const j: number = (selectedHitIdx + off) % n;
      if (j === selectedHitIdx) break;
      // Skip dice with no legal targets.
      if (damageChoice.targetsByHit[j].length === 0) continue;
      // Skip already-assigned dice — but only if the wrap hasn't completed.
      if (j !== selectedHitIdx && assignments[j] !== null && off < n) continue;
      nextIdx = j;
      break;
    }
    setSelectedHitIdx(nextIdx);
  };

  const submitDamage = () => {
    if (!damageChoice) return;
    const r = combat.resolveCombatAssignDamage(G, assignments);
    if (!r.ok) {
      alert(`Cannot resolve: ${r.reason}`);
      return;
    }
    onPersist();
  };

  /** Per-side per-theater click-target bundle. The clickable units belong to
   *  the side BEING HIT — i.e. the opponent of the side currently assigning
   *  damage (the roller), NOT always the combat's defender. On a counter-
   *  attack the combat-defender is the one rolling, so the units to click
   *  belong to the combat-attacker; keying this to the static `defender`
   *  left those units unclickable and damage unassignable. (Issue #54.) */
  const damageAssignBundle = damageChoice ? {
    defenderSide: (damageChoice.side === 'Rebel' ? 'Empire' : 'Rebel') as Side,
    theater: damageChoice.theater,
    selectedHitIdx,
    legalUnitIds: (selectedHitIdx === null
      ? new Set<string>()
      : new Set(damageChoice.targetsByHit[selectedHitIdx] ?? [])),
    assignedCountByUnit: ((): Map<string, number> => {
      const m = new Map<string, number>();
      for (const uid of assignments) if (uid) m.set(uid, (m.get(uid) ?? 0) + 1);
      return m;
    })(),
    onUnitClick: onAssignUnitClick,
  } : null;

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.92)',
      display: 'flex', flexDirection: 'column', zIndex: 2000,
      padding: 16, color: '#e8e8ea',
      // The board is a fixed, viewport-sized box, so anything taller than the
      // screen is simply unreachable — the page behind it can't be scrolled.
      // On a phone the tactic-card picker is exactly that tall (#699).
      overflowY: 'auto', WebkitOverflowScrolling: 'touch',
    }}>
      <Header
        systemName={systemName}
        attacker={attacker}
        defender={defender}
        round={c.round}
        humanSide={humanSide}
        onReportProblem={onReportProblem}
        onShowDiceKey={onShowDiceKey}
        onShowTacticKey={onShowTacticKey}
        trigger={triggerSummary}
      />

      <TacticHandsBar
        G={G}
        humanSide={humanSide}
        attacker={attacker}
        defender={defender}
        attackerHand={c.attackerHand}
        defenderHand={c.defenderHand}
        faceupSide={c.flags?.goodIntelActive ? 'Rebel' : null}
      />

      <PlayedTactics G={G} lines={tacticLines(G, playedTactics)} round={c.round} />

      {c.flags?.allUnitsMinusOneHealthApplied && (
        <div style={{ margin: '6px 0', padding: '5px 10px', border: '1px solid #6b5a1e', borderRadius: 4,
          color: '#ffd54a', fontSize: 12, lineHeight: 1.4 }}>
          <b>Point-Blank Assault:</b> every unit in this system, on both sides, has 1 less health
          until this combat ends (never below 1). It can't be healed back.
        </div>
      )}

      {shieldDraw && (
        <div style={{ marginTop: 6, fontSize: 12 }}>
          <span style={{ color: '#888' }}>Shield Generator:</span>{' '}
          {shieldDraw.cards.length > 0
            ? <>the Rebel took back {shieldDraw.cards.map((id, i) => (
              <span key={id}>{i > 0 && ', '}<CardHover G={G} cardId={id}>{G.catalog.tactics[id]?.name ?? id}</CardHover></span>
            ))} this round</>
            : <>the Rebel drew {shieldDraw.count} ground tactic {shieldDraw.count === 1 ? 'card' : 'cards'} this round</>}
        </div>
      )}

      {playedActions.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
          <span style={{ color: '#888' }}>Action cards played:</span>
          {playedActions.map((p, i) => (
            <span key={i} style={{
              background: '#0c0d10', border: `1px solid ${SIDE_COLOR[p.side]}88`,
              borderRadius: 3, padding: '2px 6px',
            }}>
              <span style={{ color: SIDE_COLOR[p.side], fontWeight: 700, marginRight: 4 }}>{p.side}</span>
              <CardHover G={G} cardId={p.card}>
                {G.catalog.actions[p.card]?.name ?? p.card}
              </CardHover>
              {p.destroyed.length > 0 && (
                <span style={{ color: '#9a9a9e', fontSize: 11, marginLeft: 5 }}>
                  (destroyed {p.destroyed.map((t) => G.catalog.unitTypes[t]?.name ?? t).join(', ')} before the dice were rolled)
                </span>
              )}
            </span>
          ))}
        </div>
      )}

      {/* Hits the game assigned by itself because each had only one legal
          target (#818: a lone red hit landed on the only red-health unit, an
          Airspeeder, with no prompt, and the player thought it vanished). */}
      {(() => {
        const auto = (c.report?.rounds ?? []).flatMap((r) => r.attacks
          .filter((a) => (a.autoAssigned?.length ?? 0) > 0)
          .map((a) => ({ round: r.round, side: a.side, theater: a.theater, targets: a.autoAssigned! })));
        if (auto.length === 0) return null;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
            <span style={{ color: '#888' }} title="Each of these hits had only one unit it could legally damage, so the game assigned it without asking.">
              Hits assigned automatically:
            </span>
            {auto.map((a, i) => (
              <span key={i} style={{
                background: '#0c0d10', border: `1px solid ${SIDE_COLOR[a.side]}88`,
                borderRadius: 3, padding: '2px 6px',
              }}>
                <span style={{ color: '#9a9a9e', marginRight: 4 }}>R{a.round} {a.theater}</span>
                <span style={{ color: SIDE_COLOR[a.side], fontWeight: 700, marginRight: 4 }}>{a.side}</span>
                → {a.targets.map((t) => G.catalog.unitTypes[t.typeId]?.name ?? t.typeId).join(', ')}
                <span style={{ color: '#9a9a9e', fontSize: 11, marginLeft: 5 }}>({a.targets.length === 1 ? 'the only unit it could damage' : 'the only units it could damage'})</span>
              </span>
            ))}
          </div>
        );
      })()}

      {/* Running tally of units destroyed in this battle (Foggy Leggy request). */}
      {(c.removed?.length ?? 0) > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
          <span style={{ color: '#888' }}>Units removed:</span>
          {(['Rebel', 'Empire'] as const).map((s) => {
            const lost = (c.removed ?? []).filter((r) => r.side === s);
            if (lost.length === 0) return null;
            const counts = new Map<string, number>();
            for (const r of lost) counts.set(r.typeId, (counts.get(r.typeId) ?? 0) + 1);
            return (
              <span key={s} style={{
                background: '#0c0d10', border: `1px solid ${SIDE_COLOR[s]}88`,
                borderRadius: 3, padding: '2px 6px',
              }}>
                <span style={{ color: SIDE_COLOR[s], fontWeight: 700, marginRight: 4 }}>{s}</span>
                {[...counts].map(([tid, n], i) => (
                  <span key={tid} style={{ marginLeft: i ? 8 : 0, color: '#cbb' }}>
                    {n}× {G.catalog.unitTypes[tid]?.name ?? tid}
                  </span>
                ))}
              </span>
            );
          })}
        </div>
      )}

      {/* Each theater is as tall as its units need and never shrinks; when the
          two together are taller than the screen, the whole board scrolls (the
          outer box above). A scroll box inside each theater left both cramped
          and nested one scrolling area inside another (#887). */}
      <div style={{ flex: '1 0 auto', display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
        <TheaterPanel
          G={G} c={c} theater="space" humanSide={humanSide}
          attacker={attacker} defender={defender}
          dice={activeTheater === 'space' ? dice : null}
          prevented={activeTheater === 'space' ? preventedDice : null}
          rolling={activeTheater === 'space' ? c.pendingAttack?.side ?? null : null}
          damageAssign={damageAssignBundle?.theater === 'space' ? damageAssignBundle : null}
        />
        <TheaterPanel
          G={G} c={c} theater="ground" humanSide={humanSide}
          attacker={attacker} defender={defender}
          dice={activeTheater === 'ground' ? dice : null}
          prevented={activeTheater === 'ground' ? preventedDice : null}
          rolling={activeTheater === 'ground' ? c.pendingAttack?.side ?? null : null}
          damageAssign={damageAssignBundle?.theater === 'ground' ? damageAssignBundle : null}
        />
      </div>

      {/* Decision strip — bottom row. Never allowed to be squeezed by the
          theaters above it, and scrolls internally when its content (the
          advanced-tactic card picker, mainly) is taller than the screen. */}
      <div style={{
        marginTop: 12, padding: 14, background: '#15171c', borderRadius: 6,
        border: `2px solid ${decisionSide ? SIDE_COLOR[decisionSide] : '#3a3d44'}`,
        minHeight: folded ? 0 : 110,
        flexShrink: 0, maxHeight: small ? '60dvh' : '65dvh',
        // Pinned to the bottom of the screen while the theaters scroll behind
        // it, so the current decision is never below the fold (#887).
        position: 'sticky', bottom: 0, zIndex: 5,
        overflowY: 'auto', WebkitOverflowScrolling: 'touch',
      }}>
        {/* Phone: this panel can cover most of the battle, so let the player
            fold it away to look at the units, then bring it back (#930). */}
        {small && (
          <div style={{
            position: 'sticky', top: -14, zIndex: 1, background: '#15171c',
            margin: '-14px -14px 0', padding: '8px 14px',
          }}>
            <button
              onClick={() => setFoldedFor(folded ? null : decisionKey)}
              style={{
                width: '100%', padding: '8px 12px', fontSize: 13, fontWeight: 700, cursor: 'pointer',
                background: '#1a2230', color: '#cfe0ff', border: '1px solid #3a4a6a', borderRadius: 4,
              }}
            >
              {folded ? '▲ Back to your choice' : '▼ Hide this to see the units'}
            </button>
          </div>
        )}
        <div style={{ display: folded ? 'none' : 'block' }}>
        {waitingForAI && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ color: '#888', fontStyle: 'italic' }}>
                Waiting for {decisionSide} (AI) to choose… (continues automatically)
              </div>
              <button
                className="tab-button active"
                onClick={kickAI}
                title="If the combat doesn't continue on its own, click to resume the AI."
                style={{ fontWeight: 700 }}
              >
                ▶ Continue (resume AI)
              </button>
              {pc?.kind === 'CombatAssignDamage' && (
                <button
                  className="tab-button"
                  onClick={forceAssignDamage}
                  title="Bypass the AI: pick weakest-target damage assignment directly."
                  style={{ borderColor: '#c4423a' }}
                >
                  Force-resolve damage
                </button>
              )}
            </div>
            {aiFailure && (
              <div style={{ color: '#ff8a80', fontSize: 11, fontFamily: 'monospace' }}>
                ⚠ {aiFailure}
              </div>
            )}
          </div>
        )}
        {online && waitingForOpponent && (
          <div style={{ color: '#e0b84f', fontStyle: 'italic' }}>
            Waiting for the {decisionSide} player to {pc?.kind === 'OpponentChoice' ? pc.waitingFor : 'make a battle decision'}…
          </div>
        )}
        {pc?.kind === 'CombatAttackerTactics' && isHumanDecision && (
          <AttackerTacticsPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CombatDefenderTactics' && isHumanDecision && (
          <DefenderTacticsPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CombatAssignDamage' && isHumanDecision && (
          <AssignDamagePanel
            G={G} choice={pc} c={c}
            assignments={assignments}
            selectedHitIdx={selectedHitIdx}
            setSelectedHitIdx={setSelectedHitIdx}
            setAssignments={setAssignments}
            onSubmit={submitDamage}
          />
        )}
        {pc?.kind === 'YodaReroll' && pc.context === 'combat' && isHumanDecision && (
          <YodaRerollPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'R2D2Flip' && pc.context === 'combat' && isHumanDecision && (
          <R2D2FlipPanel G={G} choice={pc} c={c} onPersist={onPersist} />
        )}
        {pc?.kind === 'OneInAMillionOffer' && pc.context === 'combat' && isHumanDecision && (
          <OneInAMillionPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'SpecialDieSpend' && isHumanDecision && (
          <SpecialDieSpendPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CombatStartActionCards' && isHumanDecision && (
          <StartOfCombatPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'MoreDangerousTheaterPick' && isHumanDecision && (
          <MoreDangerousTheaterPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'MoreDangerousRetrievePick' && isHumanDecision && (
          <MoreDangerousRetrievePanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'FullyOperationalTargetPick' && isHumanDecision && (
          <FullyOperationalPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'TargetTheGeneratorPick' && isHumanDecision && (
          <TargetTheGeneratorPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'BazesLoyaltyTarget' && isHumanDecision && (
          <BazesLoyaltyPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicTargetPick' && isHumanDecision && (
          <CinematicTargetPickPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicDestroyPick' && isHumanDecision && (
          <CinematicDestroyPickPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'ReadyForActionLeaderPick' && isHumanDecision && (
          <ReadyForActionPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CombatAddLeaderPick' && isHumanDecision && (
          <CombatAddLeaderPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicTacticSelect' && isHumanDecision && (
          <CinematicTacticSelectPanel key={`${pc.round}:${pc.theater}:${!!pc.extra}`} G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'RogueOneChoice' && isHumanDecision && (
          <RogueOneChoicePanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'ConfrontationLeaderPick' && isHumanDecision && (
          <ConfrontationLeaderPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'TractorBeamCapturePick' && isHumanDecision && (
          <TractorBeamCapturePanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicReroll' && isHumanDecision && (
          <CinematicRerollPanel key={`${c.round}:${pc.theater}:${pc.faces.join()}`} G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicHeal' && isHumanDecision && (
          <CinematicHealPanel key={`${c.round}:${pc.theater}`} G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'CinematicDeferredHeal' && isHumanDecision && (
          <CinematicDeferredHealPanel key={`${c.round}:${pc.theater}`} G={G} choice={pc} onPersist={onPersist} />
        )}
        {pc?.kind === 'RetreatDecision' && isHumanDecision && (
          <RetreatPanel G={G} choice={pc} onPersist={onPersist} />
        )}
        {/* Why the retreat option never appeared for you. Without this a player
            who legally cannot retreat just sees the button never show up and
            reasonably reads it as a bug (#703). */}
        {pc?.kind !== 'RetreatDecision' && c.retreatBlockedReason?.[humanSide] && (
          <div style={{
            marginTop: 8, padding: '6px 10px', borderRadius: 4,
            border: '1px solid #5a4a2a', background: '#241d10',
            color: '#c8b483', fontSize: 12,
          }}>
            <strong style={{ color: '#e0c98a' }}>No retreat available.</strong>{' '}
            {c.retreatBlockedReason[humanSide]}
          </div>
        )}
        {/* Always-visible diagnostic line so the player can see what state
            the combat is in even if no panel renders for it. */}
        <div style={{ fontSize: 10, color: '#555', marginTop: 6, fontFamily: 'monospace' }}>
          state: pc={pc?.kind ?? 'none'} side={(pc as { side?: string } | undefined)?.side ?? '-'} round={c.round} you={humanSide} ai-owns={waitingForAI ? 'yes' : 'no'}
        </div>
        {!pc && (
          <div style={{ color: '#666', fontStyle: 'italic' }}>
            Resolving — combat will pause here on the next decision.
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

/** Tactic cards played in this battle: this round's written out in full, one
 *  line each (#944), earlier rounds' as small tags. */
function PlayedTactics({ G, lines, round }: { G: GameState; lines: TacticLine[]; round: number }) {
  const now = lines.filter((l) => l.round === round);
  const earlier = lines.filter((l) => l.round !== round);
  const cardName = (l: TacticLine) => (
    <CardHover G={G} cardId={l.card}>{G.catalog.tactics[l.card]?.name ?? l.card}</CardHover>
  );
  return (
    <>
      {now.length > 0 && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 12, color: '#888' }}>Tactic cards this round</div>
          {now.map((l, i) => (
            <div key={i} style={{
              background: '#0c0d10', borderLeft: `4px solid ${SIDE_COLOR[l.side]}`,
              borderRadius: 3, padding: '6px 10px', fontSize: 14, lineHeight: 1.35,
            }}>
              <span style={{ color: SIDE_COLOR[l.side], fontWeight: 700 }}>{l.side}</span> played{' '}
              <b>{cardName(l)}</b>
              {l.theater && <span style={{ color: '#9a9a9e', fontSize: 12 }}> ({l.theater})</span>}:{' '}
              <span style={{ color: l.fizzled ? '#e0a08a' : '#e8e8ea' }}>{l.text}</span>
            </div>
          ))}
        </div>
      )}
      {earlier.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
          <span style={{ color: '#888' }}>Tactics played earlier:</span>
          {earlier.map((l, i) => (
            <span key={i} style={{
              background: '#0c0d10', border: `1px solid ${SIDE_COLOR[l.side]}88`,
              borderRadius: 3, padding: '2px 6px',
            }}>
              <span style={{ color: SIDE_COLOR[l.side], fontWeight: 700, marginRight: 4 }}>{l.side}</span>
              {cardName(l)}
              <span style={{ color: '#9a9a9e', fontSize: 11, marginLeft: 5 }}>({l.text})</span>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/** Strip showing each side's combat tactic-card hand. The human side sees
 *  their cards (with hover-preview of art + rules text). The AI side sees
 *  only the count — opponent's hand is private per RAW.
 *
 *  `faceupSide` overrides that privacy for one side: Good Intel's base-game
 *  clause is "Rebel player must keep tactic cards faceup", which used to be
 *  logged as a no-op, so the Empire paid for the card and saw nothing (#621). */
function TacticHandsBar({
  G, humanSide, attacker, defender, attackerHand, defenderHand, faceupSide,
}: {
  G: GameState;
  humanSide: Side;
  attacker: Side;
  defender: Side;
  attackerHand: string[];
  defenderHand: string[];
  faceupSide?: Side | null;
}) {
  const narrow = useNarrow();
  const handFor = (side: Side) => (side === attacker ? attackerHand : defenderHand);
  const renderSide = (side: Side) => {
    const hand = handFor(side);
    const faceup = side === faceupSide;
    const isHuman = side === humanSide || faceup;
    const color = SIDE_COLOR[side];
    if (isHuman) {
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ color, fontWeight: 700, fontSize: 12 }}>
            {side} tactic cards ({hand.length}):
          </span>
          {faceup && side !== humanSide && (
            <span style={{ color: '#8fd0ff', fontSize: 11, fontStyle: 'italic' }}>
              (faceup — Good Intel)
            </span>
          )}
          {hand.length === 0 && (
            <span style={{ color: '#666', fontStyle: 'italic', fontSize: 11 }}>(none)</span>
          )}
          {hand.map((cid, i) => {
            const card = G.catalog.tactics[cid];
            const label = card?.name ?? cid;
            const theater = card?.theater;
            const dot = theater === 'space' ? '◇' : theater === 'ground' ? '■' : '·';
            return (
              <span key={`${cid}-${i}`} style={{
                background: '#0c0d10', border: `1px solid ${color}88`,
                borderRadius: 3, padding: '2px 6px', fontSize: 11,
              }}>
                <CardHover G={G} cardId={cid}>
                  <span style={{ color: '#aaa', marginRight: 4 }}>{dot}</span>
                  {label}
                </CardHover>
              </span>
            );
          })}
        </div>
      );
    }
    // Opponent: count only, no hover preview.
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ color, fontWeight: 700, fontSize: 12 }}>
          {side} tactic cards:
        </span>
        <span style={{
          background: '#0c0d10', border: `1px solid ${color}88`,
          borderRadius: 3, padding: '2px 8px', fontSize: 11, fontWeight: 700, color: '#fff',
        }}>
          {hand.length}
        </span>
        <span style={{ color: '#666', fontStyle: 'italic', fontSize: 11 }}>
          (hidden — opponent's hand)
        </span>
      </div>
    );
  };
  return (
    <div style={{
      display: 'flex', justifyContent: 'space-between',
      flexDirection: narrow ? 'column' : 'row', alignItems: narrow ? 'flex-start' : 'center',
      gap: narrow ? 8 : 24, padding: '8px 12px', marginTop: 8,
      background: '#15171c', borderRadius: 4, border: '1px solid #2a2d34',
    }}>
      {renderSide(attacker)}
      {renderSide(defender)}
    </div>
  );
}

function Header({ systemName, attacker, defender, round, humanSide, onReportProblem, onShowDiceKey, onShowTacticKey, trigger }: {
  systemName: string; attacker: Side; defender: Side; round: number; humanSide: Side;
  onReportProblem?: () => void; onShowDiceKey?: () => void; onShowTacticKey?: () => void; trigger?: string | null;
}) {
  const narrow = useNarrow();
  return (
    <>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: narrow ? '6px 12px' : 16, flexWrap: 'wrap',
      // Phone: the "Peek board" button floats over this corner.
      paddingTop: narrow ? 36 : 0 }}>
      <h2 style={{ margin: 0, fontSize: 20, color: '#ffd54a' }}>Combat at {systemName}</h2>
      <div style={{ fontSize: 13, color: '#aaa' }}>
        <span style={{ color: SIDE_COLOR[attacker], fontWeight: 700 }}>{attacker}</span>
        {' '}attacks{' '}
        <span style={{ color: SIDE_COLOR[defender], fontWeight: 700 }}>{defender}</span>
      </div>
      <div style={{ marginLeft: narrow ? 0 : 'auto', fontSize: 13, color: '#aaa', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: narrow ? 8 : 12 }}>
        <span>
          You are <span style={{ color: SIDE_COLOR[humanSide], fontWeight: 700 }}>{humanSide}</span>
          {' · '}Round {round}
        </span>
        {onShowDiceKey && (
          <button onClick={onShowDiceKey} title="What each die face means + odds"
            style={{ background: '#1a2230', color: '#9fb3d9', border: '1px solid #3a4a6a',
              padding: '4px 10px', borderRadius: 3, cursor: 'pointer', fontSize: 12 }}>
            dice key
          </button>
        )}
        {onShowTacticKey && (
          <button onClick={onShowTacticKey} title="Every tactic card + how the decks work"
            style={{ background: '#241f17', color: '#d9c79f', border: '1px solid #5a4a2a',
              padding: '4px 10px', borderRadius: 3, cursor: 'pointer', fontSize: 12 }}>
            tactic key
          </button>
        )}
        {onReportProblem && (
          <button
            onClick={onReportProblem}
            title="Report a stuck combat or other problem. The current game state (incl. mid-combat) gets attached to the GitHub issue."
            style={{
              background: '#2a1414', color: '#ff8866',
              border: '1px solid #5a2a2a', padding: '4px 10px', borderRadius: 3,
              cursor: 'pointer', fontSize: 12,
            }}
          >
            Report a problem
          </button>
        )}
      </div>
    </div>
    {trigger && (
      <div style={{ fontSize: 12, color: '#cbc4b0', marginTop: 4, fontStyle: 'italic' }}>
        ⚔ {trigger}
      </div>
    )}
    </>
  );
}

type DamageAssignBundle = {
  defenderSide: Side;
  theater: Theater;
  selectedHitIdx: number | null;
  legalUnitIds: Set<string>;
  assignedCountByUnit: Map<string, number>;
  onUnitClick: (unitInstanceId: string) => void;
};

function TheaterPanel({ G, c, theater, attacker, defender, dice, prevented, rolling, damageAssign, humanSide }: {
  G: GameState; c: NonNullable<GameState['pendingCombat']>;
  theater: Theater; attacker: Side; defender: Side;
  dice: DieResult[] | null; prevented?: DieResult[] | null; rolling: Side | null;
  damageAssign?: DamageAssignBundle | null;
  humanSide: Side;
}) {
  const ss = G.map.systems[c.systemId] ?? G.map.rebelBaseSpace;
  const inTheater = (u: UnitInstance) => {
    const t = G.catalog.unitTypes[u.typeId];
    return t?.theater === theater;
  };
  const attUnits = (ss?.units ?? []).filter((u) => u.side === attacker && inTheater(u));
  const defUnits = (ss?.units ?? []).filter((u) => u.side === defender && inTheater(u));
  const attLeaders = (G[attacker.toLowerCase() as 'rebel' | 'empire'].leadersOnBoard[c.systemId] ?? []);
  const defLeaders = (G[defender.toLowerCase() as 'rebel' | 'empire'].leadersOnBoard[c.systemId] ?? []);
  const empty = attUnits.length === 0 && defUnits.length === 0;
  // Side by side, two sets of damage lanes are wider than a phone, and the
  // attacker's ran off the LEFT edge, where nothing can scroll to them: its
  // undamaged units simply weren't there (#930). Stack them instead.
  const narrow = useNarrow();
  const first = firstToAttack(c, theater);
  const youAttack = attUnits.length > 0 && defUnits.length > 0 ? (first.side === humanSide ? 'first' : 'second') : null;

  return (
    <div style={{
      flex: '1 0 auto', background: '#15171c', borderRadius: 6, border: '1px solid #2a2d34',
      padding: 10, display: 'flex', flexDirection: 'column',
    }}>
      <div style={{ fontSize: 11, color: '#888', textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 6 }}>
        {theater} theater{empty ? ' — (no units)' : ''}
        {youAttack && (
          <span
            title={`The ${first.side} side attacks first here${first.changedByCard ? ', because of a tactic card played this round' : ''}. Damage counts at the end of the step, so units hit by the first attack still get to shoot.`}
            style={{
              marginLeft: 10, padding: '2px 8px', borderRadius: 3, textTransform: 'none', letterSpacing: 0,
              fontSize: 12, fontWeight: 700, color: '#000', background: SIDE_COLOR[first.side],
            }}
          >
            You attack {youAttack}{first.changedByCard ? ' (changed by a card)' : ''}
          </span>
        )}
      </div>
      {/* A big fleet's damage lanes are taller than a share of the screen. The
          panel grows to fit them, so they can't spill over the theater below
          (#884) and need no scroll box of their own (#887). */}
      <div style={{ flex: '1 0 auto', display: 'grid', gridTemplateColumns: narrow ? 'minmax(0, 1fr)' : '1fr auto 1fr', gap: 12, alignItems: 'start' }}>
        <SidePanel
          G={G}
          side={attacker}
          units={attUnits}
          leaderIds={attLeaders}
          align={narrow ? 'left' : 'right'}
          isYou={attacker === humanSide}
          damageAssign={damageAssign && damageAssign.defenderSide === attacker ? damageAssign : null}
        />
        <DicePanel dice={dice} prevented={prevented} side={rolling} humanSide={humanSide} />
        <SidePanel
          G={G}
          side={defender}
          units={defUnits}
          leaderIds={defLeaders}
          align="left"
          isYou={defender === humanSide}
          damageAssign={damageAssign && damageAssign.defenderSide === defender ? damageAssign : null}
        />
      </div>
    </div>
  );
}

/** Per-instance, damage-lane unit panel. Inspired by the OSD BMV Battle Mat
 *  layout (independent implementation): the panel is a row of columns, one
 *  per damage level (0 / 1 / 2 / 3+). Each unit instance sits in the column
 *  matching its current damage. Wounded units visibly slide right as combat
 *  progresses. Squares are color-tinted by the unit's health colour
 *  (red-health vs black-health) so unit-class is legible at a glance. */
function SidePanel({ G, side, units, leaderIds, align, damageAssign, isYou }: {
  G: GameState; side: Side; units: UnitInstance[]; leaderIds: string[]; align: 'left' | 'right';
  damageAssign?: DamageAssignBundle | null;
  isYou?: boolean;
}) {
  const narrow = useNarrow();
  const color = SIDE_COLOR[side];
  // Attack-dice pool this side's units contribute, capped at 5 red / 5 black
  // (rr p.4) and 3 green (RoE rules p.8 — a separate cap that stacks on top of
  // the 5+5). Shown as a caption so the player can see WHERE the dice come
  // from — RAW rolls one shared pool per side, not per-unit dice, so this is
  // the faithful way to surface "which units made these dice".
  // Green was missing from this tally entirely, so RoE units that roll green
  // advertised fewer dice here than they actually rolled (#664).
  let poolRed = 0, poolBlack = 0, poolGreen = 0;
  for (const u of units) {
    const t = G.catalog.unitTypes[u.typeId];
    if (!t) continue;
    poolRed += t.attack.red;
    poolBlack += t.attack.black;
    poolGreen += t.attack.green;
  }
  const cappedRed = Math.min(5, poolRed);
  const cappedBlack = Math.min(5, poolBlack);
  const cappedGreen = Math.min(3, poolGreen);
  const capped = poolRed > 5 || poolBlack > 5 || poolGreen > 3;
  // Find the highest single-unit HP we need to show (decides how many
  // damage lanes to render). Cap at 5 (the SSD's max HP).
  const maxHp = Math.max(1, ...units.map((u) => G.catalog.unitTypes[u.typeId]?.health.value ?? 1));
  const lanes = Math.min(5, maxHp); // 0..maxHp-1 damage shown; >=maxHp dies
  // Bucket each instance into its damage lane (0 = pristine). A unit at or past
  // its OWN health is lethally damaged — in cinematic combat it's "staged",
  // destroyed at end of round but still on the board. It goes in a separate
  // "doomed" lane rather than being clamped into the last damage lane, which
  // previously showed e.g. a 2-HP AT-ST with 2 damage as merely "1 dmg" and
  // hid that it was already dead (players #264/#265).
  const buckets: UnitInstance[][] = Array.from({ length: lanes }, () => []);
  const doomed: UnitInstance[] = [];
  for (const u of units) {
    const t = G.catalog.unitTypes[u.typeId];
    const ownHp = combatHealth(G, u);
    // The Death Star (health.color === null) is invulnerable — it can never be
    // "doomed." Its health.value is 0, which would otherwise trip `damage >=
    // ownHp` (0 >= 0) and wrongly show an untouched Death Star as destroyed (#306).
    if (t?.health.color !== null && realDamage(u) >= ownHp) { doomed.push(u); continue; }
    // Lowered health isn't damage: Point-Blank Assault used to slide a whole
    // untouched fleet into the "1 dmg" lane (#951).
    buckets[Math.min(realDamage(u), lanes - 1)].push(u);
  }
  const cols = lanes + (doomed.length ? 1 : 0);

  return (
    <div style={{
      display: 'flex', flexDirection: 'column',
      alignItems: align === 'right' ? 'flex-end' : 'flex-start',
      gap: 4,
      minWidth: 0,
    }}>
      <div style={{ color, fontSize: 12, fontWeight: 700 }}>
        {side}{isYou ? ' (you)' : ''}
      </div>
      {(cappedRed > 0 || cappedBlack > 0 || cappedGreen > 0) && (
        <div
          title={`All of ${side}'s units roll into ONE shared pool (the rules don't tie individual dice to individual ships). This side's units add ${poolRed} red + ${poolBlack} black${poolGreen > 0 ? ` + ${poolGreen} green` : ''}${capped ? ', capped at 5 red / 5 black / 3 green per attack' : ''}.`}
          style={{ fontSize: 10, color: '#bbb', display: 'flex', alignItems: 'center', gap: 4 }}
        >
          rolls
          {cappedRed > 0 && <span style={{ color: '#e0625a', fontWeight: 700 }}>{cappedRed}🔴</span>}
          {cappedBlack > 0 && <span style={{ color: '#cfcfcf', fontWeight: 700 }}>{cappedBlack}⚫</span>}
          {cappedGreen > 0 && <span style={{ color: '#6fbf73', fontWeight: 700 }}>{cappedGreen}🟢</span>}
          {capped && <span style={{ color: '#888' }}>(cap)</span>}
        </div>
      )}
      {leaderIds.length > 0 && (
        <div style={{ fontSize: 11, color: '#ccc' }}>
          ★ {leaderIds.map((lid) => G.catalog.leaders[lid]?.name ?? lid).join(', ')}
        </div>
      )}
      {units.length === 0 ? (
        <div style={{ color: '#555', fontSize: 11, fontStyle: 'italic' }}>(no units)</div>
      ) : (
        <div style={{
          display: 'grid',
          // Phone: the undamaged lane holds most of the fleet, so give it the room.
          gridTemplateColumns: !narrow ? `repeat(${cols}, minmax(56px, 1fr))`
            : cols === 1 ? 'minmax(0, 1fr)' : `minmax(0, 2.5fr) repeat(${cols - 1}, minmax(0, 1fr))`,
          width: narrow ? '100%' : undefined,
          gap: 4, marginTop: 2,
        }}>
          {/* Lane headers */}
          {buckets.map((_, lane) => (
            <div key={`h-${lane}`} style={{
              fontSize: 9, color: '#666', textAlign: 'center',
              textTransform: 'uppercase', letterSpacing: 0.4,
            }}>
              {lane === 0 ? 'undmg' : `${lane} dmg`}
            </div>
          ))}
          {doomed.length > 0 && (
            <div key="h-doomed" style={{
              fontSize: 9, color: '#e0625a', textAlign: 'center',
              textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 700,
            }}>
              destroyed
            </div>
          )}
          {/* Lane contents — per-instance icons */}
          {buckets.map((bucket, lane) => (
            <div key={`b-${lane}`} style={{
              display: 'flex', flexWrap: 'wrap', gap: 2,
              justifyContent: 'center', alignItems: 'flex-start',
              minHeight: 30,
              background: lane === 0 ? 'transparent' : `rgba(255,80,80,${0.05 * lane})`,
              border: lane === 0 ? '1px dashed #2a2d34' : '1px dashed #4a3333',
              borderRadius: 3, padding: 3,
            }}>
              {bucket.map((u) => {
                const legal = damageAssign?.legalUnitIds.has(u.instanceId) ?? false;
                const assignedCount = damageAssign?.assignedCountByUnit.get(u.instanceId) ?? 0;
                return (
                  <UnitIcon key={u.instanceId} G={G} unit={u}
                    legalTarget={legal}
                    assignedCount={assignedCount}
                    onClick={legal && damageAssign ? () => damageAssign.onUnitClick(u.instanceId) : undefined}
                  />
                );
              })}
            </div>
          ))}
          {doomed.length > 0 && (
            <div key="b-doomed" style={{
              display: 'flex', flexWrap: 'wrap', gap: 2,
              justifyContent: 'center', alignItems: 'flex-start',
              minHeight: 30,
              background: 'rgba(224,98,90,0.18)',
              border: '1px solid #7a2f2a', borderRadius: 3, padding: 3,
              // Lethally damaged — destroyed at end of the combat round.
              opacity: 0.7,
            }} title="Lethally damaged — destroyed at the end of this combat round unless a heal removes the damage first. You can still pile extra damage on it (overdamage) to insure the kill against a heal.">
              {doomed.map((u) => {
                const legal = damageAssign?.legalUnitIds.has(u.instanceId) ?? false;
                const assignedCount = damageAssign?.assignedCountByUnit.get(u.instanceId) ?? 0;
                return (
                  <UnitIcon key={u.instanceId} G={G} unit={u}
                    legalTarget={legal}
                    assignedCount={assignedCount}
                    onClick={legal && damageAssign ? () => damageAssign.onUnitClick(u.instanceId) : undefined}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function UnitIcon({ G, unit, legalTarget, assignedCount, onClick }: {
  G: GameState; unit: UnitInstance;
  legalTarget?: boolean;
  assignedCount?: number;
  onClick?: () => void;
}) {
  const t = G.catalog.unitTypes[unit.typeId];
  const name = t?.name ?? unit.typeId;
  const hc = t?.health.color;
  // Health-color tint: red-health units get a red border, black-health
  // units get a gray border. Death Star (color=null) is unbordered.
  // During damage assignment, legal-target units get a glowing yellow border.
  const border = legalTarget ? '2px solid #ffd54a'
              : hc === 'red' ? '2px solid #c4423a'
              : hc === 'black' ? '2px solid #888'
              : '1px dotted #555';
  // Two-letter abbreviation derived from the type ID (fallback when the unit
  // image isn't available).
  const abbr = (t?.id ?? unit.typeId).split('-').map((s) => s[0]?.toUpperCase()).join('').slice(0, 3);
  // Actual ship/troop picture (player request: pictures, not letters). Falls
  // back to the abbreviation when no art is mapped for this type.
  const imgUrl = unitImageUrl(unit.typeId, UNIT_IMAGE_BASE, getUnitStyle());
  // Rich combat tooltip: attack dice, hp, theater, tier, transport.
  const tooltip = (() => {
    if (!t) return name;
    const hpMax = combatHealth(G, unit);
    const hpNow = hpMax - realDamage(unit);
    const hpColor = t.health.color ?? '—';
    // Green is the RoE third die colour; omit the term entirely for base-game
    // units (attack.green === 0) so their tooltip is unchanged (#664).
    const attack = `Atk: ${t.attack.red}R + ${t.attack.black}B`
      + (t.attack.green ? ` + ${t.attack.green}G` : '');
    const tierLabel = t.tier ?? '?';
    const transport = t.transport.capacity > 0
      ? `Transport ${t.transport.capacity}${t.transport.restriction ? ' (restricted)' : ''}`
      : (t.transport.immobile ? 'Immobile' : '');
    return [
      name,
      `${t.theater} · ${tierLabel}`,
      `HP ${hpNow}/${hpMax} (${hpColor})${unit.healthLoss ? ` · ${unit.healthLoss} less this combat` : ''}`,
      attack,
      transport,
    ].filter(Boolean).join('\n');
  })();
  return (
    <div
      title={tooltip}
      onClick={onClick}
      style={{
        position: 'relative',
        width: 30, height: 30, background: '#0c0d10', border,
        borderRadius: 3, display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 9, fontWeight: 700, color: '#e8e8ea',
        cursor: onClick ? 'pointer' : 'default',
        boxShadow: legalTarget ? '0 0 6px #ffd54a' : undefined,
        overflow: 'hidden',
      }}
    >
      {imgUrl ? (
        <img
          src={imgUrl}
          alt={name}
          draggable={false}
          onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
          style={{ width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }}
        />
      ) : (
        abbr
      )}
      {unit.healthLoss ? (
        <div style={{
          position: 'absolute', bottom: 0, left: 0, padding: '0 2px',
          background: 'rgba(0,0,0,0.8)', color: '#ffd54a', fontSize: 8, fontWeight: 700, lineHeight: 1.2,
        }}>
          −{unit.healthLoss}HP
        </div>
      ) : null}
      {assignedCount && assignedCount > 0 ? (
        <div style={{
          position: 'absolute', top: -6, right: -6,
          minWidth: 14, height: 14, padding: '0 3px',
          background: '#c4423a', color: '#fff',
          fontSize: 9, fontWeight: 700, borderRadius: 7,
          border: '1px solid #000',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          lineHeight: 1,
        }}>
          {assignedCount}
        </div>
      ) : null}
    </div>
  );
}

function DicePanel({ dice, prevented, side, humanSide }: {
  dice: DieResult[] | null; prevented?: DieResult[] | null; side: Side | null; humanSide: Side;
}) {
  const gone = prevented ?? [];
  if ((!dice || dice.length === 0) && gone.length === 0) {
    return <div style={{ alignSelf: 'center', color: '#444', fontSize: 11, fontStyle: 'italic' }}>(no roll yet)</div>;
  }
  dice = dice ?? [];
  const color = side ? SIDE_COLOR[side] : '#888';
  const isYou = side === humanSide;
  // Plain-English tally so the player doesn't have to decode the glyphs.
  const hits = dice.filter((d) => d.face === 'hit').length;
  const direct = dice.filter((d) => d.face === 'direct-hit').length;
  const special = dice.filter((d) => d.face === 'special').length;
  const blanks = dice.filter((d) => d.face === 'blank').length;
  const parts: string[] = [];
  if (hits) parts.push(`${hits} hit${hits === 1 ? '' : 's'}`);
  if (direct) parts.push(`${direct} direct`);
  if (special) parts.push(`${special} special`);
  if (blanks) parts.push(`${blanks} miss${blanks === 1 ? '' : 'es'}`);
  return (
    <div style={{
      alignSelf: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
      padding: '6px 8px', borderRadius: 6,
      border: `1px solid ${color}`, background: `${color}14`,
    }}>
      <div style={{ fontSize: 10, color, fontWeight: 700 }}>
        {isYou ? `YOUR roll (${side})` : `${side}'s roll`}
      </div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'center', maxWidth: 260 }}>
        {dice.map((d, i) => <LabelledDie key={i} d={d} />)}
        {gone.map((d, i) => <LabelledDie key={`p${i}`} d={d} prevented />)}
      </div>
      <div style={{ fontSize: 10, color: '#cbd2da' }}>
        {parts.length ? parts.join(' · ') : 'no results'}
      </div>
      {gone.length > 0 && (
        // #698: the prevented results used to just disappear, which read as a
        // bug ("dice that were hits vanished after my reroll"). Name the cause.
        <div style={{ fontSize: 10, color: '#e8b4b4', textAlign: 'center', maxWidth: 220 }}>
          {gone.length} {gone.length === 1 ? 'result' : 'results'} prevented by{' '}
          {side ? (side === 'Rebel' ? 'the Empire' : 'the Rebels') : 'the opponent'} (crossed out)
        </div>
      )}
    </div>
  );
}

// Combat dice come in three REAL colours: red, black, and green (the RoE die).
// Green is a first-class colour, not a catch-all — match it explicitly so a
// genuinely-unknown colour renders as an obvious magenta rather than silently
// masquerading as a valid green die.
function dieColor(color: DieResult['color']): string {
  switch (color) {
    case 'red': return '#c4423a';
    case 'black': return '#222';
    case 'green': return '#357a3a';
    default: return '#d000d0';
  }
}

const FACE_NAME: Record<DieResult['face'], string> = {
  hit: 'hit', 'direct-hit': 'direct', special: 'special', blank: 'miss',
};
const FACE_COLOR: Record<DieResult['face'], string> = {
  hit: '#fff', 'direct-hit': '#ffb050', special: '#7fd8ff', blank: '#777',
};

/** A die with its result spelled out underneath (#927: the symbols alone didn't
 *  tell a direct hit from a special). */
function LabelledDie({ d, prevented }: { d: DieResult; prevented?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', minWidth: 34, gap: 1 }}>
      <Die d={d} prevented={prevented} />
      <span style={{
        fontSize: 10, lineHeight: 1.1, color: FACE_COLOR[d.face],
        textDecoration: prevented ? 'line-through' : undefined,
      }}>{FACE_NAME[d.face]}</span>
    </span>
  );
}

function Die({ d, prevented }: { d: DieResult; prevented?: boolean }) {
  const bg = dieColor(d.color);
  const face =
    d.face === 'hit' ? '✓' :
    d.face === 'direct-hit' ? '✶' :
    d.face === 'special' ? '◈' : '·';
  const faceColor = FACE_COLOR[d.face];
  return (
    <div
      title={prevented ? `${d.color} ${d.face} — PREVENTED by opponent's tactic card` : `${d.color} ${d.face}`}
      style={{
        position: 'relative',
        width: 22, height: 22, background: bg, borderRadius: 3,
        // A black die on the dark board needs an outline to be seen as a die.
        border: `1px solid ${d.color === 'black' ? '#8a8f99' : '#000'}`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 14, fontWeight: 700, color: faceColor,
        opacity: prevented ? 0.4 : 1,
      }}
    >
      {face}
      {prevented && (
        // Diagonal strike-through: the die still shows the face it rolled, so
        // the player can see it was a real hit that got cancelled.
        <span style={{
          position: 'absolute', inset: 0, pointerEvents: 'none',
          background: 'linear-gradient(to top left, transparent 45%, #ff5c5c 45%, #ff5c5c 55%, transparent 55%)',
        }} />
      )}
    </div>
  );
}

// ---------- Decision panels ----------

function AttackerTacticsPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CombatAttackerTactics' }>;
  onPersist: () => void;
}) {
  const hits = choice.dice.filter((d) => d.face === 'hit' || d.face === 'direct-hit').length;
  const blanks = choice.dice.filter((d) => d.face === 'blank').length;
  const cf = choice.hand.find((cid) => cid.includes('concentrate-fire')) ?? null;
  // Only the FREE damage boost (Critical Hit) belongs in this regular-tactics
  // step. Onslaught / Take It Down have a ★ requirement (requiresSpecial) and
  // are played from the Special Die Spend step, which charges a rolled special
  // — offering them here let a player play them with no special (report #204).
  const damageBoosts = choice.hand.filter((cid) =>
    (cid.includes('take-it-down') || cid.includes('critical-hit') || cid.includes('onslaught'))
    && G.catalog.tactics[cid]?.requiresSpecial !== true
  );
  // No Escape (free space tactic): trap the defending fleet — they can't
  // retreat this round. Only space combat surfaces it (hand is theater-filtered).
  const noEscape = choice.hand.find((cid) => cid.includes('no-escape')) ?? null;
  const [useCF, setUseCF] = useState(false);
  // Concentrate Fire: "Reroll up to 2 of your dice" — the player picks which
  // (#877), by position in choice.dice. Special results aren't offered: one may
  // already have been spent to draw a card. Ticking the card pre-picks up
  // to two that can't do anything: blanks, then hits with no unit to land on (#944).
  const rerollable = (i: number) => choice.dice[i]?.face !== 'special';
  const anyRerollable = choice.dice.some((_, i) => rerollable(i));
  const [cfDice, setCfDice] = useState<number[]>([]);
  const toggleCF = (on: boolean) => {
    setUseCF(on);
    setCfDice(on
      ? (G.pendingCombat?.pendingAttack
        ? rerollSuggestion(G, G.pendingCombat, choice.side, G.pendingCombat.pendingAttack.theater,
          // A special isn't offered here, so never let one take a slot.
          choice.dice.map((d, i) => ({ color: d.color, face: rerollable(i) ? d.face : 'direct-hit' })), 2)
        : choice.dice.map((d, i) => (d.face === 'blank' ? i : -1)).filter((i) => i >= 0).slice(0, 2))
      : []);
  };
  const toggleCfDie = (i: number) => {
    setCfDice((prev) => prev.includes(i) ? prev.filter((x) => x !== i)
      : prev.length >= 2 ? prev : [...prev, i]);
  };
  const [useNE, setUseNE] = useState(false);
  // Selection is by POSITION in `damageBoosts`, not by card id: a hand can hold
  // two copies of the same card (Critical Hit is copies:2), and keying the set
  // by id made one checkbox toggle both — and only ever played one (#618).
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const label = (cid: string) => G.catalog.tactics[cid]?.name ?? cid;
  const bonus = (cid: string) =>
    cid.includes('take-it-down') ? '+2 same target' :
    cid.includes('onslaught') ? '+1 × 2 different' :
    cid.includes('critical-hit') ? '+1' : '';

  // `skip` forces an empty play — the Skip button can't rely on setState-then-
  // submit, because submit would still close over the pre-reset selection.
  const submit = (skip = false) => {
    // Drop any pick that no longer names a rerollable die (the panel can stay
    // mounted across attacks, and the roll under it changes).
    const dicePick = !skip && useCF ? cfDice.filter((i) => i < choice.dice.length && rerollable(i)) : [];
    const r = combat.resolveCombatAttackerTactics(G, {
      concentrateFireCardId: dicePick.length > 0 ? cf : null,
      concentrateFireDice: dicePick.length > 0 ? dicePick : undefined,
      damageBoostCardIds: skip ? []
        : Array.from(picked).sort((a, b) => a - b).map((i) => damageBoosts[i]),
      noEscapeCardId: !skip && useNE ? noEscape : null,
    });
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };

  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Attacker tactics:</b> {hits} hit{hits === 1 ? '' : 's'} of {choice.dice.length} dice
        ({blanks} blank{blanks === 1 ? '' : 's'})
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        {cf && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={useCF} disabled={!anyRerollable} onChange={(e) => toggleCF(e.target.checked)} />
            <CardHover G={G} cardId={cf}>{label(cf)}</CardHover> (reroll up to 2 dice)
          </label>
        )}
        {cf && useCF && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <span style={{ color: '#aaa' }}>Reroll which? ({cfDice.length}/2)</span>
            {choice.dice.map((d, i) => {
              const on = cfDice.includes(i);
              const can = rerollable(i) && (on || cfDice.length < 2);
              return (
                <button
                  key={i}
                  type="button"
                  disabled={!can}
                  aria-pressed={on}
                  title={!rerollable(i) ? 'Special results can\u2019t be rerolled here'
                    : on ? `Rerolling this ${d.color} die — click to keep it`
                    : cfDice.length >= 2 ? 'Already rerolling 2 dice — unpick one first'
                    : `Click to reroll this ${d.color} ${d.face}`}
                  onClick={() => toggleCfDie(i)}
                  style={{
                    padding: 2, background: 'transparent', borderRadius: 5,
                    border: `2px solid ${on ? '#ffd54a' : 'transparent'}`,
                    cursor: can ? 'pointer' : 'not-allowed',
                    opacity: can || on ? 1 : 0.45,
                  }}
                >
                  <LabelledDie d={d} />
                </button>
              );
            })}
          </div>
        )}
        {damageBoosts.map((cid, i) => (
          <label key={`${cid}#${i}`} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={picked.has(i)}
              onChange={(e) => {
                setPicked((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(i); else next.delete(i);
                  return next;
                });
              }}
            />
            <CardHover G={G} cardId={cid}>{label(cid)}</CardHover> ({bonus(cid)} damage)
            {/* Disambiguate duplicate copies so the two rows aren't identical. */}
            {damageBoosts.filter((o) => o === cid).length > 1 && (
              <span style={{ fontSize: 10, opacity: 0.65 }}>
                copy {damageBoosts.slice(0, i + 1).filter((o) => o === cid).length}
              </span>
            )}
          </label>
        ))}
        {noEscape && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={useNE} onChange={(e) => setUseNE(e.target.checked)} />
            <CardHover G={G} cardId={noEscape}>{label(noEscape)}</CardHover> (opponent can't retreat this round)
          </label>
        )}
        {!cf && !noEscape && damageBoosts.length === 0 && (
          <span style={{ color: '#666', fontStyle: 'italic', fontSize: 12 }}>
            {choice.tacticsLocked === 'its-a-trap'
              ? 'It’s a Trap: you cannot play space tactic cards this round.'
              : 'No playable tactic cards in hand.'}
          </span>
        )}
        {/* On its own row at the left, where every other battle step has its
            buttons, instead of the far right of the screen (#927). */}
        <div style={{ flexBasis: '100%', display: 'flex', gap: 6 }}>
          <button onClick={() => { setUseCF(false); setCfDice([]); setUseNE(false); setPicked(new Set<number>()); submit(true); }}
            style={btn('#2a2c33')}>Skip</button>
          <button onClick={() => submit()} style={btn(SIDE_COLOR[choice.side])}>Apply</button>
        </div>
      </div>
    </div>
  );
}

function DefenderTacticsPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CombatDefenderTactics' }>;
  onPersist: () => void;
}) {
  // No Escape (free space tactic): the defender can trap the attacking fleet so
  // it can't retreat this round. Independent of blocks (it prevents no damage).
  const defNoEscape = choice.hand.find((cid) => cid.includes('no-escape')) ?? null;
  // How many Defensive Formations are ticked, and the discard named for each
  // Dig In / Outmaneuver ticked. Every copy in hand is playable (#945).
  const [freeWanted, setFreeWanted] = useState(0);
  const [sacrificesWanted, setSacrificesWanted] = useState<string[]>([]);
  const [useNE, setUseNE] = useState(false);
  const label = (cid: string) => G.catalog.tactics[cid]?.name ?? cid;
  const plan = planBlocks(choice.hand, choice.theater, freeWanted, sacrificesWanted);
  const { freeId: free, paidId: paid, blockCount, blockCardIds: blocks, sacrificeCardIds: sacs } = plan;

  // RR p.5 step 4: blocks remove damage ALREADY assigned, and the defender
  // picks which (#864). `removals` is unit → damage to cancel; anything left
  // unplaced is spent by the engine where it saves the most.
  const assigned = choice.assigned ?? [];
  const [removals, setRemovals] = useState<Record<string, number>>({});
  // Clamp to the blocks currently ticked, in list order, so unticking a card
  // can never leave more cancels placed than blocks played.
  const placed: Record<string, number> = {};
  {
    let left = blockCount;
    for (const a of assigned) {
      const n = Math.min(removals[a.unitId] ?? 0, a.hits, left);
      if (n > 0) { placed[a.unitId] = n; left -= n; }
    }
  }
  const placedTotal = Object.values(placed).reduce((x, y) => x + y, 0);
  const bump = (unitId: string, d: number) =>
    setRemovals({ ...placed, [unitId]: Math.max(0, (placed[unitId] ?? 0) + d) });

  const submit = (b: string[], s: string[]) => {
    const r = combat.resolveCombatDefenderTactics(G, {
      blockCardIds: b, sacrificeCardIds: s,
      noEscapeCardId: useNE ? defNoEscape : null,
      ...(b.length > 0 && placedTotal > 0 ? { removals: placed } : {}),
    });
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };

  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Defender tactics:</b> {choice.incomingHits} damage assigned to your units —
        play blocks?
      </div>
      {assigned.length > 0 && (
        <div style={{ fontSize: 12, marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
          {assigned.map((a) => {
            const name = G.catalog.unitTypes[a.typeId]?.name ?? a.typeId;
            const cancel = placed[a.unitId] ?? 0;
            const total = a.damage + a.hits - cancel;
            const dies = total >= a.health;
            return (
              <div key={a.unitId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ minWidth: 150 }}><b>{name}</b></span>
                <span style={{ color: '#ff8a80' }}>
                  {a.hits} assigned{a.damage > 0 ? ` (+${a.damage} already)` : ''}
                </span>
                <span style={{ color: dies ? '#ff6961' : '#8fd08f' }}>
                  → {total}/{a.health} {dies ? 'destroyed' : 'survives'}
                </span>
                {blockCount > 0 && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginLeft: 'auto' }}>
                    <button
                      onClick={() => bump(a.unitId, -1)} disabled={cancel === 0}
                      style={{ ...btn('#2a2c33'), padding: '0 7px' }}
                    >−</button>
                    <span style={{ minWidth: 62, textAlign: 'center', color: '#8fd0ff' }}>block {cancel}</span>
                    <button
                      onClick={() => bump(a.unitId, 1)}
                      disabled={cancel >= a.hits || placedTotal >= blockCount}
                      style={{ ...btn('#2a2c33'), padding: '0 7px' }}
                    >+</button>
                  </span>
                )}
              </div>
            );
          })}
          {blockCount > 0 && (
            <div style={{ fontSize: 11, color: '#8fd0ff' }}>
              🛡 Choose which assigned damage to block ({placedTotal}/{blockCount} placed).
              {placedTotal < blockCount && ' Any block you don’t place goes where it saves the most.'}
            </div>
          )}
        </div>
      )}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        {free && Array.from({ length: plan.freeCopies }, (_, i) => {
          const spent = i >= plan.freeAvailable;
          return (
            <label key={`free${i}`} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={i < plan.freePlayed}
                disabled={spent}
                onChange={(e) => setFreeWanted(plan.freePlayed + (e.target.checked ? 1 : -1))}
              />
              <CardHover G={G} cardId={free}>{label(free)}</CardHover>{' '}
              {spent ? `(discarded for ${paid ? label(paid) : 'block'})` : '(free block 1)'}
              {plan.freeCopies > 1 && <span style={{ fontSize: 10, opacity: 0.65 }}>copy {i + 1}</span>}
            </label>
          );
        })}
        {/* One row per Dig In / Outmaneuver played, plus one for the next copy
            while there is still a card to discard for it. */}
        {paid && Array.from({ length: Math.max(1, plan.paid.length + (plan.nextPaidOptions.length > 0 ? 1 : 0)) }, (_, i) => {
          const played = plan.paid[i];
          const canPlay = !!played || plan.nextPaidOptions.length > 0;
          return (
            <span key={`paid${i}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={!!played}
                  disabled={!canPlay}
                  onChange={(e) => setSacrificesWanted(e.target.checked
                    ? [...sacs, plan.nextPaidOptions[0]]
                    : sacs.filter((_s, k) => k !== i))}
                />
                <CardHover G={G} cardId={paid}>{label(paid)}</CardHover> (discard another card → block up to 2)
              </label>
              {!canPlay && (
                // Explain WHY it's greyed out — this card blocks a hit only by
                // discarding a second card, and there's no other card to spend.
                // (Issue #51 read as "can't play it" when it was just unusable.)
                <span style={{ fontSize: 11, color: '#888' }}>
                  — needs another card in hand to discard
                </span>
              )}
              {played && (
                <select
                  value={played.sacrifice}
                  onChange={(e) => setSacrificesWanted(sacs.map((x, k) => (k === i ? e.target.value : x)))}
                  style={{ background: '#0c0d10', color: '#fff', border: '1px solid #555', padding: '2px 4px', fontSize: 11 }}
                >
                  {/* The <select> value is a card ID, so two copies of the same
                      card are one indistinguishable option — listed once. */}
                  {played.options.map((cid) => (
                    <option key={cid} value={cid}>{label(cid)}</option>
                  ))}
                </select>
              )}
            </span>
          );
        })}
        {defNoEscape && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={useNE} onChange={(e) => setUseNE(e.target.checked)} />
            <CardHover G={G} cardId={defNoEscape}>{label(defNoEscape)}</CardHover> (attacker can't retreat this round)
          </label>
        )}
        {!free && !paid && !defNoEscape && (
          <span style={{ color: '#666', fontStyle: 'italic', fontSize: 12 }}>
            {choice.tacticsLocked === 'its-a-trap'
              ? 'It’s a Trap: you cannot play space tactic cards this round.'
              : 'No defensive cards in hand.'}
          </span>
        )}
        {/* On its own row at the left, where every other battle step has its
            buttons, instead of the far right of the screen (#927). */}
        <div style={{ flexBasis: '100%', display: 'flex', gap: 6 }}>
          <button onClick={() => submit([], [])} style={btn(SIDE_COLOR[choice.side])}>
            Take all {choice.incomingHits}
          </button>
          <button
            onClick={() => submit(blocks, sacs)}
            disabled={blocks.length === 0}
            style={{
              ...btn(blocks.length === 0 ? '#2a2c33' : SIDE_COLOR[choice.side]),
              opacity: blocks.length === 0 ? 0.45 : 1,
              cursor: blocks.length === 0 ? 'not-allowed' : 'pointer',
            }}
          >
            {/* Damage blocked, not card count: defensive-formation blocks 1,
                dig-in/outmaneuver block up to 2. */}
            Block {blockCount}
          </button>
        </div>
      </div>
    </div>
  );
}

function AssignDamagePanel({ G, choice, c, assignments, selectedHitIdx, setSelectedHitIdx, setAssignments, onSubmit }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CombatAssignDamage' }>;
  c: NonNullable<GameState['pendingCombat']>;
  assignments: (string | null)[];
  selectedHitIdx: number | null;
  setSelectedHitIdx: (i: number | null) => void;
  setAssignments: React.Dispatch<React.SetStateAction<(string | null)[]>>;
  onSubmit: () => void;
}) {
  void c;
  const unitLabel = (instanceId: string): string => {
    const ss = G.map.systems[choice.systemId] ?? G.map.rebelBaseSpace;
    const u = ss?.units.find((x: UnitInstance) => x.instanceId === instanceId);
    if (!u) return instanceId.slice(0, 6);
    const t = G.catalog.unitTypes[u.typeId];
    return t?.name ?? u.typeId;
  };
  const clearHit = (i: number) => {
    setAssignments((prev) => { const next = [...prev]; next[i] = null; return next; });
    setSelectedHitIdx(i);
  };
  // Dice the engine will place on Apply, if the player leaves them open. (A card
  // hit its own card's rule keeps off every unit isn't one of them.)
  const completed = assignments.length === choice.hits.length ? _combat.completeAssignments(G, choice, assignments) : assignments;
  const open = completed.filter((a, i) => a !== null && assignments[i] === null).length;
  // More hits on a unit than it has health: say why, or it looks like a mistake.
  const spare = (() => {
    const units = (G.map.systems[choice.systemId] ?? G.map.rebelBaseSpace)?.units ?? [];
    let n = 0;
    for (const id of new Set(assignments)) {
      const u = id ? units.find((x: UnitInstance) => x.instanceId === id) : undefined;
      if (!u) continue;
      n += Math.max(0, assignments.filter((a) => a === id).length - Math.max(0, (G.catalog.unitTypes[u.typeId]?.health.value ?? 1) - (u.damage ?? 0)));
    }
    return n;
  })();

  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Assign damage:</b> click a die to select it, then click the highlighted defender unit on the board.
        {selectedHitIdx !== null && (
          <span style={{ marginLeft: 8, color: '#ffd54a' }}>
            ← die #{selectedHitIdx + 1} selected
          </span>
        )}
      </div>
      {/* RR p.5: blocks are spent AFTER assignment, so every hit is still
          assignable — the defender then pulls this many damages back off his
          units. Say so, or the extra dice look like a bug (#622). */}
      {!!choice.blocksApplied && choice.blocksApplied > 0 && (
        <div style={{ fontSize: 11, color: '#8fd0ff', marginBottom: 6 }}>
          🛡 The defender blocked <b>{choice.blocksApplied}</b> damage. Assign all your
          hits anyway — blocks come off <i>after</i> you assign.
        </div>
      )}
      {spare > 0 && !choice.blocksApplied && (
        <div style={{ fontSize: 11, color: '#8fd0ff', marginBottom: 6 }}>
          <b>{spare}</b> of your hits {spare === 1 ? 'is' : 'are'} more than needed to destroy the units they’re on.
          They still count: your opponent may block some hits after this. You can move them to other units.
        </div>
      )}
      {/* "Target the Star Destroyers" (Wedge) — the conversion is made by
          WHERE these black hits get assigned, so the player has to be able to
          see which black dice carry it. Without this the card looked inert:
          every black die looks the same and only two of them highlight a
          red-health ship (#741). */}
      {choice.hits.some((h) => h.convertible) && (
        <div style={{ fontSize: 11, color: '#ffd54a', marginBottom: 6 }}>
          ⭑ <b>Target the Star Destroyers</b>: the{' '}
          {choice.hits.filter((h) => h.convertible).length} black{' '}
          {choice.hits.filter((h) => h.convertible).length === 1 ? 'die' : 'dice'} marked{' '}
          <b>⭑RED</b> may be assigned to <i>red-health</i> ships (Star Destroyers) as
          well as black ones. Your other black dice can only hit black-health ships.
        </div>
      )}
      {/* Per-source constraint hints. RAW: Take It Down forces both hits to
          one target; Onslaught forces hits to different targets. */}
      {(() => {
        const sources = new Set(choice.hits.map((h) => h.source).filter((s): s is string => !!s));
        if (sources.size === 0) return null;
        return (
          <div style={{ fontSize: 11, color: '#cbc4b0', marginBottom: 6 }}>
            {Array.from(sources).map((s) => {
              const card = G.catalog.tactics[s];
              const name = card?.name ?? s;
              const rule = s.includes('take-it-down')
                ? `both hits must target the SAME unit`
                : s.includes('onslaught')
                ? `the 2 hits must target DIFFERENT units`
                : null;
              if (!rule) return null;
              return <div key={s}>⚠ <b>{name}</b>: {rule}.</div>;
            })}
          </div>
        );
      })()}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {choice.hits.map((h, i) => {
          const noTargets = choice.targetsByHit[i].length === 0;
          const isSelected = selectedHitIdx === i;
          const assignedTo = assignments[i];
          const srcLabel = h.source
            ? (h.source.includes('take-it-down') ? 'TID' : h.source.includes('onslaught') ? 'ONS' : h.source.includes('critical-hit') ? 'CRIT' : h.source.includes('bombardment') ? 'BOMB' : '+')
            : null;
          return (
            <button key={i}
              onClick={() => noTargets ? null : setSelectedHitIdx(i)}
              disabled={noTargets}
              title={
                assignedTo ? `→ ${unitLabel(assignedTo)}`
                : noTargets ? '(no legal target)'
                : h.convertible
                  ? 'Target the Star Destroyers: this black hit may strike a red-health ship too. Click to select; then click a unit on the board'
                  : 'Click to select; then click a unit on the board'
              }
              style={{
                background: '#0c0d10',
                border: isSelected ? '2px solid #ffd54a' : (assignedTo ? '2px solid #80dc78' : '1px solid #2a2d34'),
                borderRadius: 3,
                padding: '4px 6px', fontSize: 11,
                display: 'flex', alignItems: 'center', gap: 4,
                cursor: noTargets ? 'not-allowed' : 'pointer',
                opacity: noTargets ? 0.4 : 1,
                boxShadow: isSelected ? '0 0 6px #ffd54a' : undefined,
              }}
            >
              <LabelledDie d={{ color: (h.color ?? 'black') as DieResult['color'], face: h.face }} />
              {srcLabel && (
                <span style={{ fontSize: 9, color: '#cbc4b0', fontWeight: 700 }}>{srcLabel}</span>
              )}
              {h.convertible && (
                <span style={{ fontSize: 9, color: '#ffd54a', fontWeight: 700 }}>⭑RED</span>
              )}
              {assignedTo && (
                <span style={{ color: '#80dc78', fontSize: 10 }}>
                  → {unitLabel(assignedTo).slice(0, 10)}
                  <span
                    onClick={(e) => { e.stopPropagation(); clearHit(i); }}
                    style={{ marginLeft: 4, color: '#ff8866', cursor: 'pointer' }}
                  >✕</span>
                </span>
              )}
              {noTargets && <span style={{ color: '#555', fontSize: 9 }}>—</span>}
            </button>
          );
        })}
      </div>
      {(() => {
        const after = assignmentOutcomes(G, choice.systemId, assignments);
        if (after.length === 0) return null;
        return (
          <div style={{ fontSize: 13, margin: '0 0 10px', padding: '6px 10px', background: '#0c0d10', borderRadius: 4 }}>
            <div style={{ fontSize: 11, color: '#888', marginBottom: 2 }}>
              If you apply this{G.pendingCombat?.cinematic ? ' (before any damage is removed)' : ' (before any blocks)'}:
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 18px' }}>
              {after.map((o, i) => <OutcomeText key={i} o={o} />)}
            </div>
          </div>
        );
      })()}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button onClick={onSubmit} style={btn(SIDE_COLOR[choice.side])}>
          {open === 0 ? 'Apply damage' : `Apply (place the other ${open} for me)`}
        </button>
        <button
          className="tab-button"
          onClick={() => { setAssignments(choice.hits.map(() => null)); setSelectedHitIdx(0); }}
          title="Clear all picks and start over"
        >Reset</button>
        <span style={{ fontSize: 11, color: '#888' }}>
          {assignments.filter((a) => a !== null).length} / {assignments.length} assigned
        </span>
      </div>
    </div>
  );
}

/** "Mon Calamari Cruiser: 4 → 3 health" */
function OutcomeText({ o }: { o: UnitOutcome }) {
  return (
    <span>
      <b>{o.units > 1 ? `${o.units}× ` : ''}{o.name}</b>: {o.before} → {o.after} health
      {o.destroyed && <span style={{ color: '#ff8a80', fontWeight: 700 }}> · destroyed</span>}
      {o.extra > 0 && <span style={{ color: '#ffd54a' }}> (+{o.extra} extra)</span>}
    </span>
  );
}

/** For throwing something away: small and grey, and it asks before it acts, so
 *  a stray tap on a phone can't do it (#943). */
function DiscardButton({ label, question, confirmLabel, onConfirm }: {
  label: string; question: React.ReactNode; confirmLabel: string; onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <div style={{ marginTop: 18, textAlign: 'right' }}>
        <button onClick={() => setAsking(true)} style={{
          padding: '5px 10px', background: 'transparent', color: '#a9adb6', fontSize: 11,
          border: '1px solid #4a4d55', borderRadius: 3, cursor: 'pointer',
        }}>
          {label}
        </button>
      </div>
    );
  }
  return (
    <div style={{ marginTop: 18, padding: 10, border: '1px solid #c4423a', borderRadius: 4, background: '#241414' }}>
      <div style={{ fontSize: 13, marginBottom: 8 }}>{question}</div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <button onClick={() => setAsking(false)} style={btn('#80dc78')}>No, go back</button>
        <button onClick={() => { setAsking(false); onConfirm(); }} style={btn('#ff8866')}>{confirmLabel}</button>
      </div>
    </div>
  );
}

function btn(bg: string): React.CSSProperties {
  return {
    // The dark grey (Skip, −/+, disabled) needs light text to be readable.
    padding: '6px 14px', background: bg, color: bg === '#2a2c33' ? '#e8e8ea' : '#000',
    border: 'none', borderRadius: 3, cursor: 'pointer', fontWeight: 600, fontSize: 12,
  };
}

// ---------- Yoda reroll ----------

// ---------- One In A Million (Luke/Wedge) ----------

function OneInAMillionPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'OneInAMillionOffer' }>;
  onPersist: () => void;
}) {
  const [picks, setPicks] = useState<Map<number, string>>(new Map());
  const setFace = (i: number, face: string | null) => {
    const next = new Map(picks);
    if (face === null) next.delete(i);
    else {
      if (!next.has(i) && next.size >= 2) return;
      next.set(i, face);
    }
    setPicks(next);
  };
  // Spending the card on a combat roll leaves nothing for the Death Star Plans
  // roll that follows the space step — the card names that use explicitly, so
  // say so when the Rebel holds the Plans and a Death Star is here (#807).
  const sysId = G.pendingCombat?.systemId;
  const deathStarHere = !!sysId && (G.map.systems[sysId]?.units ?? []).some((u) =>
    u.side === 'Empire' && (u.typeId === 'death-star' || u.typeId === 'death-star-under-construction'));
  const holdsPlans = (G.rebel.objectiveHand ?? []).some((id) => id.startsWith('death-star-plans'));
  const savePlansHint = deathStarHere && holdsPlans;
  const submit = (skip: boolean) => {
    const arr = skip ? [] : Array.from(picks.entries()).map(([index, face]) => ({ index, face }));
    const r = combat.resolveOneInAMillionCombat(G, arr);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b style={{ color: '#aae0ff' }}>One In A Million</b>{' '}
        {choice.preRoll ? (
          <>
            — you're about to roll {choice.colors.length} {choice.colors.length === 1 ? 'die' : 'dice'}.
            Play the card now to <b>place up to 2 of them</b> showing results of your choice
            <i> instead of</i> rolling them; the rest roll normally.
            <span style={{ color: '#888', fontSize: 11, marginLeft: 8 }}>
              ⚠ One-time use. You decide before seeing the roll — that's the card.
            </span>
          </>
        ) : (
          <>
            : Discard the card to set up to 2 dice faces to results of your choice.
            <span style={{ color: '#888', fontSize: 11, marginLeft: 8 }}>⚠ One-time use.</span>
          </>
        )}
      </div>
      {savePlansHint && (
        <div style={{ fontSize: 12, color: '#ffd27a', marginBottom: 8 }}>
          ★ You hold <b>Death Star Plans</b> and there's a Death Star here. If you save
          this card (Skip), it can set a die to <b>direct-hit</b> on the Plans roll after
          the space battle step — an automatic success. Using it on this combat roll
          discards it.
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
        {choice.faces.map((face, i) => {
          const overridden = picks.get(i);
          return (
            <div key={i} style={{
              background: '#0c0d10', border: `2px solid ${overridden ? '#80dc78' : '#2a2d34'}`, borderRadius: 4,
              padding: '4px 6px', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11,
            }}>
              {/* choice.faces is string[] on the wire (see types.ts) but always
                  holds DieFace values — narrow here rather than cascading a
                  DieFace[] through the engine's face stores. */}
              {choice.preRoll ? (
                // Unrolled: show the die COLOUR only, no face — the whole point
                // is that the Rebel hasn't seen a result.
                <div title="not yet rolled" style={{
                  width: 22, height: 22, borderRadius: 3, border: '1px dashed #777',
                  background: choice.colors[i] === 'red' ? '#5a2020' : choice.colors[i] === 'black' ? '#222' : '#1f4a24',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#999', fontSize: 12,
                }}>?</div>
              ) : (
                <LabelledDie d={{ color: choice.colors[i], face: face as DieFace }} />
              )}
              <span style={{ color: '#888' }}>→</span>
              <select value={overridden ?? ''} onChange={(e) => setFace(i, e.target.value || null)}
                style={{ background: '#0c0d10', color: '#e8e8ea', border: '1px solid #555', fontSize: 11 }}
              >
                <option value="">{choice.preRoll ? '(roll it)' : '(keep)'}</option>
                <option value="blank">blank</option>
                <option value="hit">hit ✓</option>
                <option value="direct-hit">direct-hit ✶</option>
                <option value="special">special ◈</option>
              </select>
            </div>
          );
        })}
      </div>
      <div style={{ fontSize: 11, color: '#888', marginBottom: 6 }}>
        Set: {picks.size} / 2
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={() => submit(false)} disabled={picks.size === 0} style={btn(SIDE_COLOR.Rebel)}>
          Apply ({picks.size})
        </button>
        {/* Light fill + border so "Skip" reads as an obviously-clickable choice,
            not a disabled button (dark-grey-on-black looked dead — player #635,
            same issue as the Yoda-reroll skip in #282 and retreat "Stay" in #66). */}
        <button
          onClick={() => submit(true)}
          title="Keep One In A Million in hand"
          style={{ padding: '6px 14px', background: '#d7dae0', color: '#000',
            border: '2px solid #9aa0ad', borderRadius: 3, cursor: 'pointer',
            fontWeight: 700, fontSize: 12 }}
        >
          Skip (keep card)
        </button>
      </div>
    </div>
  );
}

// ---------- R2-D2 (Resourceful Astromech) flip ----------

function R2D2FlipPanel({ G, choice, c, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'R2D2Flip' }>;
  c: NonNullable<GameState['pendingCombat']>;
  onPersist: () => void;
}) {
  const dice = c.pendingAttack?.dice ?? [];
  const submit = (flipIndex: number | null) => {
    const r = combat.resolveR2D2Flip(G, flipIndex);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b style={{ color: '#aae0ff' }}>R2-D2 (Resourceful Astromech):</b>{' '}
        Discard the ring to turn 1 Empire die to blank?
        <span style={{ color: '#888', fontSize: 11, marginLeft: 8 }}>
          ⚠ One-time use — once discarded, the card is gone for the rest of the game.
        </span>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
        {choice.flippableDieIndices.map((i) => {
          const d = dice[i];
          if (!d) return null;
          return (
            <button
              key={i}
              onClick={() => submit(i)}
              style={{
                background: '#0c0d10', border: '2px solid #aae0ff', borderRadius: 4,
                padding: '4px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6,
              }}
              title={`Flip this ${d.color} ${d.face} die to blank`}
            >
              <LabelledDie d={d} />
              <span style={{ fontSize: 11, color: '#aae0ff' }}>→ ▢ blank</span>
            </button>
          );
        })}
        <button
          onClick={() => submit(null)}
          style={btn('#2a2c33')}
          title="Save R2-D2 for a later combat"
        >
          Skip (keep R2-D2 in hand)
        </button>
      </div>
    </div>
  );
}

function YodaRerollPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'YodaReroll' }>;
  onPersist: () => void;
}) {
  const submit = (idx: number | null) => {
    const r = combat.resolveYodaReroll(G, idx);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  const holderName = G.catalog.leaders[choice.holderLeaderId]?.name ?? choice.holderLeaderId;
  // Candidates include every non-direct-hit die (#540), so show each die's
  // color+face — the player needs to see WHICH die a button rerolls.
  const dice = G.pendingCombat?.pendingAttack?.dice ?? [];
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Yoda reroll</b> ({holderName} is here) — pick one of your dice to reroll
        (a blank is the usual choice), or skip. Skipping keeps the ring available
        for later this round.
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {choice.blankIndices.map((idx) => {
          const d = dice[idx];
          return (
            <button key={idx} onClick={() => submit(idx)} style={btn(SIDE_COLOR.Rebel)}>
              Reroll #{idx + 1}{d ? ` — ${d.color} ${d.face}` : ''}
            </button>
          );
        })}
        {/* Light fill + border so "Skip" reads as an obviously-clickable choice,
            not a disabled button (dark-grey-on-black looked dead — player #282,
            same issue as the retreat "Stay and fight" button in #66). */}
        <button
          onClick={() => submit(null)}
          style={{ padding: '6px 14px', background: '#d7dae0', color: '#000',
            border: '2px solid #9aa0ad', borderRadius: 3, cursor: 'pointer',
            fontWeight: 700, fontSize: 12 }}
        >
          Skip (no reroll)
        </button>
      </div>
    </div>
  );
}

// ---------- Special-die spend ----------

function SpecialDieSpendPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'SpecialDieSpend' }>;
  onPersist: () => void;
}) {
  const max = choice.specialCount;
  const [draws, setDraws] = useState(0);
  // Keyed by POSITION, not card id — two copies of the same ★ card (Take It
  // Down / Outmaneuver are copies:2) are separately playable for 1 ◈ each,
  // and an id-keyed set toggled both rows at once (#618).
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const spent = draws + picked.size;
  const submit = () => {
    const r = combat.resolveSpecialDieSpend(G, {
      draws,
      playCardIds: Array.from(picked).sort((a, b) => a - b).map((i) => choice.specialCards[i]),
    });
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  const cardName = (cid: string) => G.catalog.tactics[cid]?.name ?? cid;
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>You rolled {choice.specialCount} special {choice.specialCount === 1 ? 'result' : 'results'} (◈).</b>
        {' '}Each ◈ can do <i>one</i> of: <b>draw a tactic card</b>, or <b>play a tactic card that needs a ◈</b>.
        {' '}({spent} of {max} ◈ used — you don't have to use them all.)
      </div>
      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
          Draw this many tactic cards:
          <input
            type="number"
            min={0}
            max={max - picked.size}
            value={draws}
            onChange={(e) => setDraws(Math.max(0, Math.min(max - picked.size, Number(e.target.value) || 0)))}
            style={{ width: 50, background: '#0c0d10', color: '#fff', border: '1px solid #555', padding: '2px 4px' }}
          />
        </label>
        <div style={{ minWidth: 200 }}>
          {choice.specialCards.length > 0 ? (
            <>
              <div style={{ fontSize: 12, color: '#cbd2da', marginBottom: 2 }}>
                …or spend a ◈ to play a card from your hand that needs one:
              </div>
              {choice.specialCards.map((cid, i) => (
                <label key={`${cid}#${i}`} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={picked.has(i)}
                    disabled={!picked.has(i) && spent >= max}
                    onChange={(e) => {
                      setPicked((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(i); else next.delete(i);
                        return next;
                      });
                    }}
                  />
                  <CardHover G={G} cardId={cid}>{cardName(cid)}</CardHover>
                  {choice.specialCards.filter((o) => o === cid).length > 1 && (
                    <span style={{ fontSize: 10, opacity: 0.65 }}>
                      copy {choice.specialCards.slice(0, i + 1).filter((o) => o === cid).length}
                    </span>
                  )}
                </label>
              ))}
            </>
          ) : (
            <div style={{ fontSize: 11, color: '#888', fontStyle: 'italic' }}>
              {choice.tacticsLocked === 'its-a-trap'
                ? 'It’s a Trap: you cannot play space tactic cards this round, so your only use for these ◈ is drawing tactic cards (or just continue).'
                : 'You have no ◈-requiring tactic cards in hand right now, so your only use for these ◈ is drawing tactic cards (or just continue).'}
            </div>
          )}
        </div>
        <div style={{ flexBasis: '100%' }}>
          <button onClick={submit} disabled={spent > max} style={btn(SIDE_COLOR[choice.side])}>
            {spent === 0 ? 'Continue (use no ◈)' : `Apply (${spent} ◈)`}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- Start-of-combat action cards ----------

function StartOfCombatPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CombatStartActionCards' }>;
  onPersist: () => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const submit = () => {
    const r = combat.resolveCombatStartActionCards(G, Array.from(picked));
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  const cardName = (cid: string) => G.catalog.actions[cid]?.name ?? cid;
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Start-of-combat action cards</b> — play 0 or more from your hand.
      </div>
      {choice.playable.length === 0 ? (
        <div style={{ color: '#666', fontStyle: 'italic', fontSize: 12 }}>(no playable cards)</div>
      ) : (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          {choice.playable.map((cid) => (
            <label key={cid} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12, maxWidth: 340 }}>
              <input
                type="checkbox"
                checked={picked.has(cid)}
                onChange={(e) => {
                  setPicked((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(cid); else next.delete(cid);
                    return next;
                  });
                }}
              />
              <span>
                <CardHover G={G} cardId={cid}>{cardName(cid)}</CardHover>
                {/* In words: a phone can't hover the name to see the card (#951). */}
                <span style={{ display: 'block', color: '#bdb8a8', fontSize: 11, lineHeight: 1.35 }}>
                  {G.catalog.actions[cid]?.rulesText}
                  {cid === 'point-blank-assault' && <b style={{ color: '#ffd54a' }}> That includes your own units.</b>}
                </span>
              </span>
            </label>
          ))}
        </div>
      )}
      <div style={{ marginTop: 8, textAlign: 'right' }}>
        <button onClick={submit} style={btn(SIDE_COLOR[choice.side])}>
          {picked.size === 0 ? 'Skip' : `Play ${picked.size} card${picked.size === 1 ? '' : 's'}`}
        </button>
      </div>
    </div>
  );
}

// ---------- "More Dangerous Than You Realize" theater pick ----------

function MoreDangerousTheaterPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'MoreDangerousTheaterPick' }>;
  onPersist: () => void;
}) {
  const card = G.catalog.actions[choice.cardId];
  const pick = (theater: 'space' | 'ground') => {
    const r = combat.resolveMoreDangerousTheaterPick(G, theater);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  // Cinematic combat (#449): "draw" = retrieve your own discarded advanced
  // tactic cards back into your deck, so show DISCARD counts, not base decks.
  const cinematic = !!G.pendingCombat?.cinematic;
  const f = choice.side === 'Rebel' ? G.rebel : G.empire;
  const eliminated = new Set(f.cinematicTacticEliminated ?? []);
  const discOf = (th: 'space' | 'ground') => (f.cinematicTacticDiscard ?? [])
    .filter((cid) => G.catalog.tactics[cid]?.theater === th && !eliminated.has(cid)).length;
  const spaceLeft = cinematic ? discOf('space') : G.spaceTacticDeck.length;
  const groundLeft = cinematic ? discOf('ground') : G.groundTacticDeck.length;
  const verb = cinematic ? 'retrieve up to 3 of your discarded tactic cards back into one deck' : 'draw 3 tactic cards from one deck';
  const src = cinematic ? 'discarded' : 'remaining';
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b><CardHover G={G} cardId={choice.cardId}>{card?.name ?? choice.cardId}</CardHover>:</b> {verb} — your choice.
      </div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <button
          onClick={() => pick('space')}
          style={btn('#4fc3f7')}
          disabled={spaceLeft === 0 && groundLeft > 0}
          title={`3 from ${spaceLeft} ${src} space cards`}
        >
          ◇ Space ({spaceLeft} {src})
        </button>
        <button
          onClick={() => pick('ground')}
          style={btn('#ffb74d')}
          disabled={groundLeft === 0 && spaceLeft > 0}
          title={`3 from ${groundLeft} ${src} ground cards`}
        >
          ■ Ground ({groundLeft} {src})
        </button>
      </div>
    </div>
  );
}

// ---------- "More Dangerous" cinematic retrieval pick (#449) ----------

function MoreDangerousRetrievePanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'MoreDangerousRetrievePick' }>;
  onPersist: () => void;
}) {
  const [sel, setSel] = useState<number[]>([]);
  const toggle = (i: number) => setSel((s) => (s.includes(i) ? s.filter((x) => x !== i) : s.length < choice.count ? [...s, i] : s));
  const submit = () => {
    const r = combat.resolveMoreDangerousRetrievePick(G, sel.map((i) => choice.candidates[i]));
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        {choice.cardId === 'shield-generator'
          ? <><b>Shield Generator:</b> before ground tactic cards are chosen this round, </>
          : <><b><CardHover G={G} cardId={choice.cardId}>{G.catalog.actions[choice.cardId]?.name ?? choice.cardId}</CardHover>:</b> </>}
        pick {choice.count} of your discarded {choice.theater} tactic cards to return to your deck.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {choice.candidates.map((cid, i) => (
          <button key={i} onClick={() => toggle(i)}
            style={{ ...btn(sel.includes(i) ? '#80dc78' : '#888'),
              background: sel.includes(i) ? 'rgba(60,110,60,0.4)' : undefined }}>
            {/* Hover a candidate to read what it does before retrieving it (#783). */}
            <CardHover G={G} cardId={cid}>{G.catalog.tactics[cid]?.name ?? cid}</CardHover>
          </button>
        ))}
      </div>
      <button onClick={submit} disabled={sel.length !== choice.count} className="tab-button active">
        Retrieve {sel.length}/{choice.count}
      </button>
    </div>
  );
}

// ---------- "Fully Operational" target pick (Moff Jerjerrod) ----------

function FullyOperationalPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'FullyOperationalTargetPick' }>;
  onPersist: () => void;
}) {
  const ss = G.map.systems[choice.systemId];
  const submit = (instanceId: string) => {
    const r = combat.resolveFullyOperationalTargetPick(G, instanceId);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Fully Operational:</b> destroy 1 Rebel ship of your choice.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((iid) => {
          const u = ss?.units.find((x) => x.instanceId === iid);
          const t = u ? G.catalog.unitTypes[u.typeId] : null;
          return (
            <button key={iid} onClick={() => submit(iid)} style={btn('#ff8866')}>
              {t?.name ?? u?.typeId ?? iid}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------- "Target the Generator" structure pick (General Veers) ----------

function TargetTheGeneratorPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'TargetTheGeneratorPick' }>;
  onPersist: () => void;
}) {
  const ss = G.map.systems[choice.systemId];
  const submit = (instanceId: string) => {
    const r = combat.resolveTargetTheGeneratorPick(G, instanceId);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Target the Generator:</b> destroy 1 structure in this system.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((iid) => {
          const u = ss?.units.find((x) => x.instanceId === iid);
          const t = u ? G.catalog.unitTypes[u.typeId] : null;
          return (
            <button key={iid} onClick={() => submit(iid)} style={btn('#ff8866')}>
              {t?.name ?? u?.typeId ?? iid}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------- "Baze's Loyalty" destroy-2-health pick (Chirrut, #316) ----------

function BazesLoyaltyPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'BazesLoyaltyTarget' }>;
  onPersist: () => void;
}) {
  const ss = G.map.systems[choice.systemId];
  const submit = (instanceId: string) => {
    const r = combat.resolveBazesLoyaltyTarget(G, instanceId);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Baze's Loyalty:</b> destroy units worth up to {choice.budget} health — pick one.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((iid) => {
          const u = ss?.units.find((x) => x.instanceId === iid);
          const t = u ? G.catalog.unitTypes[u.typeId] : null;
          return (
            <button key={iid} onClick={() => submit(iid)} style={btn('#ff8866')}>
              {t?.name ?? u?.typeId ?? iid}{t ? ` (${t.health.value}♥)` : ''}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------- Cinematic targeted-deal pick (Tow Cables / Ion Blast, #290) ----------

function CinematicDestroyPickPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicDestroyPick' }>;
  onPersist: () => void;
}) {
  const submit = (instanceId: string) => {
    const r = combat.resolveCinematicDestroyPick(G, instanceId);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <TargetPicker
      G={G} systemId={choice.systemId} candidates={choice.candidates}
      intro={<><b>{choice.side} — choose a target:</b> destroy 1 enemy unit (no dice rolled).</>}
      result={() => <b style={{ color: '#ff8a80' }}>destroyed</b>}
      confirmLabel={(name) => `Destroy ${name}`}
      onConfirm={submit}
    />
  );
}

/** Pick an enemy unit, see what will happen to it, then confirm (#943: a tap on
 *  the wrong one of two AT-STs used to settle it on the spot). */
function TargetPicker({ G, systemId, candidates, intro, result, confirmLabel, onConfirm }: {
  G: GameState; systemId: string; candidates: string[]; intro: React.ReactNode;
  result: (u: UnitInstance) => React.ReactNode;
  confirmLabel: (name: string) => string;
  onConfirm: (instanceId: string) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const units = combatUnits(G, systemId);
  const find = (iid: string) => units.find((x) => x.instanceId === iid);
  const nameOf = (iid: string) => {
    const u = find(iid);
    return u ? G.catalog.unitTypes[u.typeId]?.name ?? u.typeId : iid;
  };
  // The panel can stay up for the next point of the same card.
  const chosen = picked && candidates.includes(picked) ? find(picked) : undefined;
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 8 }}>{intro}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {candidates.map((iid) => {
          const u = find(iid);
          const o = u ? unitOutcome(G, u, 0) : null;
          const on = picked === iid;
          return (
            <button key={iid} onClick={() => setPicked(on ? null : iid)} aria-pressed={on} style={{
              padding: '8px 12px', textAlign: 'left', cursor: 'pointer', fontSize: 13, color: '#e8e8ea',
              background: on ? '#2a2614' : '#0c0d10', borderRadius: 4,
              border: `2px solid ${on ? '#ffd54a' : '#4a4d55'}`,
            }}>
              <b>{nameOf(iid)}</b>
              {o && (
                <span style={{ display: 'block', fontSize: 12, color: o.before < o.health ? '#ff8a80' : '#9a9a9e' }}>
                  {o.before} of {o.health} health left
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div style={{ marginTop: 12, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', minHeight: 32 }}>
        {chosen ? (
          <>
            <button onClick={() => { const id = chosen.instanceId; setPicked(null); onConfirm(id); }} style={btn('#ffd54a')}>
              {confirmLabel(nameOf(chosen.instanceId))}
            </button>
            <span style={{ fontSize: 13 }}>{result(chosen)}</span>
          </>
        ) : <span style={{ fontSize: 12, color: '#888' }}>Pick a unit, then confirm.</span>}
      </div>
    </div>
  );
}

function CinematicTargetPickPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicTargetPick' }>;
  onPersist: () => void;
}) {
  const submit = (instanceId: string) => {
    const r = combat.resolveCinematicTargetPick(G, instanceId);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  // "Deal 4 to 1 AT-AT" lands on one unit; a plain "deal 2 damage" is placed one
  // point at a time and may be split.
  const card = G.pendingCombat?.flags?.cinematicTargetPick;
  const whole = !!card && !!targetDealAbilityFor(card.cardId, card.useTop);
  const each = whole ? choice.amount : 1;
  const cardName = card ? G.catalog.tactics[card.cardId]?.name : undefined;
  return (
    <TargetPicker
      G={G} systemId={choice.systemId} candidates={choice.candidates}
      intro={<>
        <b>{cardName ?? choice.side} — choose a target:</b>{' '}
        {whole || choice.amount === 1
          ? <>deal {choice.amount} damage to 1 enemy unit.</>
          : <>{choice.amount} damage to place, one at a time. You can split it between units.</>}
      </>}
      result={(u) => <OutcomeText o={unitOutcome(G, u, each)} />}
      confirmLabel={(name) => `Deal ${each} damage to ${name}`}
      onConfirm={submit}
    />
  );
}

// ---------- "Ready For Action" leader pick (Piett / Veers) ----------

function ReadyForActionPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'ReadyForActionLeaderPick' }>;
  onPersist: () => void;
}) {
  const submit = (leaderId: string) => {
    const r = combat.resolveReadyForActionLeaderPick(G, leaderId as never);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Ready For Action:</b> place a leader from the pool into this combat (returns at end).
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((lid) => {
          const ldr = G.catalog.leaders[lid];
          const tv = (ldr?.tacticValues.space ?? 0) + (ldr?.tacticValues.ground ?? 0);
          return (
            <button key={lid} onClick={() => submit(lid)} style={btn('#80dc78')}>
              {ldr?.name ?? lid} <span style={{ fontSize: 10, opacity: 0.7 }}>(tactic {tv})</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------- Combat step 1: optional "add a leader from pool" ----------

function CinematicTacticSelectPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicTacticSelect' }>;
  onPersist: () => void;
}) {
  const narrow = useNarrow();
  const [picked, setPicked] = useState<string | null>(null);
  const submit = (cardId: string | null, useTop: boolean) => {
    const r = combat.resolveCinematicTacticSelect(G, cardId, useTop);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    setPicked(null);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>{choice.side} — play an advanced tactic card ({choice.theater}, round {choice.round})</b>{' '}
        You must play one card each round; pick its top or bottom ability, or decline
        the ability (the card is still discarded). Played cards are discarded (the deck
        recycles once it empties).
      </div>
      {/* RoE "Canceling Cards": an additional card cannot be canceled and cannot
          cancel another card. Say so here, or a "Cancel the … tactic card" top
          ability played as the extra looks like it silently failed (#776). */}
      {choice.extra && (
        <div style={{
          fontSize: 12, marginBottom: 8, padding: '6px 8px', borderRadius: 6,
          background: '#241c10', border: '1px solid #806020',
        }}>
          <b style={{ color: '#ffd54a' }}>Extra card:</b>{' '}
          by the rules, an extra card can't cancel your opponent's card (and can't be canceled itself).
        </div>
      )}
      {/* Good Intel: the Empire chooses after the Rebel reveals, so show the Rebel's card. */}
      {choice.revealedOpponentTactic !== undefined && (
        <div style={{
          fontSize: 12, marginBottom: 8, padding: '6px 8px', borderRadius: 6,
          background: '#241c10', border: '1px solid #806020',
        }}>
          <b style={{ color: '#ffd54a' }}>Good Intel:</b>{' '}
          {choice.revealedOpponentTactic
            ? <>the Rebel revealed <b>{choice.revealedOpponentTactic.name}</b> — pick your response.</>
            : <>the Rebel played no tactic card this round.</>}
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        {choice.options.map((opt) => {
          const sel = picked === opt.cardId;
          // The top ability of every advanced tactic requires a specific unit in
          // this combat (RoE p.9); surface it so players know why a top ability
          // is/isn't available (#315).
          const reqUnitId = G.catalog.tactics[opt.cardId]?.primaryUnit;
          const reqUnitName = reqUnitId ? (G.catalog.unitTypes[reqUnitId]?.name ?? reqUnitId) : null;
          // Some tops gate on a COUNT rather than a named unit (Swarm Tactics:
          // "more Imperial fighters than Rebel fighters"). Nothing explained
          // those, so an enabled Top looked wrong to a player counting SHIPS
          // rather than fighters (#781). Show the live tally.
          const condNote = G.pendingCombat
            ? cinematicTopConditionNote(G, G.pendingCombat, choice.side, choice.theater, opt.cardId)
            : null;
          return (
            <div
              key={opt.cardId}
              style={{
                border: `1px solid ${sel ? '#80dc78' : '#444'}`,
                borderRadius: 6, padding: 8,
                ...(narrow ? { width: '100%', boxSizing: 'border-box' as const } : { minWidth: 180, maxWidth: 240 }),
                background: sel ? '#1b2a1b' : '#181818', cursor: 'pointer',
              }}
              onClick={() => setPicked(sel ? null : opt.cardId)}
            >
              <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 4 }}>{opt.name}</div>
              <div style={{ fontSize: 11, opacity: 0.85, marginBottom: 6 }}>
                <div><b>Top:</b> {opt.primaryText}{!opt.primaryUsable && <span style={{ color: '#e07b7b' }}> (prereq not met)</span>}
                  {choice.extra && /cancel the (rebel|imperial) tactic card/i.test(opt.primaryText) && <span style={{ color: '#e07b7b' }}> (the cancel won't apply to an extra card)</span>}</div>
                {reqUnitName && (
                  <div style={{ fontSize: 10, color: opt.primaryUsable ? '#9bd' : '#e07b7b', marginTop: 2 }}>
                    Top requires a {reqUnitName} in this combat{opt.primaryUsable ? ' ✓' : ' — not present'}
                  </div>
                )}
                {condNote && (
                  <div style={{ fontSize: 10, color: condNote.met ? '#9bd' : '#e07b7b', marginTop: 2 }}>
                    {condNote.text}
                  </div>
                )}
                <div style={{ marginTop: 4 }}><b>Bottom:</b> {opt.secondaryText} <span style={{ opacity: 0.6 }}>(no requirement)</span></div>
              </div>
              {sel && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    disabled={!opt.primaryUsable}
                    onClick={(e) => { e.stopPropagation(); submit(opt.cardId, true); }}
                    style={{ ...btn(opt.primaryUsable ? '#80dc78' : '#555'), opacity: opt.primaryUsable ? 1 : 0.5 }}
                  >
                    Play top
                  </button>
                  <button onClick={(e) => { e.stopPropagation(); submit(opt.cardId, false); }} style={btn('#80b0dc')}>
                    Play bottom
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {choice.extra ? (
        <DiscardButton
          label="Don't play an extra card"
          question={<>Skip your extra card? You keep the card, but this chance to play it is gone.</>}
          confirmLabel="Yes, skip it"
          onConfirm={() => submit(null, false)}
        />
      ) : (
        <DiscardButton
          label="Use neither ability (discard a card)"
          question={<>Discard <b>{choice.options[0]?.name ?? 'a card'}</b> with no effect? Neither of its abilities will happen this round.</>}
          confirmLabel="Yes, discard it"
          onConfirm={() => submit(null, false)}
        />
      )}
    </div>
  );
}

function RogueOneChoicePanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'RogueOneChoice' }>;
  onPersist: () => void;
}) {
  const submit = (action: string) => {
    const r = combat.resolveRogueOneChoice(G, action);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Rogue One</b> — a unit retreated this round. Rescue 1 captured leader{' '}
        <i>or</i> remove 1 target marker from this system.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.rescuable.map((lid) => (
          <button key={`r-${lid}`} onClick={() => submit(`rescue:${lid}`)} style={btn('#80dc78')}>
            Rescue {G.catalog.leaders[lid]?.name ?? lid}
          </button>
        ))}
        {choice.markerSources.map((src) => (
          <button key={`m-${src}`} onClick={() => submit(`marker:${src}`)} style={btn('#80b0dc')}>
            Remove “{src}” marker
          </button>
        ))}
      </div>
    </div>
  );
}

function TractorBeamCapturePanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'TractorBeamCapturePick' }>;
  onPersist: () => void;
}) {
  const submit = (leaderId: string) => {
    const r = combat.resolveTractorBeamCapturePick(G, leaderId as never);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Tractor Beam</b> — capture <i>1 Rebel leader</i> stranded in this system.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((lid) => (
          <button key={lid} onClick={() => submit(lid)} style={btn('#dc8078')}>
            Capture {G.catalog.leaders[lid]?.name ?? lid}
          </button>
        ))}
      </div>
    </div>
  );
}

function ConfrontationLeaderPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'ConfrontationLeaderPick' }>;
  onPersist: () => void;
}) {
  const submit = (leaderId: string) => {
    const r = combat.resolveConfrontationLeaderPick(G, leaderId as never);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Confrontation</b> — the last Imperial ground unit here was destroyed.
        Mark <i>1 Imperial leader</i> in this system for elimination at the end of
        the Command phase. <span style={{ opacity: 0.7 }}>(Strongest first — your call.)</span>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((lid) => {
          const ldr = G.catalog.leaders[lid];
          const sp = ldr?.tacticValues.space ?? 0;
          const gr = ldr?.tacticValues.ground ?? 0;
          return (
            <button key={lid} onClick={() => submit(lid)} style={btn('#dc8078')}>
              Mark {ldr?.name ?? lid}{' '}
              <span style={{ fontSize: 10, opacity: 0.7 }}>(space {sp} / ground {gr})</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CinematicRerollPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicReroll' }>;
  onPersist: () => void;
}) {
  const c = G.pendingCombat;
  const dice = choice.faces.map((face, i) => ({ face, color: choice.colors[i] as string }));
  const why: (IdleReason | null)[] = c ? idleDice(G, c, choice.side, choice.theater, dice) : dice.map(() => null);
  const [sel, setSel] = useState<number[]>(() => c
    ? rerollSuggestion(G, c, choice.side, choice.theater, dice, choice.allowance) : [...choice.suggested]);
  const toggle = (i: number) =>
    setSel((s) => s.includes(i) ? s.filter((x) => x !== i) : (s.length < choice.allowance ? [...s, i] : s));
  const submit = (indices: number[]) => {
    const r = combat.resolveCinematicReroll(G, indices);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Cinematic reroll</b> — you may reroll up to <b>{choice.allowance}</b>{' '}
        of your dice (your leader's tactic value). Click dice to toggle. Dice that
        can't do anything here are picked for you: blanks, hits with no unit they can land on, and specials
        with no damage to remove. <span style={{ opacity: 0.7 }}>Selected {sel.length}/{choice.allowance}.</span>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {choice.faces.map((f, i) => {
          const on = sel.includes(i);
          // Same Die as the attack rolls around it (#788): a separate glyph set
          // here made a hit look like a different face than it did a moment ago.
          return (
            <button key={i} onClick={() => toggle(i)} title={`${choice.colors[i]} ${f}`}
              style={{ ...btn(on ? '#ffd54a' : '#777'), padding: 4,
                outline: on ? '2px solid #ffd54a' : 'none' }}>
              <LabelledDie d={{ color: choice.colors[i], face: f as DieFace }} />
              {why[i] && why[i] !== 'blank' && (
                <span style={{ display: 'block', fontSize: 10, color: '#000', marginTop: 2 }}>
                  {why[i] === 'no-target' ? 'no target' : 'nothing to heal'}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={() => submit(sel)} style={btn('#80dc78')}>
          Reroll {sel.length} selected
        </button>
        <button onClick={() => submit([])} style={btn('#ffd54a')}>Keep roll</button>
      </div>
    </div>
  );
}

/** "0 → 1 of 2 health · saved" beside a unit in the healing panels. */
function HealResult({ G, systemId, instanceId, healed }: { G: GameState; systemId: string; instanceId: string; healed: number }) {
  const u = combatUnits(G, systemId).find((x) => x.instanceId === instanceId);
  if (!u) return null;
  const now = unitOutcome(G, u, 0);
  const then = unitOutcome(G, u, -healed);
  return (
    <span style={{ fontSize: 12, minWidth: 190 }}>
      {healed > 0 ? `${now.before} → ${then.after}` : now.before} of {now.health} health
      {now.destroyed && (then.destroyed
        ? <span style={{ color: '#ff8a80' }}> · {healed > 0 ? 'still ' : ''}destroyed{then.extra > 0 ? ` (+${then.extra} extra)` : ''}</span>
        : <span style={{ color: '#80dc78', fontWeight: 700 }}> · saved</span>)}
    </span>
  );
}

function CinematicHealPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicHeal' }>;
  onPersist: () => void;
}) {
  const initial: Record<string, number> = {};
  choice.suggested.forEach((s) => { initial[s.instanceId] = s.amount; });
  const [alloc, setAlloc] = useState<Record<string, number>>(initial);
  const usedBy = (color: 'red' | 'black') =>
    choice.candidates.filter((c) => c.color === color).reduce((n, c) => n + (alloc[c.instanceId] ?? 0), 0);
  const inc = (cand: typeof choice.candidates[number]) => {
    if ((alloc[cand.instanceId] ?? 0) < cand.damage && usedBy(cand.color) < choice.budget[cand.color]) {
      setAlloc((a) => ({ ...a, [cand.instanceId]: (a[cand.instanceId] ?? 0) + 1 }));
    }
  };
  const dec = (cand: typeof choice.candidates[number]) =>
    setAlloc((a) => ({ ...a, [cand.instanceId]: Math.max(0, (a[cand.instanceId] ?? 0) - 1) }));
  const submit = (map: Record<string, number>) => {
    const allocation = Object.entries(map).map(([instanceId, amount]) => ({ instanceId, amount })).filter((x) => x.amount > 0);
    const r = combat.resolveCinematicHeal(G, allocation);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        {/* ◈, not ★ (#908): the dice above draw a special as ◈ and a direct hit
          * as ✶, so "spend your ★ dice" sent a player counting direct hits. */}
        <b>Removing damage</b> — spend your special (◈) dice to heal your own units (each ◈
        removes 1 damage from a unit whose health is that die's colour).{' '}
        <span style={{ opacity: 0.7 }}>
          Red ◈ {usedBy('red')}/{choice.budget.red} · Black ◈ {usedBy('black')}/{choice.budget.black}
        </span>
      </div>
      {(['red', 'black'] as const).filter((c) => choice.budget[c] > 0 && !choice.candidates.some((x) => x.color === c)).map((c) => (
        <div key={c} style={{ fontSize: 12, opacity: 0.75, marginBottom: 6 }}>
          Your {c} ◈ {choice.budget[c] === 1 ? 'die has' : 'dice have'} no damaged {c}-health unit to heal, so {choice.budget[c] === 1 ? 'it' : 'they'} can't be spent here.
          A direct hit (✶) is not a special and never heals.
        </div>
      ))}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
        {choice.candidates.map((cand) => {
          const cur = alloc[cand.instanceId] ?? 0;
          const col = cand.color === 'red' ? '#c0392b' : '#444';
          return (
            <div key={cand.instanceId} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: col, display: 'inline-block' }} />
              <span style={{ minWidth: 150 }}>{G.catalog.unitTypes[cand.typeId]?.name ?? cand.typeId}</span>
              <HealResult G={G} systemId={choice.systemId} instanceId={cand.instanceId} healed={cur} />
              <button onClick={() => dec(cand)} style={btn('#777')}>−</button>
              <span style={{ minWidth: 20, textAlign: 'center' }}>{cur}</span>
              <button onClick={() => inc(cand)} style={btn('#80dc78')}>+</button>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={() => submit(alloc)} style={btn('#80dc78')}>Apply heal</button>
        <button onClick={() => { const m: Record<string, number> = {}; choice.suggested.forEach((s) => { m[s.instanceId] = s.amount; }); setAlloc(m); }} style={btn('#80b0dc')}>Use suggested</button>
        <button onClick={() => submit({})} style={btn('#ffd54a')}>Spend none</button>
      </div>
    </div>
  );
}

// ---------- Draw Their Fire / Energy Shield deferred heal (#322) ----------

function CinematicDeferredHealPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CinematicDeferredHeal' }>;
  onPersist: () => void;
}) {
  const initial: Record<string, number> = {};
  choice.suggested.forEach((s) => { initial[s.instanceId] = s.amount; });
  const [alloc, setAlloc] = useState<Record<string, number>>(initial);
  const used = choice.candidates.reduce((n, c) => n + (alloc[c.instanceId] ?? 0), 0);
  const inc = (cand: typeof choice.candidates[number]) => {
    if ((alloc[cand.instanceId] ?? 0) < cand.damage && used < choice.amount) {
      setAlloc((a) => ({ ...a, [cand.instanceId]: (a[cand.instanceId] ?? 0) + 1 }));
    }
  };
  const dec = (cand: typeof choice.candidates[number]) =>
    setAlloc((a) => ({ ...a, [cand.instanceId]: Math.max(0, (a[cand.instanceId] ?? 0) - 1) }));
  const submit = (map: Record<string, number>) => {
    const allocation = Object.entries(map).map(([instanceId, amount]) => ({ instanceId, amount })).filter((x) => x.amount > 0);
    const r = combat.resolveCinematicDeferredHeal(G, allocation);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Remove damage</b> — pull up to {choice.amount} damage off your own
        {' '}{choice.theater} units (Draw Their Fire / Energy Shield).{' '}
        <span style={{ opacity: 0.7 }}>{used}/{choice.amount} used</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
        {choice.candidates.map((cand) => {
          const cur = alloc[cand.instanceId] ?? 0;
          return (
            <div key={cand.instanceId} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ minWidth: 150 }}>{G.catalog.unitTypes[cand.typeId]?.name ?? cand.typeId}</span>
              <HealResult G={G} systemId={choice.systemId} instanceId={cand.instanceId} healed={cur} />
              <button onClick={() => dec(cand)} style={btn('#777')}>−</button>
              <span style={{ minWidth: 20, textAlign: 'center' }}>{cur}</span>
              <button onClick={() => inc(cand)} style={btn('#80dc78')}>+</button>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={() => submit(alloc)} style={btn('#80dc78')}>Apply heal</button>
        <button onClick={() => { const m: Record<string, number> = {}; choice.suggested.forEach((s) => { m[s.instanceId] = s.amount; }); setAlloc(m); }} style={btn('#80b0dc')}>Use suggested</button>
        <button onClick={() => submit({})} style={btn('#ffd54a')}>Remove none</button>
      </div>
    </div>
  );
}

function CombatAddLeaderPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'CombatAddLeaderPick' }>;
  onPersist: () => void;
}) {
  const submit = (leaderId: string | null) => {
    const r = combat.resolveCombatAddLeaderPick(G, leaderId as never);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>{choice.side} — add a leader to this combat?</b>{' '}
        You have no leader with tactic values here. You <i>may</i> place one leader
        from your pool — they draw tactic cards but are at risk of capture / elimination.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choice.candidates.map((lid) => {
          const ldr = G.catalog.leaders[lid];
          const sp = ldr?.tacticValues.space ?? 0;
          const gr = ldr?.tacticValues.ground ?? 0;
          return (
            <button key={lid} onClick={() => submit(lid)} style={btn('#80dc78')}>
              {ldr?.name ?? lid}{' '}
              <span style={{ fontSize: 10, opacity: 0.7 }}>(space {sp} / ground {gr})</span>
            </button>
          );
        })}
        <button onClick={() => submit(null)} style={btn('#ffd54a')}>
          Don't add (no leader tactic cards this combat)
        </button>
      </div>
    </div>
  );
}

// ---------- Retreat decision ----------

function RetreatPanel({ G, choice, onPersist }: {
  G: GameState;
  choice: Extract<NonNullable<GameState['pendingChoice']>, { kind: 'RetreatDecision' }>;
  onPersist: () => void;
}) {
  const ss = G.map.systems[choice.systemId];
  const ours = (ss?.units ?? []).filter((u) => u.side === choice.side);
  // RAW p.5: self-mobile ships — space units with no transport-restriction icon
  // (capital ships, transports, and Rebel X-/Y-Wings) — MUST move out;
  // restriction-icon units (TIE Fighters) and ground units MAY be left behind
  // alive; immobile units can never move (stay alive). Nothing is destroyed.
  const unitClass = (u: { typeId: string }): 'carrier' | 'leaveable' | 'immobile' => {
    const t = G.catalog.unitTypes[u.typeId];
    if (!t || t.transport.immobile) return 'immobile';
    if (t.theater === 'space' && !t.transport.restriction) return 'carrier';
    return 'leaveable';
  };
  const carriers = ours.filter((u) => unitClass(u) === 'carrier');
  const leaveable = ours.filter((u) => unitClass(u) === 'leaveable');
  const immobile = ours.filter((u) => unitClass(u) === 'immobile');
  const capacity = carriers.reduce((s, u) => s + (G.catalog.unitTypes[u.typeId]?.transport.capacity ?? 0), 0);
  const ignoresTransport = !!G.pendingCombat?.flags?.retreatIgnoresTransport?.[choice.side];

  // With more than one legal destination, start UNSELECTED so the player has to
  // consciously pick where to retreat — otherwise the dropdown silently defaulted
  // to the first system and a quick "Retreat" click sent them somewhere they
  // didn't choose (player #283). A single destination auto-selects (no real choice).
  const [dest, setDest] = useState<string | null>(
    choice.legalDestinations.length === 1 ? choice.legalDestinations[0] : null);
  // RAW: one leader leads the retreat (the units follow it). Default to the
  // first present; let the player choose if they have more than one here.
  const [leader, setLeader] = useState<string | null>(choice.leadersInSystem[0] ?? null);
  // Which fighters/ground to bring (default: all). Anything not brought — or
  // over transport capacity — stays behind alive.
  const [bring, setBring] = useState<Set<string>>(() => new Set(leaveable.map((u) => u.instanceId)));
  const toggleBring = (uid: string) => setBring((prev) => {
    const next = new Set(prev);
    if (next.has(uid)) next.delete(uid); else next.add(uid);
    return next;
  });

  const broughtList = leaveable.filter((u) => bring.has(u.instanceId));
  const fitting = ignoresTransport ? broughtList : broughtList.slice(0, capacity);
  const overflow = ignoresTransport ? [] : broughtList.slice(capacity);
  const willRetreat = [...carriers, ...fitting];
  const willStay = [
    ...immobile,
    ...leaveable.filter((u) => !bring.has(u.instanceId)),
    ...overflow,
  ];

  const submit = (destSystemId: string | null) => {
    // "Stay and fight" (null dest) doesn't move a leader; a real retreat does.
    const moveIds = destSystemId
      ? [...carriers.map((u) => u.instanceId), ...fitting.map((u) => u.instanceId)]
      : null;
    const r = combat.resolveRetreatDecision(G, destSystemId, moveIds, destSystemId ? leader : null);
    if (!r.ok) alert(`Cannot resolve: ${r.reason}`);
    onPersist();
  };
  const leaderName = (lid: string) => G.catalog.leaders[lid]?.name ?? lid;
  const sysName = (sid: string) => G.catalog.systems[sid]?.name ?? sid;

  const fmt = (units: typeof ours) => {
    const counts = new Map<string, number>();
    for (const u of units) counts.set(u.typeId, (counts.get(u.typeId) ?? 0) + 1);
    return [...counts.entries()].map(([t, n]) => {
      const name = G.catalog.unitTypes[t]?.name ?? t;
      return n > 1 ? `${name}×${n}` : name;
    }).join(', ');
  };

  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>Retreat?</b> {choice.availableUnits.length} unit{choice.availableUnits.length === 1 ? '' : 's'} can withdraw
        to a friendly adjacent system, led by one of your leaders. (Once per combat.)
        {choice.leadersInSystem.length > 1 && (
          <span style={{ color: '#888' }}> Any leader you don't pick stays behind in the system.</span>
        )}
      </div>

      {leaveable.length > 0 && (
        <div style={{ marginBottom: 8, fontSize: 11 }}>
          <div style={{ color: '#aaa', marginBottom: 3 }}>
            Bring along (fighters &amp; ground — transport capacity {ignoresTransport ? '∞ (Escape Plan)' : capacity}).
            Unchecked units stay behind in the system, alive.
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {leaveable.map((u) => (
              <label key={u.instanceId} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                <input type="checkbox" checked={bring.has(u.instanceId)} onChange={() => toggleBring(u.instanceId)} />
                {G.catalog.unitTypes[u.typeId]?.name ?? u.typeId}
              </label>
            ))}
          </div>
        </div>
      )}

      {(willRetreat.length > 0 || willStay.length > 0) && (
        <div style={{ marginBottom: 8, padding: 8, background: '#0c0d10', border: '1px solid #2a2d34', borderRadius: 4, fontSize: 11 }}>
          {willRetreat.length > 0 && (
            <div style={{ color: '#80dc78', marginBottom: willStay.length > 0 ? 4 : 0 }}>
              <b>Will retreat ({willRetreat.length}):</b> {fmt(willRetreat)}
            </div>
          )}
          {willStay.length > 0 && (
            <div style={{ color: '#e0c060' }}>
              <b>Will stay behind ({willStay.length}):</b> {fmt(willStay)}
              <div style={{ color: '#888', marginTop: 2, fontStyle: 'italic' }}>
                These remain in the system (alive, not destroyed). If the enemy still has units in
                their theater, another combat round is fought.
              </div>
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        {choice.legalDestinations.length === 0 ? (
          <span style={{ color: '#666', fontStyle: 'italic', fontSize: 12 }}>(no legal destinations)</span>
        ) : (
          <>
            <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
              Retreat to:
              <select
                value={dest ?? ''}
                onChange={(e) => setDest(e.target.value || null)}
                style={{ background: '#0c0d10', color: dest ? '#fff' : '#ffcf66',
                  border: `1px solid ${dest ? '#555' : '#ffcf66'}`, padding: '2px 4px', fontSize: 12 }}
              >
                {choice.legalDestinations.length > 1 && (
                  <option value="" disabled>— choose a system —</option>
                )}
                {choice.legalDestinations.map((sid) => (
                  <option key={sid} value={sid}>{sysName(sid)}</option>
                ))}
              </select>
            </label>
            {choice.leadersInSystem.length > 1 ? (
              <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
                Led by:
                <select
                  value={leader ?? ''}
                  onChange={(e) => setLeader(e.target.value || null)}
                  style={{ background: '#0c0d10', color: '#fff', border: '1px solid #555', padding: '2px 4px', fontSize: 12 }}
                >
                  {choice.leadersInSystem.map((lid) => (
                    <option key={lid} value={lid}>{leaderName(lid)}</option>
                  ))}
                </select>
              </label>
            ) : (
              <span style={{ fontSize: 12, color: '#aaa' }}>
                Led by <b style={{ color: '#fff' }}>{leaderName(choice.leadersInSystem[0] ?? '')}</b>
              </span>
            )}
            <button onClick={() => submit(dest)} disabled={!dest || willRetreat.length === 0} style={btn(SIDE_COLOR[choice.side])}>
              Retreat ({willRetreat.length} move{willStay.length > 0 ? `, ${willStay.length} stay` : ''})
            </button>
          </>
        )}
        {/* Clearly-enabled style: dark-grey-on-black read as disabled, making
            it look like you couldn't stay (player report #66). Light fill +
            border + bold = an obviously clickable, equal-weight choice. */}
        <button
          onClick={() => submit(null)}
          style={{ padding: '6px 14px', background: '#d7dae0', color: '#000',
            border: '2px solid #9aa0ad', borderRadius: 3, cursor: 'pointer',
            fontWeight: 700, fontSize: 12 }}
        >
          Stay and fight
        </button>
      </div>
    </div>
  );
}

