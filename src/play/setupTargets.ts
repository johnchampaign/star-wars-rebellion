// Where a starting unit may be placed. One list for both ways of choosing: the
// buttons in the setup panel and the highlighted systems on the map (#946).

import type { GameState } from '../engine/types';
import type { Side } from '../types';
import { setupRequiredGroundWorlds } from '../engine/phases';

export type SetupTarget = { id: string; name: string; note?: string };

export function setupTargets(G: GameState, side: Side, typeId: string): SetupTarget[] {
  const name = (id: string) => G.catalog.systems[id]?.name ?? id;
  const targets: SetupTarget[] = [];
  if (side === 'Empire') {
    // The remote "Death Star site" deploy option is a RoE-only thing: it exists
    // to hold the Death Star Under Construction. Whenever setup hands out the
    // BASE starting roster there is no DSUC, so remote systems must NOT be
    // offered — that's the base-game-setup-units variant (#523) and equally a
    // game with RoE units switched off (#685). Mirror the engine gate in
    // setupDeployUnit, which mirrors pickStartingUnits in setup.ts.
    const roe = !!G.expansion?.enabled
      && !!G.expansion?.roeUnits && !G.expansion?.baseSetupUnits;
    const placingDsuc = typeId === 'death-star-under-construction';
    // The Death Star Under Construction may only go on the chosen remote system;
    // all other units go on Imperial-loyalty / subjugated worlds (and may also
    // reinforce the remote that holds the DSUC — RoE rules p.8).
    if (!placingDsuc) {
      for (const [sysId, ss] of Object.entries(G.map.systems)) {
        if (ss.loyalty === 'imperial' || ss.subjugated) {
          const hasGround = ss.units.some((u) => {
            const t = G.catalog.unitTypes[u.typeId];
            return u.side === 'Empire' && t?.theater === 'ground';
          });
          targets.push({
            id: sysId, name: name(sysId),
            note: hasGround ? undefined : 'needs ground unit',
          });
        }
      }
    }
    if (roe) {
      if (G.empireDeployTarget) {
        targets.push({ id: G.empireDeployTarget, name: name(G.empireDeployTarget), note: 'Death Star site' });
      } else {
        for (const [sysId] of Object.entries(G.map.systems)) {
          const sysDef = G.catalog.systems[sysId];
          if (sysDef?.isRemote) targets.push({ id: sysId, name: name(sysId), note: 'choose as Death Star site' });
        }
      }
    }
  } else {
    targets.push({ id: 'rebel-base-space', name: 'Rebel Base space', note: 'staging area (hidden)' });
    // Rebel starting units: the base, plus ONE system of your choice — "any one
    // Rebel or neutral system" (RAW). Remote systems are always neutral, so they
    // qualify too (#371). Once you've placed in one such system, that becomes
    // your only off-base target for the rest of setup.
    if (G.rebelDeployTarget) {
      targets.push({ id: G.rebelDeployTarget, name: name(G.rebelDeployTarget), note: 'your chosen system' });
    } else {
      for (const [sysId, ss] of Object.entries(G.map.systems)) {
        const sysDef = G.catalog.systems[sysId];
        if (sysDef?.isCoruscant) continue;
        if (ss.subjugated || ss.loyalty === 'imperial') continue;
        targets.push({ id: sysId, name: name(sysId), note: sysDef?.isRemote ? 'remote (neutral)' : undefined });
      }
    }
  }
  // Ground units still owed to bare Imperial worlds can't go anywhere else.
  const required = side === 'Empire' ? setupRequiredGroundWorlds(G, typeId) : null;
  return required ? targets.filter((t) => required.includes(t.id)) : targets;
}
